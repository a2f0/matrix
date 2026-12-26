#!/usr/bin/env bash
# Weekly matrix health report ("Scheduled runs" in docs/health.md).
# Fast-forwards a clean `main` matrix clone and clean checkouts with `sync`,
# then prints the Markdown health report. Creates no branches, PRs, or issues.
# Runs in the matrix clone that holds this script.
set -u

script_dir="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
workspace="$(CDPATH='' cd -P -- "$script_dir/../.." && pwd -P)"
# shellcheck source=scripts/cron/lib.sh
. "$script_dir/lib.sh"

cron_sanitize_git_env
BASE_PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
export PATH="$BASE_PATH"

cd "$workspace" || { echo "matrix health: $workspace not found"; exit 1; }

cron_acquire_lock "$workspace" "matrix health" || exit 1
trap cron_release_lock EXIT

pull_rc=0
cron_try_sync_clean_main "$workspace" "$BASE_PATH" || pull_rc=$?
if [ "$pull_rc" -eq 3 ]; then
  echo "> Could not fast-forward $workspace; reporting from its current commit."
  echo
elif [ "$pull_rc" -eq 4 ]; then
  echo "> Could not refresh dependencies in $workspace after pulling; reporting with its existing install."
  echo
fi

if ! bun_bin="$(cron_bun_bin_for "$workspace" 2>&1)"; then
  echo "matrix health: $bun_bin"
  exit 1
fi
export PATH="$bun_bin:$BASE_PATH"
if ! bun run --silent sync >/dev/null 2>&1; then
  echo "> \`bun run sync\` reported errors; the not-ready checkouts below show which."
  echo
fi
bun run --silent health --remote --markdown
