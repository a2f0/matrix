# Bootstrapping Hermes

This page sets up [Hermes Agent](https://hermes-agent.nousresearch.com/docs/)
on a new machine to work in this workspace and run its scheduled jobs. The
jobs themselves are described in
[Hermes cron jobs](health.md#hermes-cron-jobs); their scripts and prompts are
tracked in [`scripts/cron/`](../scripts/cron/).

## 1. Prerequisites

- GitHub over SSH, as [GitHub over SSH](health.md#github-over-ssh) describes.
  The cron jobs push and open pull requests unattended, so an HTTPS remote
  that waits on a keychain prompt stalls them.
- A GPG signing key whose passphrase gpg-agent caches. The nightly
  contributions job signs its commits and fails until the key is unlocked
  after a reboot.
- The pinned tools under `~/.local/share/mise/installs`: Bun from each clone's
  `.mise.toml`, plus `jq` and `gh` on `PATH`.

## 2. Clones and secrets

The jobs run in dedicated standing clones that stay clean on `main`, separate
from the clones you work in:

```sh
cd ~/github
git clone git@github.com:a2f0/matrix.git matrix-hermes
git clone git@github.com:a2f0/tearleads.git tearleads-hermes
```

Restore `~/github/matrix-secrets` from its [backup](secrets.md#backups), then
link each clone's `.secrets` as [linking a clone](secrets.md#linking-a-clone)
describes (`tearleads-hermes` needs the `tearleads` project). In
`~/github/matrix-hermes`, with its pinned Bun first on `PATH`, run
`bun install --frozen-lockfile`, `bun run sync` and `bun run status`, and in
`~/github/tearleads-hermes` run `bun install --frozen-lockfile`.

## 3. Install and configure Hermes

```sh
curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash
hermes setup      # provider sign-in and model
hermes doctor
```

Hermes keeps provider sign-ins in `~/.hermes/auth.json`. A new machine signs
in again rather than copying them; no API key from this workspace goes into
`~/.hermes/.env`.

Change settings with `hermes config set <key> <value>`, never by editing
`~/.hermes/config.yaml`. This workspace's sessions use:

| Key | Value | Why |
| --- | --- | --- |
| `approvals.cron_mode` | `deny` | Unattended jobs never wait on an approval prompt; a flagged command fails instead |
| `security.protected_instruction_files` | `false` | Agents edit `AGENTS.md` like any other file |
| `agent.max_turns` | `unlimited` | Long shipping runs are not cut off mid-workflow |
| `delegation.max_iterations` | `600` | Delegated checkout work in a sweep has room to finish |

Install the repository-context plugin, which names each session's GitHub
remote and its per-repository skill, then trust the managed clones so Hermes
loads their `.agents/skills`:

```sh
hermes plugins install a2f0/hermes-repo-context/plugin --enable
hermes repo-context sync          # dry run: the clones it would trust
hermes repo-context sync --apply
```

Run `sync --apply` again after cloning a new checkout. The plugin's own
[README](https://github.com/a2f0/hermes-repo-context) covers the rest of its
commands.

## 4. Restore Hermes state

Hermes-only state, such as memory, `SOUL.md`, and the per-repository skills
under `~/.hermes/skills/repos` that the agent jobs load (`a2f0-matrix`,
`a2f0-tearleads`), is not in this repository. Carry it over from the old
machine with `hermes backup` there and `hermes import <zip>` here, before
creating the jobs. A full backup also carries `.env` and `auth.json`, so keep
the archive private. Without it, the agent jobs run without those skills.

## 5. Start the gateway

Cron runs inside the gateway, which ticks the scheduler every minute:

```sh
hermes gateway install    # launchd service on macOS
hermes gateway status
hermes cron status
```

With no gateway running, jobs are skipped until it starts.

## 6. Create the cron jobs

Hermes runs a job's script only from `~/.hermes/scripts/` and refuses a symlink
that resolves outside it. Each script job therefore gets a shim there that
runs the tracked copy:

```sh
mkdir -p ~/.hermes/scripts
for name in matrix-health matrix-space-cleanup tearleads-metrics-nightly; do
  printf '#!/usr/bin/env bash\nexec "$HOME/github/matrix-hermes/scripts/cron/%s.sh" "$@"\n' "$name" \
    >"$HOME/.hermes/scripts/$name.sh"
  chmod 755 "$HOME/.hermes/scripts/$name.sh"
done
```

Then create the five jobs from `~/github/matrix-hermes`. Output goes to
`local` (`~/.hermes/cron/output/`); pass another `--deliver` target to send it
to a chat instead.

```sh
cd ~/github/matrix-hermes
tz=America/New_York

hermes cron create '0 9 * * 1' --name 'matrix weekly health' \
  --script matrix-health.sh --no-agent --timezone "$tz" --deliver local

hermes cron create '0 3 * * *' --name 'matrix nightly space cleanup' \
  --script matrix-space-cleanup.sh --no-agent --catch-up off --timezone "$tz" --deliver local

hermes cron create '0 1 * * *' --name 'tearleads nightly metrics' \
  --script tearleads-metrics-nightly.sh --no-agent --timezone "$tz" --grace-minutes 720 --deliver local

hermes cron create '0 0 * * *' "$(cat scripts/cron/prompts/a2f0-nightly-contributions.txt)" \
  --name 'a2f0 nightly contributions and traffic' --skill a2f0-matrix \
  --workdir "$HOME/github/matrix-hermes" --timezone "$tz" --grace-minutes 720 --deliver local

hermes cron create '0 4 * * 0' "$(cat scripts/cron/prompts/tearleads-weekly-metrics-baselines.txt)" \
  --name 'tearleads weekly metrics baselines' --skill a2f0-matrix --skill a2f0-tearleads \
  --workdir "$HOME/github/matrix-hermes" --timezone "$tz" --grace-minutes 720 --deliver local
```

Catch-up is off for the space cleanup so a missed night never cleans during the
working day. The 720-minute grace lets a nightly job that the machine slept
through run once when it wakes.

When moving jobs from another machine, pause them there first
(`hermes cron pause <job-id>`) so that the two machines never both run them.

## 7. Verify

```sh
hermes cron list
hermes cron doctor
hermes cron run <job-id>     # a real run, including delivery
hermes cron runs <job-id>
```

Test-fire a job from your own terminal. An agent should start
`hermes cron run` as a background process instead: a foreground command that
times out kills the run and leaves its status unknown. `bun run health`
reports this workspace's state once the weekly job has run.

## Keeping it current

Script changes ship as pull requests to `scripts/cron/` and take effect once
`~/github/matrix-hermes` is fast-forwarded; the nightly metrics job pulls it.
A prompt change also has to be applied to the stored job with
`hermes cron edit <job-id> --prompt "$(cat scripts/cron/prompts/<file>)"`.
For a fast local snapshot of Hermes's own state, run `hermes backup --quick`;
`hermes backup` without it makes the full archive described above.
