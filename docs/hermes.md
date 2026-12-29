# Bootstrapping Hermes

This page sets up [Hermes Agent](https://hermes-agent.nousresearch.com/docs/)
on a new machine to work in this workspace and run its scheduled jobs. The
jobs themselves are described in
[Hermes cron jobs](health.md#hermes-cron-jobs); their scripts and prompts are
tracked in [`scripts/cron/`](../scripts/cron/).

There are two paths. Moving from another machine carries Hermes's own state
(settings, sign-ins, memory, per-repository skills, and the jobs) in a backup
archive. A fresh machine configures it and creates the jobs from scratch.
Steps 1 to 3 apply to both.

## 1. Prerequisites

- GitHub over SSH, as [GitHub over SSH](health.md#github-over-ssh) describes,
  and `gh auth status` passing. The agent jobs push and open pull requests
  unattended, so an HTTPS remote that waits on a keychain prompt stalls them.
- A GPG signing key whose passphrase gpg-agent caches. The agent jobs sign
  their commits and fail until the key is unlocked after a reboot.
- The pinned tools under `~/.local/share/mise/installs`: Bun from each clone's
  `.mise.toml`, and every tool a checkout the agent jobs ship pins (for
  example ShellCheck from `checkouts/a2f0/.mise.toml`). `jq` and `gh` on
  `PATH`.
- A reviewer CLI that agent-tool's review can run (Codex, Claude Code, or
  `agy`), signed in. Both agent jobs ship through `ship-pr`, which requires an
  independent review.

## 2. Clones and secrets

The jobs run in dedicated standing clones that stay clean on `main`, separate
from the clones you work in:

```sh
cd ~/github
git clone git@github.com:a2f0/matrix.git matrix-hermes
git clone git@github.com:a2f0/tearleads.git tearleads-hermes
```

Restore `~/github/matrix-secrets` from its [backup](secrets.md#backups). Link
`.secrets` only in `tearleads-hermes`, to the `tearleads` project, as
[linking a clone](secrets.md#linking-a-clone) describes. matrix reads
`../matrix-secrets` directly and does not ignore a `.secrets` link, which would
leave `matrix-hermes` dirty and make every job refuse to run. In
`~/github/matrix-hermes`, with its pinned Bun first on `PATH`, run
`bun install --frozen-lockfile`, `bun run sync` and `bun run status`, and in
`~/github/tearleads-hermes` run `bun install --frozen-lockfile`.

## 3. Install Hermes

```sh
curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash
```

Do not start the gateway yet: it is what runs the jobs.

## 4a. Moving from another machine

On the old machine, write a full backup in which every job is paused, so the
new machine never runs a job the old one also runs:

```sh
hermes backup --routines-paused -o ~/hermes-move.zip
```

The archive carries `~/.hermes/.env`, the sign-ins in `auth.json`, settings,
memory, `SOUL.md`, the per-repository skills under `~/.hermes/skills/repos`
that the agent jobs load (`a2f0-matrix`, `a2f0-tearleads`), the cron jobs, and
the shims in `~/.hermes/scripts`. Keep it private and delete it once restored.
On the new machine:

```sh
hermes import ~/hermes-move.zip
hermes doctor
hermes repo-context sync --apply   # trust this machine's clones
```

Continue with step 5 and skip step 6: the imported jobs and shims are already
in place, paused. Once step 7 checks out, pause each job on the old machine
(`hermes cron pause <job-id>`), then resume it here
(`hermes cron resume <job-id>`).

## 4b. Setting up a fresh machine

```sh
hermes setup      # provider sign-in and model
hermes doctor
```

Hermes keeps provider sign-ins in `~/.hermes/auth.json`; no API key from this
workspace goes into `~/.hermes/.env`. Change settings with
`hermes config set <key> <value>`, never by editing `~/.hermes/config.yaml`.
This workspace's sessions use:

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

Run `sync --apply` again after cloning a new checkout (or run
`hermes skills trust <path>` directly). In an untrusted clone where discovery
skips project skills, read `.agents/skills/<name>/SKILL.md` directly rather
than falling back to a stale personal copy. The plugin's own
[README](https://github.com/a2f0/hermes-repo-context) covers the rest of its
commands. A fresh machine has no per-repository skills, so the agent jobs run
without `a2f0-matrix` and `a2f0-tearleads` until the agent writes them again.

## 5. Start the gateway

Cron runs inside the gateway, which ticks the scheduler every minute:

```sh
hermes gateway install    # launchd service on macOS
hermes gateway status
hermes cron status
```

While no gateway runs, agent jobs are skipped.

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

## 7. Verify

```sh
hermes cron list
hermes cron doctor
hermes cron run <job-id>     # a real run, including delivery
hermes cron runs <job-id>
```

Test-fire a job from your own terminal. An agent should start
`hermes cron run` as a background process instead: a foreground command that
times out kills the run and leaves its status unknown. Each run's output is
kept under `~/.hermes/cron/output/`.

## Keeping it current

Script changes ship as pull requests to `scripts/cron/` and take effect once
`~/github/matrix-hermes` is fast-forwarded; the scheduled shell jobs share
`scripts/cron/lib.sh` to serialize runs against the same clone via
`~/.hermes/locks/` and fast-forward a clean `main` clone automatically.
A prompt change also has to be applied to the stored job with
`hermes cron edit <job-id> --prompt "$(cat scripts/cron/prompts/<file>)"`.
`hermes backup --quick` takes a fast snapshot of Hermes's own state (settings,
sessions, sign-ins and cron); `hermes backup` without it writes the full
archive described in step 4a.
