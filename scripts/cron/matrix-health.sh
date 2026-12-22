#!/usr/bin/env bash
# Weekly matrix health report ("Scheduled runs" in docs/health.md).
# Fast-forwards clean checkouts with `sync`, then prints the Markdown health
# report. Creates no branches, PRs, or issues. Runs in the matrix clone that
# holds this script.
set -u
workspace="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
cd "$workspace" || { echo "matrix health: $workspace not found"; exit 1; }
bun_version="$(sed -n 's/^bun = "\(.*\)"$/\1/p' .mise.toml)"
bun_bin="$HOME/.local/share/mise/installs/bun/$bun_version/bin"
if [ -z "$bun_version" ] || [ ! -x "$bun_bin/bun" ]; then
  echo "matrix health: pinned Bun '$bun_version' from $workspace/.mise.toml is not installed at $bun_bin"
  exit 1
fi
export PATH="$bun_bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! bun run --silent sync >/dev/null 2>&1; then
  echo "> \`bun run sync\` reported errors; the not-ready checkouts below show which."
  echo
fi
bun run --silent health --remote --markdown
