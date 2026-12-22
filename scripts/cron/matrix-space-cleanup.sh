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

workspace="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
cd "$workspace" || { echo "matrix space cleanup: $workspace not found"; exit 1; }

bun_version="$(sed -n 's/^bun = "\(.*\)"$/\1/p' .mise.toml)"
bun_bin="$HOME/.local/share/mise/installs/bun/$bun_version/bin"
if [ -z "$bun_version" ] || [ ! -x "$bun_bin/bun" ]; then
  echo "matrix space cleanup: pinned Bun '$bun_version' from $workspace/.mise.toml is not installed at $bun_bin"
  exit 1
fi
export PATH="$bun_bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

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

# Keep the newest 30 reports. Report names are timestamps, so ls is safe here.
# shellcheck disable=SC2012
ls -1t "$log_dir"/*.txt 2>/dev/null | tail -n +31 | while IFS= read -r old; do rm -f -- "$old"; done

echo "Matrix nightly space cleanup${extra[*]:+ (with --machine)}"
head -n 1 "$log"
grep -E '^[^ ].* (skipped|error)' "$log" | sed 's/^/  /' || true
grep -E '^  FAILED ' "$log" || true
grep -E '^(Totals|Free):' "$log" || true
if [ "$status" -ne 0 ]; then
  echo "agent-tool space exited $status; last lines:"
  tail -n 15 "$log"
fi
echo "Full report: $log"
exit "$status"
