# Health report

`bun run health` is where matrix proposes its own next work. It combines
checkout `status`, the [checkout audit](audit.md), and
[sweep retro](sweeps.md#retro) into one report with suggested next steps.
`--remote` adds GitHub discovery, the audit's registry and GitHub rules, each
default branch's CI from `agent-tool repo base-health`, and the branches each
repository has left on GitHub from `agent-tool branch prune`
([below](#orphaned-branches)).

```sh
bun run sync
bun run health --remote --markdown
```

It reads and reports only, and always exits 0; `bun run audit` is the check
that fails. Suggestions come in this order: free disk space below 50 GiB on the
volume holding the checkouts, repositories where `bun run teardown` fails,
ways Git or gh can leave SSH for GitHub ([below](#github-over-ssh)),
personal skills that override agent-tool's managed copies
([shared skills](tooling.md#shared-skills)), stale unsynced review ledger
events when telemetry sync is enabled, checkouts that are not
ready, red default branches ([base freshness](tooling.md#base-freshness)),
stale installs,
clones not linked to the [screenshot or video store](artifacts.md),
repositories to onboard or that discovery lost, branches left on GitHub
([below](#orphaned-branches)), failing audit rules, recurring
sweep friction without a recorded resolution, unfinished sweep entries, and
unmanaged checkout entries. JSON output has the same parts for agents;
`--markdown` is for people.

## Orphaned branches

Sessions working in parallel sometimes make the same change, and the one that
finishes second leaves a branch on GitHub, with or without a PR:
[tearleads#3692](https://github.com/a2f0/tearleads/pull/3692) was closed
unmerged, and its branch stayed until someone deleted it four days later.
Merged PRs leave branches too, in repositories where GitHub does not delete
them on merge.

The session that finds its change superseded retires its own branch, pushed or
not, with `agent-tool branch abandon <branch> <head> --body-file <reason>`,
previewing it before adding `--apply`. It closes the open PR with the reason as
its comment, deletes the branch on GitHub and in the checkout at exactly that
head, and, when the checkout holds the branch, returns it to its default
branch. The shared `ship-pr` skill says when, including which of two sessions
that found each other's PR yields: the newer one. From the workspace, run it as
`node_modules/.bin/agent-tool --repo checkouts/<name> branch abandon ...`,
which works whatever agent-tool the checkout pins.

`bun run branches [repo...]` runs agent-tool's `branch prune` for the
workspace's repository and each checkout's, or only the named checkouts, and
reports per repository what it would delete (`prune`), the branches holding
commits on no PR (`unmerged`), and whether GitHub deletes merged branches
itself (`deleteBranchOnMerge`). `--apply` deletes only branches where a PR at
the tip merged or closed, none is open, and no PR ever merged into the branch;
GitHub can restore each from its PR. Since it deletes branches whoever owns
them, run `--apply` only when a request authorizes it, such as a sweep's
cleanup step. It exits 1 when a repository cannot be read or a deletion fails.
agent-tool's
[workflows doc](https://github.com/a2f0/agent-tool/blob/main/docs/workflows.md#orphaned-branches)
lists every reason a branch is kept.

`health --remote` reads the same preview and, after onboarding and discovery,
suggests deleting orphaned branches with `bun run branches <checkout...> --apply`
(without names when the workspace's own repository has them), turning on
GitHub's automatic deletion of merged branches where it is off and merged PRs'
branches have built up (`gh repo edit <repo> --delete-branch-on-merge`), and
settling branches that hold commits on no PR and whose tip commit is at least a
week old. A recent tip is usually a session about to open its PR; an older one
is usually abandoned work. Inspect such a branch, and abandon it once another
change is known to have superseded it.

## GitHub over SSH

Agents reach GitHub only over SSH. An HTTPS URL sends Git to its credential
helper, and on macOS the helper that Xcode's system gitconfig sets
(`osxkeychain`) can wait on a keychain prompt that a background agent never
answers ([#61](https://github.com/a2f0/matrix/issues/61)). When port 22 times
out, retry SSH; never rewrite GitHub URLs to HTTPS. The machine setup makes a
blocked port 22 irrelevant:

- Git runs SSH with a Git-only config that sends `github.com` to
  `ssh.github.com` on port 443, with GitHub's host keys pinned, and an empty
  `credential.https://github.com.helper` clears inherited helpers. The
  [dotfiles](https://github.com/a2f0/dotfiles) gitconfig and its Ansible
  playbook provide both.
- `gh config set git_protocol ssh`, and the same with `--host github.com`,
  whose per-host value overrides the global one, so `gh repo clone` and
  `gh pr checkout` use SSH.
- Every checkout's `origin` fetches and pushes over SSH, which the `origin-ssh`
  audit rule checks.

Health inspects the first two without connecting: gh's protocol for
`github.com`, the credential helpers Git would ask for `https://github.com`,
and where Git's configured SSH command resolves `github.com` (`ssh -G`). Each
gap becomes a suggestion right after disk space and leftover processes, and
JSON output reports the findings under `git`. The audit's superseded-guidance
rule flags guidance that still rewrites GitHub URLs to HTTPS.

## Leftover processes

`bun run teardown [repo...]` runs agent-tool's `teardown` for the workspace and
every present checkout (or only the named ones), with the workspace's pinned
agent-tool and `--repo`. It lists processes recorded with `agent-tool proc
start` that still run, untracked processes inside a repository that listen on a
port, kept processes, and added worktrees, and exits 1 while anything remains or
an inspection fails. `--apply` stops recorded processes that were not started
with `--keep`; untracked processes and worktrees are only reported. It also
lists, once, the agent session's background shells still running
(`sessionShells`: pid, shell, and age, never their scripts). They never fail
teardown or get stopped, since one may be another delegate's live work, but a
coordinator finishing a sweep should find none it or its delegates started.
Before stopping one by pid, check with `ps -o ppid=,etime=,comm= -p <pid>` that
it is still that shell, since a pid can be reused: the same shell name, an
elapsed time matching the reported age, and your own harness as its parent
(`echo $PPID` in your shell prints your harness's pid). Those fields print no
arguments, which may hold secrets. Notes say when no
agent harness was found, so an empty list there means unknown, not none. Inside a
single checkout, `agent-tool teardown` is the same check, and the shared
`ship-pr`, `open-pr`, and `reset` skills run it before reporting work done, in
every harness.

## Freeing disk space

`bun run space` runs agent-tool's `space` command over the workspace and every
checkout. It is a dry run until `--apply`, removes only git-ignored, untracked,
regenerable paths in repositories no other process is working in, and adds
build output (`--builds`), installed dependencies (`--deps`), and machine-wide
developer caches (`--machine`) only when asked. From a single checkout or any
other repository, run that checkout's pinned `agent-tool space`; the managed
[space-cleanup skill](../.claude/skills/space-cleanup/SKILL.md) says how.
During other work, agents free space without asking, as the
[disk space standard](tooling.md#disk-space) says.

A suggestion is a proposal. Acting on one is a normal change under the request
that authorizes it: a sweep for a failing rule, a lesson PR for recurring
friction, onboarding for a new repository.

## Scheduled runs

Run the report on a schedule so drift and recurring friction surface without
anyone asking. The scheduled job fast-forwards a clean `main` workspace (and
refreshes its dependencies when `HEAD` moves), then runs `bun run sync` and
`bun run health --remote --markdown` with the pinned Bun first on `PATH`, and
delivers the Markdown. It creates no branches, PRs, or issues. In Hermes, a
weekly `cronjob` with that instruction
delivers the report as a message. Claude Code and Codex sessions, or a plain
cron or launchd entry that mails the output, can run the same two commands.

Disk cleanup can run on a schedule too, so build output is reclaimed before
the `space` warning fires. A nightly job runs
`bun run space --siblings --builds --min-age 8h --apply` from this workspace
with the pinned Bun first on `PATH`, adding `--machine` once a week so package
caches are not re-downloaded every day. `--siblings` reaches sibling clones,
sibling workspaces' checkouts, and linked worktrees; `--min-age 8h` skips any
repository with Git, working-tree, or build activity in the last eight hours,
so sessions active in that window keep their trees. It also relaxes the busy
check: an agent session left open but idle for longer, with no running worker
processes, no longer protects its repository, and that repository's build
output is removed. Never schedule `--deps` or
`--include-busy`. In Hermes this is a `--no-agent` cron job whose script runs
that command and prints its report, scheduled with catch-up off so a missed
night does not clean during the working day.

Tearleads metrics publish on a nightly schedule (`0 1 * * *`) as a Hermes
`--no-agent` (`no_agent: true`) cron job running
[`scripts/cron/tearleads-metrics-nightly.sh`](../scripts/cron/tearleads-metrics-nightly.sh)
against two dedicated standing
clones (`~/github/matrix-hermes` and `~/github/tearleads-hermes`, with
`.secrets` [linked](secrets.md#linking-a-clone)) that stay clean on `main`:

1. **Preflight (any failure aborts before deployment so stale data is never
   republished):** refuse dirty trees or non-`main` branches in both
   `~/github/matrix-hermes` and `~/github/tearleads-hermes`, put each clone's
   pinned Bun from `.mise.toml` first on `PATH` (never running `mise trust`),
   fast-forward both clones with `git pull --ff-only`, and run
   `bun install --frozen-lockfile` in each.
2. **Reviews telemetry (v2):** upload pending local review events with
   `bun run agent-tool reviews sync --json`, then refresh
   `../matrix-artifacts/reviews/summary.json` with
   `bun run reviews:report --r2-env-file` pointing at
   `../matrix-secrets/tearleads/prod/reviews-reader.env`.
3. **CI timings and delivery feeds:** refresh
   `../matrix-artifacts/tearleads/ci-timings.json` with
   `bun run ci:report --mirror-r2 --r2-env-file` (writer credentials) and
   refresh `../matrix-artifacts/tearleads/delivery.json` with
   `bun run delivery:report`.
4. **Nightly fixed-hardware M2 Pro probes (soft-fail isolated):** run
   `bun run tearleads:probes --repo-dir ~/github/tearleads-hermes --mirror-r2 --r2-env-file`
   (writer credentials). The collector is gated on `a2f0/tearleads` `main`
   advancing (touching `generatedAt` without re-running when `HEAD` is
   unchanged and all probes succeeded) and enforces a per-probe timeout
   (`--timeout-ms`). Isolate failures in this step as a soft warning so a
   transient browser, Playwright, or network hiccup never blocks publishing
   fresh Reviews, CI timings, and Delivery data: if probes fail and leave
   `nightly-probes.json` missing or stale past Tearleads' freshness limit, step
   5 passes `--without-nightly-probes` rather than aborting the whole deploy.
5. **Deploy and post-deploy verification:** from `~/github/tearleads-hermes`,
   run `./scripts/deploy/deployProductionMetrics.sh --skip-terraform` (adding
   `--without-nightly-probes` only when step 4 failed and left the probes feed
   unusable), which validates external feed schemas and freshness and builds
   `packages/metrics` from clean `main`. After deploy, run
   `agent-tool seo probe --page metrics.tearleads.com /`, and verify the live
   site in a bounded retry loop (6 attempts, 5 seconds apart,
   `Cache-Control: no-cache`) covering rendered section IDs
   (`id="section-reviews"`, `id="section-ci"`, and `id="nightly-probes"` when
   probes are present), the freshly generated UTC timestamp,
   `/data/index.json`, and `/badges/*.svg` (`endpoints.svg`, `tla-models.svg`,
   `lean-theorems.svg`, `engine-wasm.svg`, `ci-p50.svg`, `review-runs.svg`).

Because the nightly job writes outside Git and publishes directly from clean
`main`, it needs no agent session or pull request.

A separate weekly Sunday (`0 4 * * 0`) Hermes cron job keeps Tearleads'
committed Git-history baseline datasets current without nightly commit churn.
It runs an agent session against Tearleads (using an ephemeral worktree or
dedicated clone, or resetting `checkouts/tearleads` cleanly back to `main` via
`reset` after shipping so `bun run status` stays `ready` for sweeps) that
refreshes `packages/metrics/data/codebaseLines.json`, `apiSurface.json`,
`formalVerification.json`, and `codeHealth.json` via Tearleads'
`metrics:lines`, `metrics:api`, `metrics:formal`, and `metrics:health` package
scripts, validates the repository, and ships a reviewed pull request through
`ship-pr`.

**Metrics recovery procedures:**

- **Stale feed refresh:** rerun the stale generator (`bun run reviews:report`,
  `bun run ci:report`, `bun run delivery:report`, or `bun run tearleads:probes`)
  before retrying `./scripts/deploy/deployProductionMetrics.sh --skip-terraform`.
- **Temporary feed bypass:** pass `--without-reviews`, `--without-ci`,
  `--without-delivery`, or `--without-nightly-probes` to
  `./scripts/deploy/deployProductionMetrics.sh` during a manual deploy rather
  than weakening freshness or schema checks.
- **Probe soft-fail triage:** inspect the nightly log and the latest run's
  `status` and per-probe statuses in `nightly-probes.json`, then (outside the
  `0 1 * * *` nightly window so only one R2 writer runs at a time) reproduce or
  re-record the failing subset on the M2 Pro host with
  `bun run tearleads:probes --repo-dir ~/github/tearleads-hermes --force --probes <csv> --mirror-r2 --r2-env-file <writer-env>`.
- **R2 restore:** recover missing local caches, CI run stores, or probe history
  from private R2 as documented in
  [private R2 mirror and recovery](artifacts.md#private-r2-mirror-and-recovery).

### Hermes cron jobs

The scheduled jobs' scripts and prompts are tracked in
[`scripts/cron/`](../scripts/cron/), so they are reviewed like any other change
and survive a lost machine. They run in Hermes's standing clone,
`~/github/matrix-hermes`; each script finds its workspace from its own location
and its siblings (`tearleads-hermes`, `matrix-secrets`) next to it. Scripts and
prompts name secret files but never contain secret values.

| Job | Schedule (America/New_York) | Kind | Source |
| --- | --- | --- | --- |
| `matrix weekly health` | `0 9 * * 1` | no-agent script | [`matrix-health.sh`](../scripts/cron/matrix-health.sh) |
| `matrix nightly space cleanup` | `0 3 * * *`, catch-up off | no-agent script | [`matrix-space-cleanup.sh`](../scripts/cron/matrix-space-cleanup.sh) |
| `tearleads nightly metrics` | `0 1 * * *` | no-agent script | [`tearleads-metrics-nightly.sh`](../scripts/cron/tearleads-metrics-nightly.sh) |
| `a2f0 nightly contributions and traffic` | `0 0 * * *` | agent, skill `a2f0-matrix`, workdir the workspace | [`a2f0-nightly-contributions.txt`](../scripts/cron/prompts/a2f0-nightly-contributions.txt) |
| `tearleads weekly metrics baselines` | `0 4 * * 0` | agent, skills `a2f0-matrix` and `a2f0-tearleads`, workdir the workspace | [`tearleads-weekly-metrics-baselines.txt`](../scripts/cron/prompts/tearleads-weekly-metrics-baselines.txt) |

Hermes runs a job's script only from `~/.hermes/scripts/` and refuses a symlink
that resolves outside it, so each script job uses a two-line shim there that
executes the tracked copy:

```sh
#!/usr/bin/env bash
exec "$HOME/github/matrix-hermes/scripts/cron/matrix-health.sh" "$@"
```

A merged change to a script takes effect on the job's next run, once the
standing clone is fast-forwarded (all three shell jobs share
`scripts/cron/lib.sh` to serialize via `~/.hermes/locks/` and fast-forward a
clean `main` clone). An agent
job stores its prompt in Hermes, so after changing a prompt file, apply it with
`hermes cron edit <job-id> --prompt "$(cat scripts/cron/prompts/<file>)"`.
[Bootstrapping Hermes](hermes.md) sets up a new machine and creates every job.
