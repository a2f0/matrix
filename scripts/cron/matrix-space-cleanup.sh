#!/usr/bin/env bash
# Nightly matrix disk cleanup (a2f0/matrix#117; see "Scheduled runs" in
# docs/health.md). Removes regenerable build output and caches from the matrix
# clone that holds this script, its checkouts, sibling clones and linked
# worktrees, skipping any repository active within the last 8 hours.
# Never passes --deps or --include-busy. Adds --machine on Sundays only, so
# package caches are not re-downloaded every day.
#
# Prints a short summary (delivered by the cron job); the full report is kept
# in ~/.hermes/logs/matrix-space-cleanup/ (newest 30 runs).
set -euo pipefail

script_dir="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
workspace="$(CDPATH='' cd -P -- "$script_dir/../.." && pwd -P)"
# shellcheck source=scripts/cron/lib.sh
. "$script_dir/lib.sh"

cron_sanitize_git_env
BASE_PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
export PATH="$BASE_PATH"

cd "$workspace" || { echo "matrix space cleanup: $workspace not found"; exit 1; }

sync_log=""
# shellcheck disable=SC2329
cleanup() {
  [ -n "$sync_log" ] && rm -f -- "$sync_log"
  cron_release_lock
}
trap cleanup EXIT

# Serialize with other shell cron jobs, but never let a full disk (unwritable
# lock root or metadata write failure) stop disk cleanup itself.
if ! cron_acquire_lock "$workspace" "matrix space cleanup"; then
  echo "WARN: proceeding with space cleanup without workspace lock."
fi

if ! bun_bin="$(cron_bun_bin_for "$workspace" 2>&1)"; then
  echo "matrix space cleanup: $bun_bin"
  exit 1
fi
export PATH="$bun_bin:$BASE_PATH"

# The installed agent-tool must support --siblings/--min-age (>= 0.1.99).
help="$(bun run --silent space --help 2>&1 || true)"
case "$help" in
  *--min-age*) ;;
  *)
    echo "matrix space cleanup: agent-tool installed in $workspace lacks 'space --min-age' (needs >= 0.1.99); nothing cleaned."
    exit 1
    ;;
esac

extra=()
if [ "$(date +%u)" -eq 7 ]; then
  extra+=(--machine)
fi

log_dir="$HOME/.hermes/logs/matrix-space-cleanup"
mkdir -p "$log_dir"
log="$log_dir/$(date +%Y-%m-%dT%H%M%S).txt"

status=0
bun run --silent space --siblings --builds --min-age 8h ${extra[@]+"${extra[@]}"} --apply >"$log" 2>&1 || status=$?

cron_prune_logs "$log_dir" 30

# Refresh the clean `main` clone only when holding the workspace lock and only
# after freeing disk space, so a full disk cannot block cleanup and a lock
# timeout cannot mutate the checkout under another running job.
sync_warn=""
if [ "${CRON_LOCK_OWNED:-0}" -eq 1 ]; then
  sync_log="$(mktemp "${TMPDIR:-/tmp}/matrix-space-sync-XXXXXX" 2>/dev/null || true)"
  pull_rc=0
  cron_try_sync_clean_main "$workspace" "$BASE_PATH" "$sync_log" || pull_rc=$?
  if [ "$pull_rc" -eq 3 ]; then
    sync_warn="WARN: could not fast-forward $workspace; next run will retry."
  elif [ "$pull_rc" -eq 4 ]; then
    sync_warn="WARN: could not refresh dependencies in $workspace after pulling; next run will retry."
  fi
else
  sync_warn="WARN: skipped workspace refresh because workspace lock was not acquired."
fi

echo "Matrix nightly space cleanup${extra[*]:+ (with --machine)}"
head -n 1 "$log"
grep -E '^[^ ].* (skipped|error)' "$log" | sed 's/^/  /' || true
grep -E '^  FAILED ' "$log" || true
grep -E '^(Totals|Free):' "$log" || true
if [ -n "$sync_warn" ]; then
  echo "$sync_warn"
  [ -n "$sync_log" ] && { tail -n 10 "$sync_log" 2>/dev/null || true; }
fi
if [ "$status" -ne 0 ]; then
  echo "agent-tool space exited $status; last lines:"
  tail -n 15 "$log"
fi
echo "Full report: $log"
exit "$status"
