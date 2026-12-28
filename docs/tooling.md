# Shared tooling and repository layout

Matrix coordinates repositories. Agent-tool owns reusable development workflow
mechanics. Each repository owns its application commands, validation scope, and
release policy. A shared command must preserve the repository's existing
requirements before replacing a local implementation.

## Command ownership

Use the exact-pinned `@a2f0/agent-tool` package for shared branch, commit, hook,
review, pull-request, release-verification, and validation-report behavior. Read
the installed version's help and reference documentation before adopting a
command. Keep policy in `agent-tool.json`; do not duplicate a shared algorithm in
a shell wrapper or edit an installed skill.

Package scripts are the stable entrypoints for people, CI, and hooks. Existing
names such as `lint:branch-name`, `hooks:install`, `check`, and `deploy:preview`
can delegate to a shared command without changing every user's workflow. A
repository wrapper is useful when it supplies application-specific arguments or
combines application steps; a wrapper that only renames a shared command belongs
in `package.json` instead.

Keep application builds, tests, affected-package selection, infrastructure
previews, and deployment commands in their repositories. Shared validation
reporting records what those commands did; it does not choose a smaller suite or
treat a cached success as evidence for a changed checkout. Keep matrix's manifest,
checkout synchronization, the [checkout audit](audit.md), the
[health report](health.md), sweep scheduling,
[sweep ledgers and retrospectives](sweeps.md), and cross-repository release
order here.

## Script locations

Group repository-owned scripts by purpose. Use only directories that the project
needs and preserve its established filename style. Keep tests where the
repository's runner and typechecker discover them; prefer colocating script tests
when those tools support it.

| Location | Contents |
| --- | --- |
| `scripts/checks/` | Repository-specific lint and policy checks |
| `scripts/git/hooks/` | Tracked hook bodies; installation is shared tooling |
| `scripts/testing/` | Test runners, browser preparation, screenshots, and test harnesses |
| `scripts/build/` | Build and packaging entrypoints |
| `scripts/release/` | Package/store release preparation and upload entrypoints |
| `scripts/deploy/` | Deployments, infrastructure command wrappers, and live verification |
| `scripts/dev/` | Local development launchers and setup helpers |
| `scripts/admin/` | Explicit operational tasks such as account administration |
| `scripts/secrets/` | Secret-management entrypoints, never secret material |
| `scripts/lib/` | Helpers genuinely shared by multiple script groups |

Domain-specific directories such as `scripts/protocol/`, `scripts/architecture/`,
or `scripts/auth/` remain useful when they describe a cohesive subsystem. Native
projects keep the [fastlane layout](fastlane.md), and Terraform modules and stacks
remain in their existing infrastructure tree. Do not relocate application source
under `scripts/` or invent empty directories to match this table.

A repository-owned script must find its own files when invoked by relative path
from either the checkout or matrix. Anchor those paths to the script's location.
In Bash, for example, a script two directories below the root can use
`root="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"`.
The example handles paths through symlinked working directories. If a project
ships a symlink to the script itself, resolve its target and test that entrypoint
as well. In Bun use `import.meta.dir`. Give child processes that need repository context
an explicit working directory. Keep user-supplied relative paths and tools that
intentionally act on the caller's repository consistent with their documented
meaning. Test both invocations, using a stub for commands with external effects.
Matrix checks shell forwarding wrappers with `bun run audit --rule script-relative-paths`.

Store build wrappers belong in `scripts/release/` alongside their upload
entrypoints; `scripts/build/` holds ordinary application and package builds.

A move includes relative root resolution, imports, generated paths, config
includes, CI, hooks, tests, package commands, native build files, and owned skills.
Search both literal paths and constructions using shell variables or path joins.
Remove obsolete helpers after all callers migrate. Avoid leaving a second copy
or a permanent compatibility wrapper for a private script path.
After moving hook sources, rerun the hook installer in each existing checkout so
Git does not retain an obsolete hooks path.

## Documentation structure

| Document | Responsibility |
| --- | --- |
| Root `README.md` | Purpose, prerequisites, setup, normal commands, and links to detailed guides |
| `AGENTS.md` | Repository-specific agent requirements: validation, review, versions, CI, and release policy |
| Existing development guide | Detailed contributor workflow, architecture constraints, and troubleshooting |
| `scripts/README.md`, where useful | Script groups and supported entrypoints; no duplicate workflow manual |
| Existing dependency maintenance guide | Reusable upgrade procedure and active constraints |
| Existing operations/deployment guide | Environments, preview/apply procedure, deployment verification, recovery |
| Agent-tool documentation and managed skills | Shared command semantics and shipping procedure |
| Pull request | Change-specific validation, review, migration, and release evidence |

Update the existing focused document instead of adding a competing source of
truth. Link to shared instructions and describe the repository's differences.
Keep operational requirements in `AGENTS.md` and linked guides rather than
maintaining parallel `CLAUDE.md` or `GEMINI.md` instructions. Remove obsolete
commands and resolved constraints; do not accumulate per-sweep journals in the
checkout.

### README files

A root README introduces the project to someone landing on its GitHub page:

1. The H1 is the plain project name. It is never a link, and no standalone
   link line follows it.
2. The first paragraph says what the project is. When the repository serves a
   public website, it contains the sentence
   `This repo is available on the web at <https://a2f0.net>.`, with the primary
   production host as an angle-bracket autolink (markdownlint rejects bare
   URLs). Other public hosts, such as a demo, app, or dashboard, can follow it.
3. A `Quick start` section takes a fresh clone to a running project in one code
   block, typically `mise install`, the dependency install, hook installation,
   and the development entrypoint with its local URL. Every command must exist.
   A user's GitHub profile repository, named after its owner
   (`<owner>/<owner>`), is the exception: GitHub shows its README as the
   user's profile, so the Quick start and other development material go in
   `docs/development.md`, and it may have no README at all, leaving the
   profile at GitHub's default. Without a README, the first paragraph of
   `docs/development.md` carries rule 2's website sentence. The rule treats
   every `<owner>/<owner>` repository this way, which fits a user owner such
   as this workspace's; an organization's profile lives in its `.github`
   repository instead.
4. A layout or sub-project table, common commands, and links to the detailed
   guides follow as the repository needs them.

Material specific to one sub-project, such as a workspace package, a native
platform directory, or a Worker, goes in a README in that folder, linked from
the root. Package READMEs follow the same heading and first-paragraph rules.

READMEs carry no instructions for coding agents. Managed and repository-owned
skills, [output capture](#output-capture), harness notes, and review and
shipping policy belong in `AGENTS.md`. A README need not link to `AGENTS.md`. A project
whose product is agent tooling, like agent-tool, still describes that product in
its README.

## Adoption and validation

Follow the [onboarding rules](../AGENTS.md#onboarding-a-repository) and
[sweep rules](../AGENTS.md#sweeps-across-checkouts) for publication order, package
pins, managed skills, validation, shipping scope, and checkout cleanup.

Managed skill and permission checks run in a CI job that already gates merges,
so drift blocks a merge without changing repository settings. Use a check that
branch protection or a ruleset requires, or a dependency of a required
aggregate job that runs with `if: always()` and fails unless every dependency
succeeded; a plain `needs` is not enough, because GitHub accepts a skipped
required check. Several default branches have no protection or rulesets, and
there `agent-tool pr merge` is the only gate, so put the check in a job that
`merge.requiredChecks` names.

When writing `agent-tool.json`, read merge rules from both classic branch
protection (`gh api repos/{owner}/{repo}/branches/{branch}/protection`) and the
branch's active ruleset rules
(`gh api repos/{owner}/{repo}/rules/branches/{branch}`); the ruleset list
endpoint also returns inactive rulesets and those targeting other branches.
Leave `merge.requireStrictBaseFreshness` false ([Base freshness](#base-freshness)).
Before committing newly installed managed skills, run the checkout's own hooks
and linters over them; exclude managed skill directories from any linter that
rejects them, rather than editing installed copies.

Preserve branch exemptions and length limits, signature verification modes,
attribution restrictions, hook ownership, required CI jobs, conditional skip
rules, and release tags. A common implementation does not require identical
policy. Hook installation must preserve hooks it does not own and report drift
before a push. CI must validate explicit PR branch names without changing the
checkout merely to inspect a name.

Retain behavioral fixtures for repository-specific guarantees, and move generic
guard coverage upstream with the shared implementation. Tests for a script move
must exercise its relocated default paths as well as explicit path overrides.

## Push gates

A push gate is what a repository's `pre-push` hook runs. It catches the
mistakes that are cheap to catch locally and leaves everything slow to CI,
which is the authority on whether a change works. Many sessions share one
machine, and a gate that runs test suites on every push holds all of them up.

agent-tool owns the gate. `agent-tool push-gate hook` prints the canonical
hook body; commit it unchanged as `scripts/git/hooks/pre-push` and declare it
in `hooks.files` so `hooks install --apply` copies it. The hook runs
`agent-tool push-gate run`, which applies the shared trust guards (installed
hooks, managed skills and permissions, branch names, commit signatures and
attribution, binary files) to exactly the commits being pushed, then runs the
steps the `pushGate` section of `agent-tool.json` declares and records their
timings in `agent-tool runs list`. The
[agent-tool workflow reference](https://github.com/a2f0/agent-tool/blob/main/docs/workflows.md#push-gates)
defines the schema, the push data steps receive, and the time budget.

A declared step belongs in the gate when it finishes in seconds without
building anything: lint, format, typecheck, unused-code and architecture
checks, Markdown and shell lint, and generated-file freshness. Tests of any
kind, builds, coverage, dependency installs, browsers, simulators and
emulators, model checking, and infrastructure plans run in CI only.
`agent-tool push-gate check` rejects a step that resolves to a test runner, a
dependency install, or a build (a bundler, framework, native, or Docker build)
unless it carries an `allowSlow` reason; the matrix audit rejects one even
with a reason, so managed repositories do not use `allowSlow`. Typecheckers,
`cargo check` and `clippy`, linters, and formatters are static checks. Before
taking a check out of a hook, confirm that a required CI job runs it.

After a push, wait for CI with `agent-tool pr checks --wait`. When a job
fails, read it with `agent-tool pr logs` and push a reviewed fix commit to the
same branch.

### Base freshness

No default branch requires a branch to be up to date before merging: classic
protection's strict status checks are off, no active ruleset sets a strict
required-status-check policy, and `agent-tool.json` leaves
`merge.requireStrictBaseFreshness` false, so `pr checks --wait` reports a
moved base instead of stopping for it. A real conflict still sends the branch
back to integrate, and so does a `versions check` that fails against the live
base.

Two PRs that pass CI separately can break the default branch together; that
is accepted. Every repository runs the workflows behind its required checks on
each push to its default branch so a break shows up, and its deploy and publish
jobs on that branch depend on its tests so a break fails before it ships: a
publish workflow of its own runs them in a job its publish job `needs`, or
waits for CI on the same commit. The `ship-pr` skill starts with
`agent-tool repo base-health`: a red default branch is repaired, and the test
that would have caught the combination added or hardened, before or alongside
the requested change. A sweep runs it for each target as it starts
([sweeps](sweeps.md#base-health)).

To turn the requirement off, change classic protection with
`gh api -X PATCH repos/<owner>/<repo>/branches/<branch>/protection/required_status_checks -F strict=false`.
For a ruleset, save `gh api repos/<owner>/<repo>/rulesets/<id>`, set
`strict_required_status_checks_policy` to false in its `required_status_checks`
rule, and `PUT` the whole ruleset back, since a `PUT` replaces the rule list.
Change GitHub only after the repository's `agent-tool.json` stops requiring
strictness, or `pr merge` refuses there.

The audit checks this with `push-gate`, `base-freshness`, `default-branch-ci`,
`deploys-need-checks`, and, with `--remote`, `base-freshness-settings`. A
workflow shows job names and commands, not what a script runs, so
`deploys-need-checks` catches a deploy that waits for nothing; confirm that the
job it waits for runs the tests.

## Brand images

The rules in [AGENTS.md](../AGENTS.md#brand-images) apply, and every website
serves `favicon.svg`, `favicon.ico` (16, 32, and 48 pixels), and an opaque
180-pixel `apple-touch-icon.png` rendered from `assets/brand/logo.svg`, linked
from each page head; balebase and tearleads are the references. Render them
during dev and build, including the build a deploy runs, into a gitignored
directory or the build output, and add `agent-tool.json` and `assets/brand/**`
to cached build inputs such as Turbo's. Replace a committed raster with its SVG
source and a rendered output. Export editor SVGs as plain SVG that meets
agent-tool's source rules, and have pages that display the logo use the
`assets/brand` copy instead of a duplicate. Pages that a published package lets
another site copy under a subpath either link relative icons that the package
ships rendered (dnbm) or link root-absolute icons so the host's apply
(skyline); every host serves its own icons at the root. Merging does not put a
favicon live where a repository deploys only on request; report those deploys
rather than running them.

## Import cycles and layering

Every repository with TypeScript sources or a Python package enforces an
acyclic module graph in a check that already gates merges, counting type-only
imports, and writes its intended layering down beside its other layout
guidance. Use whichever mechanism the repository already runs: Biome's
`suspicious.noImportCycles` with `ignoreTypes: false` (the default skips
type-only imports, and most cycles found in the matrix were type-only),
dependency-cruiser's `no-circular` rule at severity `error` with
`tsPreCompilationDeps` or the `swc` parser, or, without either, agent-tool's
`graph check` with a `graph` section in `agent-tool.json` (matrix runs it for
layers beside Biome's rule),
not a new hand-written module-graph test. A Python package needs its own
`test_module_graph.py`, since none of these read Python. Express layers with
the same tool: `style/noRestrictedImports` overrides scoped to
`**/<pkg>/src/**`, dependency-cruiser rules, or the `graph` layer table. Prove a new guard fails on
a planted violation before relying on it. The audit's `import-cycle-guard` rule
checks that one of these exists.

## Shared command entrypoints

| Workflow | Shared command |
| --- | --- |
| Branch name and Git-ref validity | `agent-tool branch check [name...]` |
| Synced-base feature branch creation | `agent-tool branch create <name> --base <base> --remote origin` |
| Push exactly the reviewed commit through hooks | `agent-tool branch push <head> --remote origin` |
| Commit subjects, attribution, and signature policy | `agent-tool commits check` |
| Copied-hook installation and ownership drift | `agent-tool hooks install`, `agent-tool hooks check` |
| Pre-push trust guards and quick declared checks | `agent-tool push-gate run`, `agent-tool push-gate check` |
| Default-branch CI health and the merges that broke it | `agent-tool repo base-health` |
| Current repository, PR, base, and head | `agent-tool repo context --fetch`, `agent-tool pr context` |
| Every CI entry and exact-head merge readiness | `agent-tool pr checks --wait`, `agent-tool pr preflight` |
| Review-thread replies and resolution | `agent-tool pr threads` |
| Version publication decisions and verified artifacts | `agent-tool release plan`, `agent-tool release verify` |
| Compact receipts and private logs for noisy commands | `agent-tool run`, `agent-tool logs` |
| Sequential validation receipts and durable history | `agent-tool run-group`, `agent-tool runs list` |
| Conditional CI aggregate results | `agent-tool ci gate` |
| Binary-policy checks | `agent-tool checks binaries` |
| Pinned executables and branch-protection diagnostics | `agent-tool toolchain check`, `agent-tool policy check` |
| Confirmed-merge checkout cleanup | `agent-tool repo cleanup` |

See the installed CLI help and upstream
[workflow reference](https://github.com/a2f0/agent-tool/blob/2450eb206deb0e26bb167154f5195732f11ebe7f/docs/workflows.md)
for arguments and limitations. Naming policy is explicit in `agent-tool.json`:
use each repository's accepted Conventional Commit types and long-lived branch
exemptions, and `maxLength: null` when no existing length cap applies. CI passes
its actual PR or destination branch name; detached HEAD is never evidence of a
valid name. Tag-only jobs skip branch naming checks.

The root `bun run check` group preserves the same typecheck, test, and skill-drift
checks as CI. Rich parallel test runners, application-specific deployment guards,
full commitlint rules, and stronger binary or atomic-cleanup policies remain
repository-owned when the shared command cannot represent their guarantees.

## Output capture

Output capture keeps the output of noisy commands out of an agent's context
without losing the evidence. Agent-tool's `run` command writes a command's
stdout and stderr to a private log, preserves its exit status, and prints a
one-line JSON receipt, adding a bounded excerpt of the log's tail when the
command fails. Its `logs` command reads a bounded, terminal-safe tail of a log.
The
[agent-tool reference](https://github.com/a2f0/agent-tool/blob/4f04d2f5d0b308fb5755edc984e06c3983cd3933/docs/reference.md#compact-command-output)
defines both, including excerpt limits, log permissions, and signal handling.

Every managed repository exposes them as two package scripts:

```json
"agent:run": "agent-tool run",
"agent:logs": "agent-tool logs"
```

A repository may keep an equivalent invocation it already uses, such as
`bunx --bun --no-install agent-tool run`; the script names are the contract.

Capture finite commands whose output is long and seldom useful on success:
dependency installs, builds, test suites, linters and formatters, setup
scripts, and Git commands that run hooks, such as `agent-tool branch push`.
Run these directly instead:

- Commands whose output is the decision: independent reviews,
  `versions prepare`, audits, infrastructure plans and previews, and matrix
  `sync`, `status`, `audit`, and `health`. A receipt would hide the result.
- `agent-tool run-group` checks, which capture each step themselves and print
  a compact report of per-step receipts.
- Interactive tools, programs that need a terminal, and persistent servers or
  watchers.

A zero exit status is not the whole result. Before accepting a check, inspect
the warnings, coverage, timings, and artifacts it must produce with
`agent:logs` or a targeted search of the log, rather than rereading a whole
success log. Never narrow a suite, lower coverage, or silence warnings to save
output.

Run captures from the repository root. In a workspace package directory,
`bun run` looks only at that package's scripts, so `agent:run` is not found,
and `bun run --cwd <root> agent:run` runs the command from the root instead.
Point the command at the package, as in
`bun run agent:run --label api -- bun run --cwd packages/api test`;
`agent:logs` takes the receipt's absolute log path, so it works from the root
too. Workspaces add this as a local rule after the standard text.

`bun run sync` updates sources but never installs dependencies, so a
checkout's `node_modules`—or matrix's own after pulling a pin or lockfile
change—can lag its pins or `bun.lock`. `bun run status` lists the workspace
(`workspace`) and those checkouts in `staleInstalls`; run the documented
install before using their scripts.

### Agent guidance

Each repository's `AGENTS.md` has an `Output capture` section adapted from the
text below, with the repository's own commands as examples and local rules,
such as verification reports or hook receipts, after it. Change the shared text
here before diverging in one repository. An `AGENTS.md`
without sections carries the same text as a paragraph. READMEs do not mention
output capture.

Every `AGENTS.md`, at the root or nested, stays within 20,000 characters.
Hermes loads it into the system prompt and, past that floor, keeps only its
head and tail; Claude Code warns from 40,000. Move reference material into
`docs/` and link it, rather than letting the guidance grow.

```markdown
## Output capture

Run Bun tests through `bun run agent-tool bun test --log [-- args...]`, and
other finite, noisy commands, such as installs, builds, linters, package
scripts, and Git commands that run hooks, through
`bun run agent:run --label <name> -- <command> [args...]`. Each keeps complete
output in a private log, preserves the exit status, and prints a compact
receipt, with a bounded excerpt of the log on failure. Read more with
`bun run agent:logs <log-path>`, raising `--tail-lines` or `--max-bytes` as
needed, or with a targeted search of the log. A zero exit does not rule out
warnings: inspect required warnings, timings, and artifacts before accepting a
check. Run reviews, version preparation, audits, infrastructure previews, and
run-group checks directly so their results stay visible, and run interactive
tools and servers directly too. Never narrow a suite or silence warnings to
reduce output.
```

Repositories that do not use Bun's test runner keep `agent:run` for their tests;
`agent-tool bun test` is what harness permission rules allow without a prompt
([harness permissions](#harness-permissions)).

## omp

Start the coordinator with `omp` from the matrix root after the README's
Quick start. No separate instruction file or copied skill tree is needed:
omp loads the root `AGENTS.md` and discovers the managed `.claude/skills` and
`.agents/skills` layouts, deduplicating identical skills. Matrix's
`.omp/config.yml` adds `skills/` through `skills.customDirectories`, so its
repository-owned skills come from this checkout rather than machine-global
links to another clone. This project setting replaces any global custom-directory
list; it does not disable normal user or managed skill discovery.
Custom-directory skills win same-name collisions; differing global copies remain
available under namespaced names.
Check the resolved paths with `omp skill list --json`. Restart the session
after changing skill discovery.

Keep the coordinator at the matrix root. A task brief must name the checkout,
require reading its `AGENTS.md` and linked setup/release guidance, and carry
the relevant sweep rules and commands: omp task subagents do not receive
`AGENTS.md` automatically. They inherit the coordinator's discovered skills,
so read the checkout's own installed shipping skill by path when its
agent-tool pin differs. Delegate at most four checkouts and run at most two
heavy suites, as [sweep scheduling](sweeps.md#scheduling) requires.

For a standalone checkout session, use `omp --cwd checkouts/<name>`.
That checkout's guidance and skills apply; matrix's `.omp/config.yml` does
not follow it into a different working directory. Install the checkout's
documented dependencies and hooks before running its scripts. `sync` clones,
fetches, and fast-forwards clean default branches; it does not install dependencies.
For checkouts with a `bun.lock` or an agent-tool pin, `status.staleInstalls`
also includes fresh clones without installed dependencies.

### Language servers

Install dependencies before starting omp so project-local binaries are visible.
omp detects servers from root markers and available binaries; no matrix-wide
LSP override is needed. Matrix pins TypeScript 7, so omp selects
`typescript-native` (`tsc --lsp --stdio`) from `node_modules/.bin`, not the
globally installed `typescript-language-server`, which needs TypeScript 6 or
earlier. Keep each checkout's pinned compiler; do not downgrade it to fit a
language server.

After installing dependencies in an already-running session, invoke the LSP
tool with `{"action":"reload","file":"*"}`, then request a hover, definition,
or references on a real source symbol. `status` alone only proves that a
binary is configured, not that it works. Use LSP for symbol-aware navigation
and refactors; it does not replace the repository's validation.

### Review, approvals, and optional services

omp can coordinate `ship-pr`; the pinned agent-tool's independent reviewer
adapters are Antigravity CLI (`agy`), Claude Code, Codex, and OpenCode. Choose a different
model/provider from the author where possible. No omp reviewer adapter is
required to author or ship from omp. [Reviewers](#reviewers) says how to
turn one off.

The generated Claude/Codex command permission files are not omp approval
policy. Keep the user's omp approval settings; the workspace does not enable
yolo or grant blanket tool access. For optional Sentry access, register the
existing launcher in omp's user MCP config as [secrets](secrets.md#sentry-mcp)
describes, never a token in project config.

These discovery and LSP details follow omp 18.17.0's
[skills](https://github.com/can1357/oh-my-pi/blob/75e7801e247d4e3263439d4cc08ccad60dc64bdd/docs/skills.md),
[context](https://github.com/can1357/oh-my-pi/blob/75e7801e247d4e3263439d4cc08ccad60dc64bdd/docs/context-files.md), and
[LSP](https://github.com/can1357/oh-my-pi/blob/75e7801e247d4e3263439d4cc08ccad60dc64bdd/docs/lsp-config.md) contracts.
They are runtime checks, not a requirement to add `.omp` files to every checkout.

## Antigravity CLI (agy)

Install Antigravity CLI (`agy`) with the official shell script from
[antigravity.google](https://antigravity.google/)
(`curl -fsSL https://antigravity.google/cli/install.sh | bash`, which installs
to `~/.local/bin/agy`) and update it with `agy update`.

Start the coordinator with `agy` from the matrix root after the README's Quick
start. No user configuration is needed to read repository guidance or skills:
`agy` loads `AGENTS.md` natively (up to 24 KB per file, above matrix's
20,000-character limit) and discovers the managed `.agents/skills` directory.
Matrix's `.agents/skills.json` adds `skills/` so repository-owned skills such
as `merged-commits` load from this checkout rather than personal copies.

Managed repositories carry no `GEMINI.md` and no `.gemini/` files beyond the
Gemini Code Assist review bot's root `.gemini/config.yaml` and
`.gemini/styleguide.md`, which configure GitHub reviews rather than a CLI; the
audit's `no-gemini-config` rule checks this. Unlike the legacy Gemini CLI,
`agy` does not read `.gemini/policies/*.toml` or load `.env` files into shell
commands; it runs with its own native terminal sandbox and user-global
`/permissions` rules in `~/.gemini/antigravity-cli/settings.json` rather than
committed repository permission files. Global memories in `~/.gemini/GEMINI.md`
still load in every repository, so keep project facts out of it.

`agy` is also a first-class independent review adapter
(`agent-tool review agy [effort]`) and part of the `cross-agent-review`
fallback chain; set `review.agyModel` in `agent-tool.json` (or `--config`) to
pick a model from another provider when authoring in `agy`. For optional Sentry
access, register the shared launcher once in user scope as
[secrets](secrets.md#sentry-mcp) describes.

## State machines

Implicit state machines are code that moves through modes without naming
them: booleans valid only in some combinations, a status written from several
places, nullable fields whose presence means a phase, or async work whose
stale callback can still change state. Every managed repository makes such
code explicit: one closed state type that carries each state's data, typed
events, and one pure transition function, with async work tagged so only the
current request can finish.

Three pieces carry the standard, and all of them work in Antigravity CLI
(`agy`), Claude Code, Codex, OpenCode, Hermes, and omp:

- The `explicit-state-machines` skill, which agent-tool ships as a managed
  skill from 0.1.51 (`agent-tool skills install --apply` puts it in
  `.agents/skills` and `.claude/skills`). It holds what to convert, what to
  leave alone, recipes per language, and cross-repository lessons. Change it
  in agent-tool, never in an installed copy.
- `agent-tool state-machines [path...]`, a read-only scanner that ranks a
  repository's files by those signals. Its results are leads to read, not
  findings, so no CI job gates on it. `bun run state-machines [repo...]` runs it
  over the workspace and every checkout.
- `agent-tool review`, whose shared instructions flag implicit machines a
  diff adds or extends (Major when an impossible combination or a stale result
  is reachable) and apply the skill's criteria when the diff leaves the skill
  unchanged. Keep it in the shared prompt: a repository `REVIEW.md` would
  replace its `AGENTS.md` as review policy.

Each repository's `AGENTS.md` has a `State machines` section adapted from the
text below, with the repository's own conventions after it: the tag name,
where transition functions live, and the stateful areas where machines cluster.
An `AGENTS.md` without sections carries it as a paragraph. The audit's
`state-machines` rule checks the section and the installed skill.

```markdown
## State machines

Make implicit state machines explicit when you write or change code: one closed
state type (a discriminated union, enum, or sealed type) carrying each state's
data, typed events, and one pure transition function, with effects run on
entering a state and async work tagged so only the current request can finish.
Follow the `explicit-state-machines` skill for what to convert, what to leave
alone, and how to prove behavior did not change; `agent-tool state-machines`
lists leads. Reviews flag new implicit machines.
```

## Disk space

Parallel agents and Rust builds can fill the disk in an evening, and at zero
bytes free a harness may be unable to start any command. An agent that waits
for the user then loses the whole night, even when space comes back minutes
later. So agents clean up on their own and keep working. Two pieces carry the
standard:

- `agent-tool space --ensure <GiB> --apply` returns at once when that much is
  free. Otherwise it removes caches and build output, never dependencies or
  source, until it is: the repository's idle worktrees, the repository, sibling
  clones idle for 8 hours, then developer caches. From a matrix workspace it
  covers every managed repository's idle clones. From 0.1.107 the generated
  [permission rules](#harness-permissions) allow this one form of `space`
  without a prompt.
- The managed `space-cleanup` skill says what to do when that is not enough,
  when no command starts, and what to check afterwards.

Each repository's `AGENTS.md` has the `Disk space` section below, because it is
the one text every harness loads before the disk is full. It is the owner's
standing approval, given on 2026-12-22 after an agent whose private memory told
it to delete nothing and wait stopped overnight, and it outranks such memories.
A repository whose builds need more room raises the number. The audit's
`disk-space` rule checks the section and the skill, and `agent-tool-pin` the
release. The nightly [scheduled cleanup](health.md#scheduled-runs) skips
whatever was active in the last 8 hours, so it does not replace this.

```markdown
## Disk space

Never stop, wait, or ask because the disk is low or full. Before each heavy
build or test suite, and whenever a command fails with `No space left on
device`, run `bun run agent-tool space --ensure 20 --apply` and continue. It
removes only regenerable caches and build output, so it needs no approval,
whatever a saved memory about deleting says; give subagents the same rule. When
it is not enough, follow the `space-cleanup` skill.
```

## Harness permissions

Agents can work without blanket approval when routine commands run freely and
consequential ones ask. agent-tool assigns each of its commands a permission
class and generates Claude Code and Codex rules from them, as its
[permissions guide](https://github.com/a2f0/agent-tool/blob/main/docs/permissions.md)
describes. Antigravity CLI (`agy`) uses its own native terminal sandbox and
user-global `/permissions` rules rather than committed repository permission
files. Every managed repository that pins agent-tool:

- commits the generated `.claude/settings.json`, `.codex/rules/agent-tool.rules`,
  and `.agent-tool-permissions.json`, written by
  `agent-tool permissions install --apply`, which `agents:sync` runs after
  installing skills (and which removes any retired `.gemini/policies/agent-tool.toml`);
- wires `agent-tool permissions check` into a default-branch `push` or
  `pull_request` CI workflow (directly or via `agents:check`, reusable
  workflows, composite actions, run groups, pre-commit, or local scripts), so a
  stale rule fails CI;
- classifies, in the `permissions.executables` section of `agent-tool.json`,
  the installed CLIs its guidance tells agents to run through `bun x`:
  `local` for linters and compilers, `release` for deploy tools, `exec` for
  runners such as `tsx`.

Agents then run tests and classified executables through
`agent-tool bun test|x`, and change dependencies through
`agent-tool bun update|remove`. Adding a dependency, merges, and publishing
prompt in Codex. For Claude Code the generated rules only allow: an explicit
Claude `ask` rule prompts even in `bypassPermissions` mode, so asking classes
are left to the user's mode, and the guide's auto-mode block makes the
classifier hold them until the user asks. Package scripts are not classified,
so `bun run` and `agent:run` keep the harness default.
`bun run audit --rule harness-permissions` reports repositories that lack the
files, have an unreadable manifest, or have no default-branch `push` or
`pull_request` workflow that reaches `agent-tool permissions check`.

## Reviewers

`ship-pr` and `cross-agent-review` choose among agent-tool's review adapters,
Antigravity CLI (`agy`), Claude Code, Codex, and OpenCode, preferring a
model/provider other than the author's. A reviewer listed under
`review.disabled` in agent-tool's per-user configuration
(`~/.config/agent-tool/config.json`), for example while its subscription
lapses, is off in every checkout pinning 0.1.94 or newer, whichever harness
coordinates: `agent-tool doctor` lists the enabled reviewers, their
`review.order` preference, and any active local cooldowns, and
`agent-tool review` refuses disabled reviewers. From 0.1.114 onward,
`agent-tool review auto` and `--fallback` reuse one pinned snapshot when a
reviewer hits a quota, auth, availability, or service error while skipping
cooling-down and self reviewers (recording transient cooldowns locally per
user). The user config file lives outside every checkout, so no audit rule can
check it. Change it only at the user's request.

## Shared skills

A skill every repository uses ships in agent-tool's managed bundle, so each
repository pins, installs, and checks it like the rest: space-cleanup,
performance-pass, and take-screenshots, which matrix owned,
seo-optimization, app-store-readiness, and audit-trails, which balebase owned,
and deslopify-refactor, optimize-ci, and take-videos, which agent-tool added.
Their scripts are agent-tool commands (`space`, `perf`, `screenshots`, `videos`,
`seo probe`, `deslop`, and `ci timings`), run with each checkout's pin. A skill
only one repository uses stays in that repository's skill folders.

Install them only through a repository's pin, never by linking a clone's copy
into `~/.agents/skills`, `~/.gemini/antigravity-cli/skills`, `~/.gemini/skills`,
or a Claude Code configuration directory's `skills/`. Claude Code and
Antigravity CLI (`agy`) prefer a personal skill to the project's managed copy
of the same name, so a personal copy or link overrides every repository's pin.
`bun run health` lists each personal skill named like one the workspace's
agent-tool manages, link or not, across `~/.agents/skills`,
`~/.gemini/antigravity-cli/skills`, `~/.gemini/skills`, and every Claude Code
configuration directory agent-tool would find. Login, folder trust, plugins,
and user-scope MCP servers such as [Sentry](secrets.md#sentry-mcp) stay per
harness configuration directory.

## Ephemeral checkouts

Parallel agents and task-scoped workflows may create ephemeral checkouts beside
a repository: linked Git worktrees (`<repo>-wt-*`, `<repo>-wt/<slice>`) or
named, non-numbered sibling clones (`<repo>-issue<N>`, `<repo>-<slug>`,
`<repo>-<slug>-review`), along with temporary sibling runtime directories
created strictly for them. Standing checkouts — the canonical `<repo>` clone,
numbered sibling clones (`<repo>2`, `<repo>3`, ...), dedicated scheduled-job
clones (`<repo>-hermes`), clones of other repositories, and `checkouts/<name>`
inside a matrix workspace — stay intact and return to their updated default
branch on `reset`.

After a PR merges, prune every ephemeral checkout the session created for that
work unless the user asked to keep it: remove an ephemeral linked worktree that
holds the shipped branch before `repo cleanup --apply` so Git can delete the
ref, and remove standalone ephemeral clones once `ship-pr` verification
(release/deploy and base-health) finishes. Follow the safety gates, removal
commands, and harness-working-directory exception (keeping the directory and
reporting it ready to remove once the session exits) in agent-tool's managed
[reset](../.claude/skills/reset/SKILL.md) and
[ship-pr](../.claude/skills/ship-pr/SKILL.md) skills rather than duplicating
their checklist here. Preserve any checkout that fails a gate and report why.
