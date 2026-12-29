# Sweep ledgers

`bun run sweep` records what happened in each repository during a sweep and
the friction met along the way, and `sweep retro` groups that friction across
sweeps so recurring causes become lessons instead of being rediscovered. The
[procedure](#procedure) below says when to call each command.

```sh
bun run sweep start chore/topic --topic "Describe the change" [repo...]
bun run sweep brief chore/topic [repo...] [--remote] [--markdown]
bun run sweep record chore/topic dnbm --status open --head <oid> --pr <url>
bun run sweep record chore/topic dnbm --status merged --merge <oid> \
  --reviewer codex --verdict CLEAN --retry enospc:"bun install ran out of space"
bun run sweep report chore/topic [--markdown]
bun run sweep list
bun run sweep retro [branch...] [--last 5] [--min-repos 2] [--min-sweeps 2]
```

## Procedure

Coordinate a sweep from a session started in this workspace root; checkouts
outside a session's working directories can make delegated agents stop for
permission prompts.

1. Run `bun run sync`, then `bun run status`. Without named targets, a sweep
   covers every managed checkout where the change applies. Change only `ready`
   checkouts; report the rest rather than resetting, stashing, or discarding
   them. Ship an untracked `.DS_Store`'s ignore rule instead of deleting it. A
   clean checkout on a renamed former default branch with a gone upstream may
   switch to the current default with user approval (keep the old branch; move
   aside rather than delete untracked files). Reinstall here first if
   `staleInstalls` lists `workspace`, and tell stale checkouts' delegates to
   reinstall before running scripts. Open the ledger with
   `bun run sweep start <branch> --topic <text> [repo...]`.
2. Each checkout is its own repository; `matrix/AGENTS.md` stops at its
   boundary. Read the checkout's `AGENTS.md`, README, and linked docs before
   editing, and run Git, `gh`, package, and test commands inside it.
3. Inspect before editing and inventory every form of the target (including
   shell variables and repository-owned skills). Start from `bun run audit`
   failures when applicable. When the change does not apply or is already true,
   record `unchanged` and leave the checkout untouched. Dependency sweeps follow
   `update-dependencies` (without agent-tool, run its Terraform plan check
   through the
   [plan helper](dependency-upgrades.md#plan-helper-for-checkouts-without-agent-tool))
   and keep constraints vs. run evidence per
   [dependency maintenance](dependency-upgrades.md#where-information-belongs).
4. Use one `<type>/<topic>` Conventional Commits branch across the sweep,
   created with
   `agent-tool branch create <branch> --base <default-branch> --remote origin`
   and pushed with `agent-tool branch push <reviewed-head> --remote origin`
   using the checkout's pinned CLI. Run its documented setup before committing
   so its hooks run. Put pinned tools from `~/.local/share/mise/installs` first
   on `PATH` after any `cd` ([delegate briefs](#delegate-briefs)); never run
   `mise trust`. Commit only the sweep's change.
5. Ship each checkout independently with `ship-pr` using its pinned agent-tool
   (or `node_modules/.bin/agent-tool --repo checkouts/<name>` from this
   workspace when absent). Order producer -> consumer releases: merge the
   producer, confirm its publish run and registry tarball, then start consumers
   against the exact version (if the producer's publish fails after merge, pin
   the first release that publishes once its tarball confirms the change). Wait
   for CI with `agent-tool pr checks --wait --head <reviewed-head>`.
6. Dependency updates ship through merge and normal merge-triggered publish or
   deploy unless a narrower scope is requested; other sweeps stop at open PRs
   unless merging is authorized. Poll npm for propagation after publish; never
   weaken repo policy or pin unpublished builds (report waiting consumers as
   blocked).
7. Delegate one checkout per subagent when supported; do not edit delegated
   checkouts yourself. Cap at four delegates and two heavy suites at once
   ([scheduling](#scheduling)). Abandon superseded branches
   ([orphaned branches](health.md#orphaned-branches)) and record the checkout
   `unchanged`, naming the superseding PR. Record status, commits, PR, review,
   and friction as it happens (`--retry`, `--fallback`, `--declined`, `--manual`
   with kebab-case causes) via `bun run sweep record <branch> <repo>` (or
   `bun run --cwd <workspace> sweep record`), finishing with
   `bun run sweep report <branch>`.
8. After PRs merge, use the `reset` skill
   (`agent-tool repo cleanup <pr> <shipped-head> --apply`, honoring stronger
   cleanup where present), prune ephemeral worktrees/clones while keeping
   standing checkouts ([ephemeral checkouts](tooling.md#ephemeral-checkouts)),
   reinstall dependencies/hooks, and run `bun run sync`. If authorized,
   `bun run branches <repo...> --apply` prunes orphaned branches.
9. Run `bun run sweep retro` before reporting; resolve recurring causes in the
   owning repository (shipped PR or listed follow-up) and record with
   `bun run sweep resolve` ([retro](#retro)). Never weaken policy for friction;
   replace prose with commands when possible.

## Storage

A ledger lives in Git's common directory, at
`.git/matrix/sweeps/<url-encoded branch>/`, beside agent-tool's run receipts:
`sweep.json` holds the branch, topic, tracking issue, start time, and
repositories, and `repos/<checkout>/` holds one repository's updates. Files are
private to the user and never committed, since run-specific evidence belongs in
PRs and tracking issues rather than a repository journal. Each `record` adds the
next numbered update file and never rewrites one, so the coordinator and
parallel delegates can record at once without losing each other's changes; an
entry is its updates replayed in the order they were recorded.

`sweep start` refuses a branch that already has a ledger, and a start that
fails leaves nothing behind, so a corrected retry succeeds. It builds the
ledger in a `.start-*` staging directory beside the others and renames it into
place complete, so a start killed midway leaves only staging that no command
reads and that is safe to delete. A ledger directory without `sweep.json`,
which an older matrix could leave, is reported by `start`, `record`, and
`report` with the instruction to remove it. It records every
selected repository, all of them by default: a ready checkout starts `pending`
at its current commit, and any other is `skipped` with the reason `status`
gives, such as `on branch feat/x` or `checkout missing; run sync`. A checkout
whose `node_modules` lags its agent-tool pin or `bun.lock` gets a note to
reinstall.

## Entries

| Option | Records |
| --- | --- |
| `--status` | `pending`, `skipped`, `unchanged`, `in-progress`, `open`, `merged`, `blocked`, or `failed` |
| `--reason` | Why it was skipped, unchanged, blocked, or failed; a different status without a reason clears the old one, and the same status keeps it |
| `--base`, `--head`, `--merge` | Full commit IDs: the pinned base, the reviewed head, and the merge commit |
| `--pr` | The pull request URL |
| `--validation`, `--deploy`, `--cleanup` | Short outcomes, such as `check passed: 164 tests` or `merged; deployed` |
| `--reviewer`, `--verdict` | The independent reviewer and its final `BLOCKER`, `MAJOR`, `MINOR`, `SUGGESTION`, or `CLEAN` |
| `--note` | Anything else worth keeping; repeatable |

`unchanged` means the change did not apply or was already true. `open` is the
final status when a request stops at open PRs. `report` lists repositories
still `pending`, `in-progress`, or `blocked` as `remaining`.

Record only what a PR or tracking issue could show: never secret values,
private log contents, Terraform state, or plan output.

## Friction

Friction is anything that made a repository take longer than the procedure
says. Record each occurrence as an event with a kind and a cause:

| Option | Use when |
| --- | --- |
| `--retry` | A step passed only on a rerun: a flaky suite, `ENOSPC`, CI that registered late |
| `--fallback` | A documented tool, reviewer, or command failed or was missing, and a substitute was used |
| `--declined` | A review finding was declined as a settled decision |
| `--manual` | The user, or a step outside the procedure, was needed |

The value is a kebab-case cause, optionally followed by a colon and a detail:
`--retry browser-timing:"ct browser suite timed out once"`. Name the cause, not
where it happened, and reuse causes from earlier ledgers so retro can group
them; `sweep record` warns when a cause is new for its kind and lists the ones
earlier ledgers use. Common causes:

| Cause | Meaning |
| --- | --- |
| `machine-load` | A test or hook timed out because the host was saturated |
| `browser-timing` | A browser test timed out or raced, typically under load |
| `enospc` | The disk filled during validation |
| `ci-late`, `ci-cancelled`, `ci-wait-timeout` | CI registered late, a new run cancelled the one being waited on, or a job outlasted `pr checks --wait` |
| `base-race` | The base branch moved while a long gate ran |
| `reviewer-unavailable`, `delegate-interrupted` | A reviewer or delegated agent could not finish |
| `restore-claude-md` | A reviewer asked to restore `CLAUDE.md` |

## Retro

`sweep retro` reads the newest five ledgers, or the branches you name, groups
provider-specific aliases for `agy`, `claude`, `codex`, and `opencode`
(`<provider>-quota` under `reviewer-quota`, `<provider>-unavailable` under
`reviewer-unavailable`), and reports:

- `recurring`: causes seen in at least two repositories or two sweeps, with
  every repository, sweep, and detail, and no resolution recorded since they
  last happened (`bun run health` also keeps unresolved recurring causes from
  sweeps older than the newest five so none drop off silently);
- `resolved`: recurring causes with such a resolution;
- `isolated`: causes seen once;
- `reviews`: verdict and reviewer counts;
- `unfinished`: entries still pending, in progress, blocked, or open.

Every recurring cause needs a resolution in the repository that owns it, under
the [command ownership](tooling.md#command-ownership) rules:

| Kind | Usual resolution |
| --- | --- |
| `retry` | Fix the cause in the checkout, such as a flaky test or resource limit, or document the limit in its guidance |
| `fallback` | Fix or add the command in agent-tool or matrix, or document the fallback where the procedure lives |
| `declined` | Record the decision in the guidance that reviewers read, so the finding stops recurring |
| `manual` | Automate the step, or document it as a decision the request must make |

Ship each resolution as its own PR, or list it as a follow-up in the sweep's
final report. Once it merges, or once the decision is recorded in guidance,
record it with
`bun run sweep resolve <kind> <cause> --resolution <text> [--pr <url>]`. Retro
then lists the cause under `resolved`, and `health` stops suggesting it, until
the cause happens again. Retro output is evidence, not authorization: it never permits a
change outside the request, and friction is never a reason to weaken a
repository's policy.

A lesson usually starts as a sentence in guidance. Once matrix or agent-tool
can check or perform it, replace the sentence with the command, so guidance
stays short enough for every agent to follow.

## Scheduling

Delegated checkouts share one machine with each other and with other
sessions, so a sweep's own load causes `machine-load` and `browser-timing`
retries. AGENTS.md caps a sweep at four delegates at a time. Within that, run
at most two checkouts whose validation drives browsers or native builds;
tearleads, balebase, dnbm, ct, devopsrockstars, and rn-sandbox were the heavy
ones in recent sweeps. Push gates no longer run tests
([push gates](tooling.md#push-gates)), so a delegate's own targeted tests are
the heavy part, not its pushes. Start the
longest one first, check `uptime` before starting another, and start a sweep
with the free disk space `bun run health` asks for. Changes that do not depend
on a new producer release still ship in parallel while waiting on a producer.

An Android emulator is heavy work on its own: each holds several cores and
gigabytes of memory beside its delegate's Gradle build. Run at most two at once
across a sweep, each on its own `-port` and addressed by that serial, and stop
one as soon as its runs finish instead of keeping it for later checks. Never
run `gradle --stop` or `./gradlew --stop` during a sweep: it stops every daemon
of that Gradle version, including other delegates' builds.

## Delegate briefs

`bun run sweep brief <branch> [repo...] [--remote] [--markdown]` builds a
structured brief for each target checkout directly from its files (`.mise.toml`
tool `PATH` directories, `rust-toolchain.toml`, `agent-tool.json`, commitlint
limits, install drift, internal producer/consumer dependencies from
`bun run deps`, ledger notes, and optional `--remote` `repo base-health`).

A delegate's brief names each checkout's commit limits: the subject length in
its `agent-tool.json` or commitlint config (50 in several checkouts, 72 in
others) and commitlint's 100-column body lines. Its `commit-msg` hook rejects
a longer message before anything is pushed, so the cost is a rewrite, not a
failed run. `pr checks --wait` waits up to `merge.checksTimeoutSeconds` from
`agent-tool.json`; where the checkout's slowest required job takes longer, the
brief gives a `--timeout` in seconds (at most 86400). When a checkout consumes
a producer release shipped earlier in the sweep, include the producer's API and
migration notes in the consumer's brief.

When the shell profile activates mise, as dotfiles' does, mise's hook runs on
every `cd` and puts global tools such as `~/.bun/bin` back ahead of a
checkout's pins, since it does not apply a checkout whose configuration it
refuses. Agent shells also drop `PATH` between commands. A brief therefore has
delegates set `PATH` in each command, after its `cd`, and check
`bun --version` before an install: an older Bun rewrites `bun.lock`.

## Base health

A sweep starts by asking GitHub how each target's default branch is doing:

```sh
node_modules/.bin/agent-tool --repo checkouts/<name> repo base-health
```

Record a red default branch on its ledger entry (`--note`), and have that
checkout's delegate repair it first, as the `ship-pr` skill describes: fix
logic that combined merges broke and add the test that would have caught the
combination, or harden a flaky test; never retry it until it passes. A
checkout with `no-ci` lacks CI on pushes to its default branch, which the
audit's `default-branch-ci` rule reports. `bun run health --remote` lists red
default branches across the workspace.

## Tracking issues

`sweep report <branch> --markdown` renders the ledger as a table with each
repository's status, PR, review, detail, and friction. Post it on the tracking
issue, when the request asked for one, as repositories ship.
