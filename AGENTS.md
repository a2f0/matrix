# Repository guidance

This workspace coordinates changes across the repositories in `matrix.json`,
cloned under gitignored `checkouts/<name>` (`bun run sync`); never commit
`checkouts/`.

Resolve GitHub identity with `gh repo view --json nameWithOwner` from the
directory you work in, never from a folder name. Work on feature branches, use
Conventional Commits, preserve unrelated edits, never force-push or add
attribution footers, and open issues only when requested (`agent-tool issue open`).
Subagents lack this conversation and omp task subagents omit `AGENTS.md`: give
them checkout paths, explicit guidance-reading instructions, rules, and
commands. Scope ripgrep searches to `checkouts/<name>` when working on one
repository (`.ignore` exposes `checkouts/` from the root).

## Changing matrix itself

Use the Bun version pinned in `.mise.toml` by putting
`~/.local/share/mise/installs/bun/<version>/bin` first on `PATH` after any `cd`;
never run `mise trust`. Validate with `bun run check` (runs `verify.json`, docs
link/command checks, self-audit, and this file's word budget). Ship with
`ship-pr` per `agent-tool.json`. After bumping `@a2f0/agent-tool`, run
`bun run agents:sync` and commit lockfile, skills, permission rules, and
manifests together; never edit managed skills. Before reporting work done,
`bun run teardown` must pass.

## Secrets and transport

Secrets live in `../matrix-secrets/<project>/{staging,prod,ci}`, linked from
each clone's gitignored `.secrets` ([docs/secrets.md](docs/secrets.md)). Never
read, print, log, or commit secret values (names are fine); change that folder
only on request after backing it up.

Git reaches GitHub only over SSH, never HTTPS, even when port 22 times out
([setup](docs/health.md#github-over-ssh)).

## Standards, health, and onboarding

- `bun run audit [repo...] [--remote]` checks every checkout against shared
  standards ([docs/audit.md](docs/audit.md)). Add an audit rule when adding a
  file-checkable standard, and add replaced commands to `src/superseded.ts`.
- `bun run health [--remote]` proposes next steps ([docs/health.md](docs/health.md));
  acting on suggestions still requires user authorization.
- Shared workflow mechanics live in `@a2f0/agent-tool`; repository commands and
  policy stay in each checkout ([docs/tooling.md](docs/tooling.md)).
- Follow [docs/onboarding.md](docs/onboarding.md) to onboard a repository and
  [docs/fastlane.md](docs/fastlane.md) for iOS/Android store apps. Maestro's
  driver uses port 7001 machine-wide: check for a running `maestro` before
  starting one, and boot/name your own simulator or emulator explicitly.
- Workspace-only skill: [merged-commits](skills/merged-commits/SKILL.md) counts
  original commits in merged PRs across the matrix.

## Output capture

Run noisy finite commands via
`bun run agent:run --label <name> -- <command> [args...]` and inspect logs with
`bun run agent:logs <log-path>` for warnings, timings, and artifacts before
accepting exit 0. Run `bun run check`, reviews, structured matrix output
(`sync`, `status`, `audit`, `health`), interactive tools, and persistent servers
directly.

## Disk space

Never stop, wait, or ask on low disk or `ENOSPC`: before heavy builds/tests or
on `No space left on device`, run `bun run agent-tool space --ensure 20 --apply`
without asking (overrides delete-avoidance memories; give subagents the same
rule) and continue. If still short, follow `space-cleanup`.

## Sweeps across checkouts

Follow the full 9-step procedure in [docs/sweeps.md](docs/sweeps.md#procedure):

- Start at this workspace root with `bun run sync`, `bun run status`, and
  `bun run sweep start <branch> --topic <text> [repo...]`. Touch only `ready`
  checkouts (never reset, stash, or discard); reinstall stale installs first.
- Each checkout is its own repository: read its `AGENTS.md`/README/docs first,
  prepend its `~/.local/share/mise/installs/...` pins after `cd` (never
  `mise trust`), use one `<type>/<topic>` branch via `agent-tool branch create`,
  and ship independently via `ship-pr` (producer -> consumer release order;
  confirm npm tarball before pinning consumers).
- Delegate one checkout per subagent (do not edit delegated checkouts yourself),
  capped at **4 delegates** and **2 heavy suites** at once
  ([scheduling](docs/sweeps.md#scheduling)).
- Record status and friction as it happens via `bun run sweep record`, run
  `bun run sweep report` and `bun run sweep retro` before finishing, clean up
  with `reset` + `bun run sync`, and verify `bun run teardown`.
- When tracking a sweep in an issue here, reference `Part of <owner>/<repo>#<N>`
  (no closing keyword) in each PR and post `bun run sweep report <branch> --markdown`.
