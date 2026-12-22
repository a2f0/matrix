#!/usr/bin/env bash
# Weekly matrix health report ("Scheduled runs" in docs/health.md).
# Fast-forwards clean checkouts with `sync`, then prints the Markdown health
# report. Creates no branches, PRs, or issues. Runs in the matrix clone that
# holds this script.
set -u
workspace="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
cd "$workspace" || { echo "matrix health: $workspace not found"; exit 1; }
bun_version="$(sed -n 's/^bun = "\(.*\)"$/\1/p' .mise.toml)"
export PATH="$HOME/.local/share/mise/installs/bun/$bun_version/bin:$PATH"
sync_errors="$(mktemp "${TMPDIR:-/tmp}/matrix-health-sync-XXXXXX")"
if ! bun run --silent sync >/dev/null 2>"$sync_errors"; then
  echo "> \`bun run sync\` reported errors; the not-ready checkouts below show which."
  echo
fi
rm -f "$sync_errors"
bun run --silent health --remote --markdown
