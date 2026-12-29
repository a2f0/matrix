# matrix

An agent workspace for making one change across many repositories. It keeps a
fresh clone of every managed repository under `checkouts/`, separate from the
clones you work in day to day, so one coordinating agent can sweep them all
without touching in-progress work.

```text
matrix.json          Managed repositories and discovery settings
checkouts/<name>/    One clone per repository (gitignored)
src/                 The matrix CLI: sync, status, discover, audit, health, teardown, branches, deploy-secrets, sweep
skills/              matrix's own skills, such as merged-commits
scripts/reports/     Executable reports: mergedCommits.ts, updateContributions.ts, updateTraffic.ts, reviewsBackfill.ts, reviewsReport.ts, ciReport.ts, deliveryReport.ts, and tearleadsProbes.ts
scripts/secrets/     Backup entrypoint for ../matrix-secrets
scripts/sentry/      Sentry MCP launcher for every harness
scripts/testing/     The steps bun run check runs
AGENTS.md            Coordinator rules for sweeps
```

## Quick start

Requires Bun 1.4.2 or newer, Git, and an authenticated `gh` for discovery.
[mise](https://mise.jdx.dev/) installs the development Bun version pinned in
`.mise.toml`; CI uses the same pin.

```sh
mise install
bun install --frozen-lockfile
bun run sync
bun run status
```

## Commands

| Command | Behavior |
| --- | --- |
| `bun run sync [repo...]` | Clone missing checkouts, fetch all, fast-forward clean default branches |
| `bun run status [repo...]` | Report branch, local changes, and distance from origin's default branch |
| `bun run discover [--apply]` | Compare `matrix.json` with the owner's repositories; `--apply` adds new ones |
| `bun run audit [repo...] [--rule <id>]... [--remote]` | Check checkouts against the shared standards; `--remote` also fails agent-tool pins that trail a release by a week |
| `bun run health [--remote] [--markdown]` | Combine disk space, status, audit, discovery, and sweep friction into suggested next steps |
| `bun run teardown [repo...] [--apply]` | Report what the workspace and each checkout still run (recorded processes, untracked listeners, worktrees); `--apply` stops recorded processes |
| `bun run branches [repo...] [--apply]` | List branches on GitHub that merged or closed PRs left behind, and those holding commits on no PR; `--apply` deletes the former |
| `bun run space [repo...] [--siblings] [--min-age <duration>] [--builds] [--deps] [--machine] [--apply]` | List regenerable, git-ignored output and caches to free disk space; `--siblings` adds matching clones and worktrees outside `checkouts/`, `--min-age` skips recently active repositories, `--apply` removes them |
| `bun run artifacts <status\|link\|capture> [repo...] [--apply]` | Share screenshots through `../matrix-artifacts`: link each clone's `.screenshots`, capture under a lock, and report each capture's commit |
| `bun run artifacts:videos <status\|link\|capture> [repo...] [--apply]` | Share marketing videos through `../matrix-artifacts`: link each clone's `.videos`, capture and assemble under a lock, and report each capture's commit |
| `bun run perf <serve\|measure\|shot\|diff\|graph> [args...] [--from checkouts/<name>]` | Measure page load from a checkout: serve a build over HTTP/2, time cold loads to a ready signal, and diff screenshots for fidelity |
| `bun run merged-commits [today\|yesterday\|YYYY-MM-DD] [--timezone IANA]` | Count original commits in merged PRs across the matrix, with separate workspace-inclusive totals |
| `bun run contributions [--since YYYY-MM-DD] [--timezone IANA] [--profile DIR]` | Count each day's original commits in every matrix repository into the profile repository's history, backfilling missed days, for its web page's contributions grid |
| `bun run traffic [--profile DIR]` | Record each matrix repository's daily page views and unique visitors from GitHub's 14-day traffic window into the profile repository's traffic history, for its web page's visitors chart |
| `bun run reviews:backfill [--source DIR]... [--ledger DIR] [--dry-run]` | Scan local Claude transcript JSONL files (including `subagents/`) for historical `review-receipt` lines and write immutable `source: "backfill"` v1 events into the local review ledger without overwriting existing files |
| `bun run reviews:report [--out FILE] [--local-only] [--r2-only] [--skip-github] [--mirror-r2]` | Incrementally pull immutable v1 review ledger events from private R2 (`AGENT_TOOL_REVIEWS_R2_*`, `--r2-env-file`, or `telemetry.json`; `--mirror-r2` needs write access), verify public visibility via GitHub (`--skip-github` is for offline tests and requires `--out`), join PR metadata, and write `summary.json` outside Git (`../matrix-artifacts/reviews/summary.json`); its closed public schema (`schemaVersion` 2: caller-by-reviewer, diff-size, token usage, retry, turnaround, per-repository, and compact per-run rows) is `scripts/reports/reviews/schema.ts` |
| `bun run ci:report [--repo OWNER/NAME] [--workflow FILE]... [--out FILE] [--repo-dir DIR] [--cache-dir DIR] [--since YYYY-MM-DD] [--import FILE]... [--turbo-cache] [--mirror-r2] [--r2-env-file FILE]` | Merge `agent-tool ci timings --json` exports of a public repository's workflows (default: a2f0/tearleads' `ci.yml`, `core.yml`, `protocol-models.yml`, and `kani-and-fuzz.yml`; otherwise discovered from `.github/workflows/`) into a private run store (keyed by run id and attempt, so history outlives GitHub's 90 days), and write the closed-schema `ci-timings.json` outside Git (`../matrix-artifacts/<name>/ci-timings.json`) |
| `bun run delivery:report [--repo OWNER/NAME] [--out FILE] [--since YYYY-MM-DD] [--traffic-file FILE] [--skip-live-traffic]` | Aggregate a public repository's merged pull requests (default: a2f0/tearleads; counts, lead time, size, Conventional Commit types) and page-view trend from the profile repository's traffic history into the closed-schema `delivery.json` outside Git (`../matrix-artifacts/<name>/delivery.json`) |
| `bun run tearleads:probes [--out FILE] [--repo-dir DIR] [--force] [--probes CSV] [--timeout-ms MS] [--mirror-only] [--mirror-r2] [--r2-env-file FILE]` | Run a2f0/tearleads' fixed-hardware nightly performance and drift probes (using its pinned `.mise.toml` tools), validate `nightly-probes.json` against the closed v1 schema outside Git (`../matrix-artifacts/tearleads/nightly-probes.json`), and optionally merge and mirror to private R2 |
| `bun run deslop [repo...] [--limit N] [--min-score N] [--include-tests] [--json]` | Rank source files by simplification leads (duplicated blocks, oversized files, long functions, suppression clusters, thin-wrapper cascades) in the workspace and each checkout, with `agent-tool deslop`; read-only |
| `bun run state-machines [repo...] [--limit N] [--min-score N] [--json]` | Rank source files that look like implicit state machines (lifecycle booleans toggled together, status strings written from many places) in the workspace and each checkout, with `agent-tool state-machines`; read-only |
| `bun run secrets:backup [dir] [--password-file f \| --no-password]` | Archive `../matrix-secrets`, GPG-encrypted unless `--no-password` |
| `bun run secrets:deploy [repo...] [--apply]` | Compare each repository's `ci/` secrets and variables with GitHub Actions; `--apply` sets them |
| `bun run sweep <start\|record\|report\|list\|retro>` | Record a sweep's per-repository ledger and group its friction across sweeps |

Repositories are named as `owner/name` or by checkout name; none selects all.
Output is JSON for coordinating agents; `sync` also prints progress to stderr
and exits non-zero when any repository errors.

`sync` never resets, stashes, or deletes. For an existing checkout it verifies
that `origin` is the managed repository, fetches, and refreshes `origin/HEAD`.
It fast-forwards only when the default branch is checked out with no local
changes. A dirty checkout, another branch, a detached HEAD, or unpushed local
commits are reported as `skipped`, and a fast-forward that would overwrite
ignored local files fails instead. Git hooks and fsmonitor are disabled for
these operations; configured filter drivers such as Git LFS still run.

`status` reads local state only. A checkout is `ready` when it is on origin's
default branch at its last fetched commit with no local changes; `ahead` and
`behind` compare HEAD with that branch. Checkouts must be standalone, full
clones: symlinks, worktrees, and linked Git directories are rejected, and any
assume-unchanged or skip-worktree entry (including a sparse checkout) counts as
a local change that needs attention. Entries under `checkouts/` that the
manifest does not manage are listed as `unmanaged` and left alone.
For the workspace (`workspace`) and each checkout, `agentTool` compares any
`@a2f0/agent-tool` pin with `node_modules` and `install` compares every direct
and workspace `dependencies` and `devDependencies` registry entry in `bun.lock`
(excluding `optionalDependencies`, `peerDependencies`, and other-platform
entries) with `node_modules`.
`staleInstalls` lists those that lag either (`workspace` for the matrix root);
reinstall dependencies there, which `sync` never does.

`audit` checks each checkout's files against the standards the matrix shares:
agent guidance, ignore rules, agent-tool adoption, output capture, README
structure, brand images, and stale copies of commands that agent-tool replaced.
It reports failing repositories by rule and never changes a checkout; see
[checkout audit](docs/audit.md). `deps` maps internal `@a2f0/*`
producer-to-consumer package dependencies, topological shipping waves, and
stale npm or Git-SHA pins across the workspace and checkouts. `health` rolls
status, the audit, discovery,
and recurring sweep friction into one report of suggested next steps, meant to
run on a schedule; see [health report](docs/health.md).
[Bootstrapping Hermes](docs/hermes.md) sets up Hermes and its scheduled jobs on
a new machine.

`merged-commits` uses authenticated `gh` to read every selected PR's commits,
without syncing or changing checkouts. `scripts/reports/mergedCommits.ts` is
the same command as an executable, so it also runs without `bun run`. It
defaults to today in the machine's local timezone; for example,
`bun run merged-commits yesterday --timezone America/New_York` selects the
previous Eastern calendar day, including DST.
JSON includes per-PR evidence and distinct original commit counts per repository,
plus comparisons with one squash commit or one additional merge commit per PR.
Existing branch merge commits are already included; overlapping PR commits are
deduplicated and reported separately. Historical dates use today's `matrix.json`,
and the captured `asOf` cutoff makes today's report partial.

`contributions` keeps the per-day counts behind a GitHub-style contributions
grid, which the owner's `<owner>/<owner>` profile repository serves as a web
page. It records each day's counts for every repository in the matrix and this
workspace that merged a pull request that day, so the page can total any set
of them, and a recounted day replaces every repository's count. It counts
every day its `contributions/commits.json` is missing or counted before the day
ended, so a run after a gap backfills the days in between, and the first run
counts 53 weeks; `--since` adds earlier days, and every counted day stays in
the history. A version 1 history, which kept only each day's totals, is
counted again in full from its oldest day with today's `matrix.json`, so its
past totals change where the manifest has. It writes only into a profile
checkout that `bun run status` reports ready, ignoring changes to the history
it writes. `--profile` writes into another directory as it is. The run leaves
the history there to ship as a pull request, and merging it deploys the page.
It pages each repository's merged PRs once for the whole range rather than
once per day. A day counted after it ended is final, so a repository added to
`matrix.json` later counts only from the day it was added; delete those days
from the history to count them again.

`traffic` keeps the profile repository's `traffic/views.json`: each
repository's page views and unique visitors per UTC day, from GitHub's traffic
API, for every repository in the matrix and this workspace. GitHub keeps only
the last 14 days and only shows them to accounts with push access, so each run
replaces those days with GitHub's current counts and keeps every older day;
skipping more than two weeks loses the days in between for good. GitHub counts
unique visitors per repository, so a day's total across repositories counts a
visitor once for each repository they viewed. It writes into the profile
checkout under the same readiness rule as `contributions`, and each ignores the
other's file, so both can run before one pull request ships them.

`ci:report` and `delivery:report` default to `a2f0/tearleads` (feeding the CI &
Delivery tab of metrics.tearleads.com) and accept `--repo <owner/name>` for any
public repository (repositories outside `a2f0/` require `--out`, and
`ci:report` also requires `--repo-dir`, so default paths in
`../matrix-artifacts/<name>/` and `checkouts/<name>` never collide). Both write only
aggregates: a closed schema, checked key by key before every write, holds no
branch names, actors, emails, commits, PR numbers, or titles, and each refuses
to publish unless GitHub reports the target repository as public. `ci:report`
runs agent-tool's export in a clone (`--repo-dir`, default its matrix checkout
for `a2f0/*`, required outside `a2f0/`)
and keeps each workflow's merged runs in a private store (`--cache-dir`, default
`~/.local/state/matrix/ci-timings`); `--workflow <file>` (repeatable) overrides
the workflow set (partial subsets require `--out` and cannot `--mirror-r2`),
while other repositories discover `.github/workflows/*.{yml,yaml}` automatically.
Its first run reads GitHub's whole 90-day
window, about an hour of API reads for `ci.yml`; later runs read from two days
before the newest stored run (skipping per-run jobs reads for finished runs
already in the store and checkpointing incoming runs to disk so an interrupted
export keeps its progress), or from the start of an earlier export that
stopped before its oldest run (its limit or GitHub's listing cap), until one
covers it. `--import` merges saved exports instead of exporting
from GitHub (the public check still asks GitHub), `--turbo-cache` also reads every job log for Turbo cache counts (one
read per job, so use it for short windows), and `--mirror-r2` merges with and
uploads the stores and summary to `<prefix>/ci-timings/v1/<owner>/<name>/` in
the private reviews bucket, with the same credential sources as
`reviews:report`. The summary gives, per workflow, daily and weekly runs by
conclusion, the re-run rate and flaky passes (runs whose latest attempt,
above 1, succeeded), wall-clock and start-lag p50/p90 over
successful first attempts, Turbo hit rates, the lanes that finished last, and
the pass streaks of `kani-and-fuzz.yml`'s nightly `Kani proofs` and
`Nightly libFuzzer` jobs over scheduled runs. `core.yml` and
`protocol-models.yml` are reusable workflows `ci.yml` calls, so their own runs
are only manual dispatches. `delivery:report` reads the profile repository's
`traffic/views.json` (`bun run traffic`) when it tracks the repository and
merges GitHub's current 14-day window in memory, without changing that file. `tearleads:probes` wraps
a2f0/tearleads' fixed-hardware nightly probes collector using that clone's
pinned `.mise.toml` tools (without running `mise trust`), validates the
append-only `nightly-probes.json` history against the closed v1 schema, and
with `--mirror-r2` pulls and merges remote history before collecting and uploads
the validated history to `<prefix>/nightly-probes/v1/a2f0/tearleads/nightly-probes.json`
in the same private R2 bucket (`--mirror-only` validates, merges, and mirrors
without running the collector).

## Managed repositories

`matrix.json` is the source of truth:

```json
{
  "schemaVersion": 1,
  "protocol": "ssh",
  "discover": { "owner": "a2f0", "visibility": "public", "exclude": ["a2f0/matrix"] },
  "repos": ["a2f0/a2f0.net", "a2f0/tearleads"]
}
```

`protocol` selects SSH or HTTPS URLs for new clones; existing checkouts may use
either. `discover` lists the owner's non-fork, unarchived repositories with the
given visibility (`public`, `private`, or `all`) and adds new ones in name
order. `--apply` rewrites `matrix.json` as two-space JSON with one array entry
per line; keep the file in that form so an applied change shows only the added
repositories. Managed repositories that discovery no longer finds are reported
as `notDiscovered` but stay managed, so repositories added by hand are
preserved.
Remove a repository by editing `repos`; its checkout is then reported as
unmanaged until you delete it. [docs/onboarding.md](docs/onboarding.md)
describes onboarding a repository, including adopting agent-tool in one that
lacks it.

## Secrets

Secrets for every managed repository live in `../matrix-secrets`, one namespace
per repository with `staging/`, `prod/`, and `ci/` folders. Each clone links its
gitignored `.secrets` there. Backups and GitHub Actions values are managed from
this workspace; see [docs/secrets.md](docs/secrets.md), which also registers
the Sentry MCP server that reads every project's errors. Terraform state lives
in one Cloudflare R2 bucket per repository; see
[docs/terraform-state.md](docs/terraform-state.md).

## Screenshots

Captured screenshots and marketing videos for every managed repository live in
`../matrix-artifacts`, one namespace per repository, and each clone links its
gitignored `.screenshots` and `.videos` there. A capture in one clone updates
every clone, so a deploy or review from any of them uses the newest captures
without recapturing; see [docs/artifacts.md](docs/artifacts.md).

## Sweeps

Start a harness at the workspace root, so every checkout is inside its working
directory, and describe the change:

> Make sure every repository's package manifests declare `"license": "UNLICENSED"`.
> Open a PR per repository; do not merge.

[docs/sweeps.md](docs/sweeps.md#procedure) defines the procedure: sync and check
status, read each checkout's own guidance, use one `<type>/<topic>` branch per
sweep, delegate at most four repositories at a time, validate and independently
review each repository, publish a package release before the repositories whose
change needs it, and report a per-repository ledger, on a tracking issue when
one is requested. Each repository ships under its own policy and pinned
agent-tool; matrix never overrides a repository's rules.

`bun run sweep` keeps that ledger in Git's common directory, never committed,
along with the friction each repository hit: retries, fallbacks, declined
review findings, and steps that needed a person. `bun run sweep retro` groups
friction across sweeps, so a cause that recurs becomes a fix or a lesson
instead of a surprise next time, and `bun run sweep resolve` records that
resolution until the cause comes back. See [sweep ledgers](docs/sweeps.md).

Dependency sweeps follow the shared `update-dependencies` skill and the
[dependency maintenance guide](docs/dependency-upgrades.md). They ship through
merge and normal merge-triggered releases unless you ask for a narrower stopping
point. Upgrade evidence goes in PRs; reusable procedures and active constraints
live in each repository's maintenance docs.

The shared skills come from the exact-pinned
[`@a2f0/agent-tool`](https://www.npmjs.com/package/@a2f0/agent-tool) package,
which installs matching copies for Claude in `.claude/skills` and
Antigravity CLI (`agy`), Codex, OpenCode, and Hermes in `.agents/skills`;
OpenCode and omp discover both layouts too.

[Tooling and layout](docs/tooling.md) defines shared command ownership, script
locations, and documentation structure across the matrix. Repository-specific
validation and release requirements remain in each checkout's guidance.

## Development

```sh
bun run check
```

`bun run check` runs what CI runs: the typecheck, Biome (`bun run lint`;
`bun run lint:fix` formats and applies safe fixes), the module-graph check,
knip's unused-code check (`bun run knip`), the tests, and the managed-skill
checks. Tests build temporary local Git remotes and make no network calls.
`bunfig.toml` limits `bun test` to `src`, so it never runs the checkouts' suites.
