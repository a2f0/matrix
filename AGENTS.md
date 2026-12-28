# Repository guidance

This repository is a workspace for making one change across many repositories.
`matrix.json` lists the managed repositories, and `bun run sync` clones each
into `checkouts/<name>`. `checkouts/` is gitignored; never commit its contents
here.

Resolve GitHub identity with `gh repo view --json nameWithOwner` from the
directory you are working in, never from a folder name. Work on feature
branches, use conventional commits, and preserve unrelated edits. Do not
force-push or add attribution footers. Do not create GitHub issues without an
explicit request.

Antigravity CLI (`agy`), Claude Code, Codex, OpenCode, Hermes, and omp read
this file natively. Claude Code loads `.claude/skills`; `agy`, Codex, OpenCode,
and Hermes load `.agents/skills`; omp discovers both (and `.agents/skills.json`
exposes `skills/` to `agy`). Hermes requires `hermes skills trust`; otherwise
read `.agents/skills/<name>/SKILL.md`. See
[Antigravity CLI](docs/tooling.md#antigravity-cli-agy) and
[omp setup and LSP](docs/tooling.md#omp).
Subagents lack this conversation; omp task subagents also omit `AGENTS.md`.
Give them paths, explicit guidance-reading instructions, rules, and commands.

## Changing matrix itself

Use the Bun version pinned in `.mise.toml`. In agent shells, put its
`~/.local/share/mise/installs/bun/<version>/bin` first on `PATH` in each
command, after any `cd`; do not run `mise trust` to activate the checkout.

Validate with `bun run check`, which records each step of
`scripts/testing/verify.json`. CI also validates the branch name with
`bun run lint:branch-name <name>`. Tests verify that every link, command, and
audit rule the docs name exists, that matrix passes its own audit, and that this
file stays within its word and character budgets; make room for new guidance by
moving detail into `docs/` or replacing prose with a command, not by raising
budgets.
Ship with the installed `ship-pr` skill; title and required CI policy is in
`agent-tool.json`. After updating the agent-tool pin, run `bun run agents:sync`
and commit lockfile, skills, permission rules, and manifests together. Do not
edit managed skills. Reply in the original review thread with
`agent-tool pr threads reply <comment-id> --body-file <reply-file>` and
resolve only fully addressed findings.

## Secrets

Secrets live in `../matrix-secrets/<project>/{staging,prod,ci}`, linked from each
clone's gitignored `.secrets`; `docs/secrets.md` covers layout, backups, CI
deployment, Sentry MCP. Never read, print, log, or commit secret values; names
are fine. Change that folder only on request, and back it up first.

Git reaches GitHub only over SSH, never HTTPS, even when port 22 times out
([setup](docs/health.md#github-over-ssh)).

## Checking standards

`bun run audit [repo...]` checks every checkout against the standards below
that its files can show, and `--remote` adds the latest-release check for its
agent-tool pin; [docs/audit.md](docs/audit.md) maps each rule to its standard.
When a change here adds such a standard, add its rule in the same change, or
say in the PR why files cannot show it. When agent-tool replaces a documented
command, add the old spelling to the audit's superseded patterns.
`bun run health [--remote]` combines status, the audit, discovery, and sweep
retro into suggested next steps ([docs/health.md](docs/health.md)); start there
when a session has no specific task. Acting on a suggestion still needs a
request that authorizes it. agent-tool installs shared skills in every
repository, such as `performance-pass` for page loads, `optimize-ci` for CI
time, and `deslopify-refactor` for simplification (`bun run deslop`). Here,
[merged-commits](skills/merged-commits/SKILL.md) counts original PR commits.
Before reporting work done, `bun run teardown` must pass.

## Onboarding a repository

1. Add it with `bun run discover --apply` (or edit `repos`) and ship that
   manifest change here, then run `bun run sync <name>` and `bun run status`.
2. Adopt agent-tool in that checkout (following its guidance): pin
   `@a2f0/agent-tool` exactly, run `agent-tool skills install --apply` and
   `agent-tool permissions install --apply`, replace `pre-push` with the
   [push gate](docs/tooling.md#push-gates), and run `agent-tool skills check`
   and `agent-tool permissions check` in a merge-gating CI job
   ([adoption](docs/tooling.md#adoption-and-validation)). Do not add branch
   protection while onboarding. Classify executables per
   [harness permissions](docs/tooling.md#harness-permissions), add `agent:run`
   and `agent:logs`, and add the [output capture](#output-capture),
   [disk space](#disk-space), and [state machines](#state-machines) sections to
   `AGENTS.md`.
3. Write `agent-tool.json` from real workflow/job names and title rules; read
   classic protection and active branch rulesets per
   [adoption](docs/tooling.md#adoption-and-validation) and leave
   `merge.requireStrictBaseFreshness` false.
4. Keep guidance in `AGENTS.md` alone: no `CLAUDE.md`, `GEMINI.md`, or
   `.gemini/` beyond Gemini Code Assist's root `config.yaml` and
   `styleguide.md`. Claude Code reads `AGENTS.md` when no `CLAUDE.md` exists
   (`instructionFiles` defaults to `claude-md-or-agents-md`); cite that default
   and decline `CLAUDE.md` shim requests. Exclude managed skill directories from
   checkout linters that reject them.
5. Ensure root `.gitignore` lists `.DS_Store` (plain pattern, matching at every
   depth) so Finder metadata never blocks `sync`.
6. Bring READMEs to the [README rules](#readme-files).
7. Run `bun run audit <name>` once merged; report any remaining failure as
   unfinished onboarding.

## README files

READMEs are for people: plain H1 project name (never a link), first paragraph
stating `This repo is available on the web at <https://host>.` when serving a
public site, a `Quick start` section, sub-project material in its own linked
README, and zero coding-agent instructions ([details](docs/tooling.md#readme-files)).

## Shared tooling and repository layout

Follow [docs/tooling.md](docs/tooling.md): reusable Git, GitHub, hook, release,
and validation mechanics belong in agent-tool; repository-specific commands and
policy stay in the checkout. When moving a script, update every caller (CI,
hooks, package scripts, tests, native builds, and owned skills) and preserve
documented package-script entrypoints.

## Output capture

Run finite, noisy commands through
`bun run agent:run --label <name> -- <command> [args...]` (for example
`bun run agent:run --label tests -- bun test`), and read private logs with
`bun run agent:logs <log-path>` to check required warnings, timings, and
artifacts before accepting a run. Run `bun run check`, review verdicts,
structured matrix output (`sync`, `status`, `audit`, `health`), interactive
tools, and persistent servers directly (`bun run agent-tool runs list` lists
earlier `check` runs). Every managed repository exposes `agent:run` and
`agent:logs` and adapts [docs/tooling.md](docs/tooling.md#output-capture).

## Push gates

A `pre-push` hook is agent-tool's [push gate](docs/tooling.md#push-gates): the
shared trust guards plus quick static checks declared in `agent-tool.json`,
never tests, builds, or installs. CI is the authority; when it fails, push a
reviewed fix. Nothing requires an up-to-date branch to merge, so `ship-pr`
starts by repairing a red default branch.

## Brand images

Repositories that render icons, splash screens, favicons, or store graphics keep
their SVG sources in `assets/brand/` and declare every output in the `images`
section of `agent-tool.json`; `agent-tool images build <target>` renders them
(see agent-tool's `docs/images.md`). Do not add per-repository image scripts or
ImageMagick dependencies.

Never commit binary images. Every website serves the icon set that
[brand images](docs/tooling.md#brand-images) lists, rendered during dev and
build.

## Screenshots

Screenshots and marketing videos are captured once into `../matrix-artifacts`
and shared by every clone; capture and check them with the `take-screenshots`
and `take-videos` skills ([docs/artifacts.md](docs/artifacts.md)), never per
deploy.

## Store releases

Repositories that ship iOS or Android store builds follow
[docs/fastlane.md](docs/fastlane.md): fastlane in the native app directory, the
same lane and package-script names, `NATIVE_RELEASE_TIER` for a staging app,
and store secrets in `.secrets/<tier>/` under the names it lists. Bring a newly
onboarded app to it, and change it there before diverging in one repository.
Store apps also carry agent-tool's app-store-readiness skill and the readiness
lanes balebase owns ([docs/fastlane.md](docs/fastlane.md#readiness)); audit a store
candidate with them and record its findings in the PR. Maestro's driver uses
port 7001 for every device, so one Maestro run drives this machine at a time,
whatever its session: check for a running `maestro` before starting one, and
boot your own simulator or emulator and name it explicitly.

## Disk space

Never stop, wait, or ask because the disk is low or full. Before each heavy
build or test suite, and whenever a command fails with `No space left on
device`, run `bun run agent-tool space --ensure 20 --apply` and continue. It
removes only regenerable caches and build output, so it needs no approval,
whatever a saved memory about deleting says; give subagents the same rule. When
it is not enough, follow the `space-cleanup` skill. Every `AGENTS.md` carries
[this section](docs/tooling.md#disk-space).

## Search indexing

Repositories that serve websites follow agent-tool's `seo-optimization` skill:
non-production hosts are noindexed, production pages carry full metadata. Bring
a newly onboarded site to it, and change the skill in agent-tool before
diverging in one repository.

## State machines

Code that moves through phases names them: one closed state type, typed events,
and one pure transition function. agent-tool's managed `explicit-state-machines`
skill holds the rules, `agent-tool review` flags new implicit machines, and every
`AGENTS.md` carries the [shared section](docs/tooling.md#state-machines).

## Sweeps across checkouts

A sweep applies one requested change to many checkouts. Coordinate it from a
session started in this directory; checkouts outside a session's working
directories can make delegated agents stop for permission prompts.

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
2. Each checkout is its own repository; this file stops at its boundary. Read
   its `AGENTS.md`, README, and linked docs before editing, and run Git, `gh`,
   package, and test commands inside it.
3. Inspect before editing and inventory every form of the target (including
   shell variables and repository-owned skills). Start from `bun run audit`
   failures when applicable. When the change does not apply or is already true,
   record `unchanged` and leave the checkout untouched.
   Dependency sweeps follow `update-dependencies` (without agent-tool, run its
   Terraform plan check through the
   [plan helper](docs/dependency-upgrades.md#plan-helper-for-checkouts-without-agent-tool))
   and keep constraints vs. run evidence per
   [dependency maintenance](docs/dependency-upgrades.md#where-information-belongs).
4. Use one `<type>/<topic>` Conventional Commits branch across the sweep,
   created with `agent-tool branch create <branch> --base <default-branch> --remote origin`
   and pushed with `agent-tool branch push <reviewed-head> --remote origin`
   using the checkout's pinned CLI. Run its documented setup before committing
   so its hooks run. Put pinned tools from `~/.local/share/mise/installs` first
   on `PATH` after any `cd` ([why](docs/sweeps.md#delegate-briefs)); never run
   `mise trust`. Commit only the sweep's change.
5. Ship each checkout independently with `ship-pr` using its pinned agent-tool
   (or `node_modules/.bin/agent-tool --repo checkouts/<name>` from this
   workspace when absent).
   Order producer → consumer releases: merge the producer, confirm its publish
   run and registry tarball, then start consumers against the exact version (if
   the producer's publish fails after merge, pin the first release that
   publishes once its tarball confirms the change). Wait for CI with
   `agent-tool pr checks --wait --head <reviewed-head>`.
6. Dependency updates ship through merge and normal merge-triggered publish or
   deploy unless a narrower scope is requested; other sweeps stop at open PRs
   unless merging is authorized. Poll npm for propagation after publish; never
   weaken repo policy or pin unpublished builds (report waiting consumers as
   blocked).
7. Delegate one checkout per subagent when supported; do not edit delegated
   checkouts yourself. Cap at four delegates and two heavy suites at once
   ([scheduling](docs/sweeps.md#scheduling)). Abandon superseded branches
   ([orphaned branches](docs/health.md#orphaned-branches)) and record the
   checkout `unchanged`, naming the superseding PR. Record status, commits, PR,
   review, and friction as it happens (`--retry`, `--fallback`, `--declined`,
   `--manual` with kebab-case causes; [docs/sweeps.md](docs/sweeps.md)) via
   `bun run sweep record <branch> <repo>` (or
   `bun run --cwd <workspace> sweep record`), finishing with
   `bun run sweep report <branch>`.
8. After PRs merge, use the `reset` skill (`agent-tool repo cleanup <pr> <shipped-head> --apply`,
   honoring stronger cleanup where present), prune ephemeral worktrees/clones
   while keeping standing checkouts
   ([ephemeral checkouts](docs/tooling.md#ephemeral-checkouts)), reinstall
   dependencies/hooks, and run `bun run sync`. If authorized,
   `bun run branches <repo...> --apply` prunes orphaned branches.
9. Run `bun run sweep retro` before reporting; resolve recurring causes in the
   owning repository (shipped PR or listed follow-up) and record with
   `bun run sweep resolve` ([docs/sweeps.md](docs/sweeps.md#retro)). Never
   weaken policy for friction; replace prose with commands when possible.

When the request asks for an issue to track a sweep, open it in this workspace's
repository. Each PR body references it as `Part of <owner>/<repo>#<number>`
without a closing keyword, so one repository's merge does not close the sweep.
Post each repository's ledger entry on the issue as it ships;
`bun run sweep report <branch> --markdown` renders the table.

`.ignore` lets ripgrep-based tools see checkouts from the root; scope searches
to `checkouts/<name>` when working on one repository.
