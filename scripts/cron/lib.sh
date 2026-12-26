#!/usr/bin/env bash
# Shared helpers for Hermes scheduled scripts in scripts/cron/.
# Compatible with macOS /bin/bash (3.2) under `set -u`.

CRON_LOCK_DIR=""
CRON_LOCK_OWNED=0

cron_sanitize_git_env() {
  unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY \
    GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS
}

# Print the pinned Bun bin directory for <repo> from its .mise.toml.
# When <error_log> is non-empty, failure messages append there; otherwise they go to stderr.
cron_bun_bin_for() {
  local repo="$1"
  local error_log="${2:-}"
  local ver
  ver="$(sed -n 's/^[[:space:]]*bun[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' "$repo/.mise.toml" 2>/dev/null | head -n 1)"
  local bin_dir="$HOME/.local/share/mise/installs/bun/$ver/bin"
  if [ -z "$ver" ] || [ ! -x "$bin_dir/bun" ]; then
    local msg="pinned Bun '$ver' from $repo/.mise.toml is not installed at $bin_dir"
    if [ -n "$error_log" ]; then
      echo "ERROR: $msg" >>"$error_log"
    else
      echo "$msg" >&2
    fi
    return 1
  fi
  printf '%s\n' "$bin_dir"
}

# Acquire a workspace-scoped atomic lockdir so concurrent Hermes cron jobs
# (including --grace-minutes catch-up bursts after wake) serialize cleanly.
cron_acquire_lock() {
  local workspace="$1"
  local job_name="$2"
  local error_log="${3:-}"
  local lock_root="${MATRIX_CRON_LOCK_DIR:-$HOME/.hermes/locks}"
  local wait_limit="${MATRIX_CRON_LOCK_WAIT:-600}"
  local poll="${MATRIX_CRON_LOCK_POLL:-2}"

  mkdir -p "$lock_root"
  chmod 700 "$lock_root" 2>/dev/null || true

  local hash slug
  hash="$(printf '%s' "$workspace" | cksum | awk '{print $1 "-" $2}')"
  slug="$(basename -- "$workspace" | tr -cd 'A-Za-z0-9._-')"
  [ -n "$slug" ] || slug="workspace"
  CRON_LOCK_DIR="$lock_root/${slug}-${hash}.lock"

  local waited=0
  local pid_grace=0
  while true; do
    if mkdir "$CRON_LOCK_DIR" 2>/dev/null; then
      printf '%s\n' "$$" >"$CRON_LOCK_DIR/pid"
      printf '%s\n' "$job_name" >"$CRON_LOCK_DIR/job"
      date -u +%Y-%m-%dT%H:%M:%SZ >"$CRON_LOCK_DIR/started_at"
      CRON_LOCK_OWNED=1
      return 0
    fi

    local holder_pid="" holder_job="unknown"
    [ -r "$CRON_LOCK_DIR/pid" ] && holder_pid="$(cat "$CRON_LOCK_DIR/pid" 2>/dev/null || true)"
    [ -r "$CRON_LOCK_DIR/job" ] && holder_job="$(cat "$CRON_LOCK_DIR/job" 2>/dev/null || true)"

    if [ -z "$holder_pid" ] && [ "$pid_grace" -eq 0 ]; then
      # Give a concurrent winner a moment to write its pid file.
      pid_grace=1
      sleep 1
      continue
    fi

    case "$holder_pid" in
      ""|*[!0-9]*)
        ;;
      *)
        if ! ps -p "$holder_pid" >/dev/null 2>&1; then
          local stale="${CRON_LOCK_DIR}.stale.$$"
          if mv "$CRON_LOCK_DIR" "$stale" 2>/dev/null; then
            rm -rf -- "$stale"
            pid_grace=0
            continue
          fi
        fi
        ;;
    esac

    if [ "$waited" -ge "$wait_limit" ]; then
      local msg="$job_name: timed out after ${wait_limit}s waiting for workspace lock held by '$holder_job' (pid ${holder_pid:-unknown}) at $CRON_LOCK_DIR"
      if [ -n "$error_log" ]; then
        echo "ERROR: $msg" >>"$error_log"
      else
        echo "$msg"
      fi
      return 1
    fi

    sleep "$poll"
    waited=$((waited + poll))
  done
}

cron_release_lock() {
  if [ "${CRON_LOCK_OWNED:-0}" -eq 1 ] && [ -n "${CRON_LOCK_DIR:-}" ] && [ -d "$CRON_LOCK_DIR" ]; then
    local owner_pid=""
    [ -r "$CRON_LOCK_DIR/pid" ] && owner_pid="$(cat "$CRON_LOCK_DIR/pid" 2>/dev/null || true)"
    if [ -z "$owner_pid" ] || [ "$owner_pid" = "$$" ]; then
      rm -rf -- "$CRON_LOCK_DIR"
    fi
  fi
  CRON_LOCK_OWNED=0
}

# Keep only the newest <keep> .txt log files in <log_dir>.
cron_prune_logs() {
  local log_dir="$1"
  local keep="${2:-30}"
  local count=0
  local file
  # Report names are timestamps, so ls -1t is safe here.
  # shellcheck disable=SC2012
  while IFS= read -r file; do
    [ -n "$file" ] || continue
    count=$((count + 1))
    if [ "$count" -gt "$keep" ]; then
      rm -f -- "$file"
    fi
  done < <(ls -1t "$log_dir"/*.txt 2>/dev/null || true)
}

# Fast-forward a clean checkout on `main` and refresh dependencies only when
# HEAD moves. Returns 0 on success (updated or already current), 2 if not a
# clean `main` checkout (untouched), or 3 if pull/install fails.
cron_try_sync_clean_main() {
  local repo="$1"
  local base_path="$2"
  local log_file="${3:-}"
  if [ ! -d "$repo/.git" ]; then
    return 2
  fi
  local branch
  branch="$(git -C "$repo" branch --show-current 2>/dev/null || true)"
  if [ "$branch" != "main" ]; then
    return 2
  fi
  if [ -n "$(git -C "$repo" status --porcelain 2>/dev/null || true)" ]; then
    return 2
  fi
  local before after
  before="$(git -C "$repo" rev-parse HEAD 2>/dev/null || true)"
  if [ -n "$log_file" ]; then
    if ! git -C "$repo" pull --ff-only >>"$log_file" 2>&1; then
      return 3
    fi
  else
    if ! git -C "$repo" pull --ff-only >/dev/null 2>&1; then
      return 3
    fi
  fi
  after="$(git -C "$repo" rev-parse HEAD 2>/dev/null || true)"
  if [ -n "$before" ] && [ -n "$after" ] && [ "$before" != "$after" ]; then
    local bun_bin
    if ! bun_bin="$(cron_bun_bin_for "$repo" "$log_file")"; then
      return 3
    fi
    if [ -n "$log_file" ]; then
      (cd "$repo" && PATH="$bun_bin:$base_path" bun install --frozen-lockfile >>"$log_file" 2>&1) || return 3
    else
      (cd "$repo" && PATH="$bun_bin:$base_path" bun install --frozen-lockfile >/dev/null 2>&1) || return 3
    fi
  fi
  return 0
}
