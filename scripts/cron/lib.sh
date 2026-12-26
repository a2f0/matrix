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

cron_dir_older_than_minutes() {
  local dir="$1"
  local minutes="$2"
  [ -d "$dir" ] && find "$dir" -maxdepth 0 -mmin "+$minutes" 2>/dev/null | grep -q .
}

cron_pid_lstart() {
  LC_ALL=C TZ=UTC ps -o lstart= -p "$1" 2>/dev/null | sed 's/^[[:space:]]*//;s/[[:space:]]*$//'
}

cron_lock_is_stale() {
  local lock_dir="$1"
  local holder_pid=""
  [ -r "$lock_dir/pid" ] && holder_pid="$(cat "$lock_dir/pid" 2>/dev/null || true)"
  case "$holder_pid" in
    ""|*[!0-9]*)
      # A lock without a numeric PID (killed before writing pid or ENOSPC) is
      # only reclaimed once old enough that a concurrent winner is not still writing it.
      cron_dir_older_than_minutes "$lock_dir" 1
      return $?
      ;;
    *)
      local current_lstart
      current_lstart="$(cron_pid_lstart "$holder_pid")"
      if [ -z "$current_lstart" ]; then
        return 0
      fi
      local recorded_lstart=""
      [ -r "$lock_dir/lstart" ] && recorded_lstart="$(cat "$lock_dir/lstart" 2>/dev/null || true)"
      if [ -n "$recorded_lstart" ] && [ "$recorded_lstart" != "$current_lstart" ]; then
        # The original holder exited and another process reused its PID.
        return 0
      fi
      return 1
      ;;
  esac
}

# Reclaim a stale lockdir under a secondary lock so two waiters cannot race
# and delete a fresh lock acquired by a third process.
cron_try_reclaim_stale_lock() {
  local lock_dir="$1"
  local reclaim="${lock_dir}.reclaim"
  if cron_dir_older_than_minutes "$reclaim" 1; then
    rmdir "$reclaim" 2>/dev/null || true
  fi
  if ! mkdir "$reclaim" 2>/dev/null; then
    return 1
  fi
  local reclaimed=1
  if [ -d "$lock_dir" ] && cron_lock_is_stale "$lock_dir"; then
    if rm -rf -- "$lock_dir" 2>/dev/null; then
      reclaimed=0
    fi
  fi
  rmdir "$reclaim" 2>/dev/null || true
  return "$reclaimed"
}

cron_emit_lock_error() {
  local msg="$1"
  local error_log="$2"
  if [ -n "$error_log" ]; then
    echo "ERROR: $msg" >>"$error_log"
  else
    echo "$msg"
  fi
}

# Acquire a workspace-scoped atomic lockdir so shell cron jobs sharing a
# workspace serialize cleanly. Agent jobs do not take this lock and continue
# to rely on their clean-main preflight checks. Default wait is 3600s,
# exceeding tearleads-metrics-nightly's 40m probe window.
cron_acquire_lock() {
  local workspace="$1"
  local job_name="$2"
  local error_log="${3:-}"
  local lock_root="${MATRIX_CRON_LOCK_DIR:-$HOME/.hermes/locks}"
  local wait_limit="${MATRIX_CRON_LOCK_WAIT:-3600}"
  local poll="${MATRIX_CRON_LOCK_POLL:-2}"

  if ! mkdir -p "$lock_root" 2>/dev/null || [ ! -w "$lock_root" ]; then
    cron_emit_lock_error "$job_name: lock directory $lock_root is not writable" "$error_log"
    return 1
  fi
  chmod 700 "$lock_root" 2>/dev/null || true

  local hash slug
  hash="$(printf '%s' "$workspace" | cksum | awk '{print $1 "-" $2}')"
  slug="$(basename -- "$workspace" | tr -cd 'A-Za-z0-9._-')"
  [ -n "$slug" ] || slug="workspace"
  CRON_LOCK_DIR="$lock_root/${slug}-${hash}.lock"

  local waited=0
  local pid_grace=0
  local missing_tries=0
  while true; do
    if mkdir "$CRON_LOCK_DIR" 2>/dev/null; then
      local my_lstart
      my_lstart="$(cron_pid_lstart "$$")"
      if ! {
        printf '%s\n' "$$" >"$CRON_LOCK_DIR/pid" &&
          printf '%s\n' "$job_name" >"$CRON_LOCK_DIR/job" &&
          printf '%s\n' "$my_lstart" >"$CRON_LOCK_DIR/lstart" &&
          date -u +%Y-%m-%dT%H:%M:%SZ >"$CRON_LOCK_DIR/started_at"
      } 2>/dev/null; then
        rm -rf -- "$CRON_LOCK_DIR" 2>/dev/null || true
        cron_emit_lock_error "$job_name: failed writing lock metadata at $CRON_LOCK_DIR" "$error_log"
        return 1
      fi
      CRON_LOCK_OWNED=1
      return 0
    fi

    if [ ! -d "$CRON_LOCK_DIR" ]; then
      # Retry briefly in case the holder released between mkdir and this check;
      # fail fast only after consecutive failures with no directory present (e.g. ENOSPC).
      missing_tries=$((missing_tries + 1))
      if [ "$missing_tries" -ge 3 ]; then
        cron_emit_lock_error "$job_name: could not create lock directory $CRON_LOCK_DIR" "$error_log"
        return 1
      fi
      continue
    fi
    missing_tries=0

    local holder_pid="" holder_job="unknown"
    [ -r "$CRON_LOCK_DIR/pid" ] && holder_pid="$(cat "$CRON_LOCK_DIR/pid" 2>/dev/null || true)"
    [ -r "$CRON_LOCK_DIR/job" ] && holder_job="$(cat "$CRON_LOCK_DIR/job" 2>/dev/null || true)"

    if [ -z "$holder_pid" ] && [ "$pid_grace" -eq 0 ] && ! cron_dir_older_than_minutes "$CRON_LOCK_DIR" 1; then
      # Give a concurrent winner a moment to write its pid file.
      pid_grace=1
      sleep 1
      continue
    fi

    if cron_lock_is_stale "$CRON_LOCK_DIR" && cron_try_reclaim_stale_lock "$CRON_LOCK_DIR"; then
      pid_grace=0
      continue
    fi

    if [ "$waited" -ge "$wait_limit" ]; then
      cron_emit_lock_error "$job_name: timed out after ${wait_limit}s waiting for workspace lock held by '$holder_job' (pid ${holder_pid:-unknown}) at $CRON_LOCK_DIR" "$error_log"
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

# Fast-forward a clean checkout on `main` and refresh dependencies when HEAD
# moves or an earlier install did not finish. Returns:
#   0 = up to date or updated cleanly
#   2 = not a clean `main` checkout (untouched)
#   3 = git pull --ff-only failed
#   4 = pinned bun lookup or bun install --frozen-lockfile failed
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
  local pending="$repo/.git/matrix-cron-install-pending"
  if [ -n "$before" ] && [ -n "$after" ] && { [ "$before" != "$after" ] || [ -f "$pending" ]; }; then
    : >"$pending"
    local bun_bin
    if ! bun_bin="$(cron_bun_bin_for "$repo" "$log_file")"; then
      return 4
    fi
    if [ -n "$log_file" ]; then
      (cd "$repo" && PATH="$bun_bin:$base_path" bun install --frozen-lockfile >>"$log_file" 2>&1) || return 4
    else
      (cd "$repo" && PATH="$bun_bin:$base_path" bun install --frozen-lockfile >/dev/null 2>&1) || return 4
    fi
    rm -f -- "$pending"
  fi
  return 0
}
