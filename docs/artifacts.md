# Artifacts

Screenshots and marketing videos take minutes to capture and need simulators,
browsers, `ffmpeg`, and seeded data, so they are captured once and shared.
Every clone of a repository, the matrix checkout and day-to-day clones alike,
reads the same captures from one folder beside this workspace,
`../matrix-artifacts` (normally `~/github/matrix-artifacts`), the way
[secrets](secrets.md) live in `../matrix-secrets`. A capture in any clone
updates them all, so a deploy or review from another clone uses the newest
captures without recapturing. Set `MATRIX_ARTIFACTS_DIR` to use another
location.

Brand images (icons, favicons, splash screens, store graphics) are not stored
here. `agent-tool images build` renders them from the committed
`assets/brand/*.svg` in seconds, so each clone renders its own and can never
publish another branch's icons; see [brand images](../AGENTS.md#brand-images).

## Layout

```text
matrix-artifacts/
  <project>/         The repository's GitHub name (see Namespaces)
    screenshots/     Linked as each clone's gitignored .screenshots
      capture.json   Provenance of the newest screenshot capture
      ...            The repository's own screenshot layout
    videos/          Linked as each clone's gitignored .videos
      capture.json   Provenance of the newest video capture
      <cut>/         Per-cut raw WebM, captions, timeline, assembled MP4, and poster
    repository.json  The GitHub repository that owns the namespace
    .capture.lock    Present while a screenshot capture runs
    .videos.capture.lock  Present while a video capture runs
    superseded/      Clones' older captures moved aside by link --supersede (`videos-*` for videos)
    ci-timings.json  CI aggregates, written atomically by `bun run ci:report [--repo OWNER/NAME]`
    delivery.json    Delivery aggregates, written atomically by `bun run delivery:report [--repo OWNER/NAME]`
  reviews/           Pre-aggregated public review summary (not a repo namespace)
    summary.json     Written atomically by `bun run reviews:report`
  tearleads/         Also holds Tearleads' fixed-hardware probe history
    nightly-probes.json  Fixed-hardware probe history, written atomically by `bun run tearleads:probes` (Tearleads' `metrics:nightly-probes` collector)
```

It is not a Git repository and holds no secrets. Everything in it is
regenerable by capturing again (or rerunning `bun run reviews:report` for
`reviews/summary.json`), so it needs no backup. The metrics feeds regenerate
the same way: `ci-timings.json` is built from a private run store outside this
folder (`~/.local/state/matrix/ci-timings`, mirrored to R2 with `--mirror-r2`)
that keeps CI history GitHub has already deleted, and `nightly-probes.json` is
an append-only fixed-hardware history mirrored to private R2 at
`<prefix>/nightly-probes/v1/a2f0/tearleads/nightly-probes.json` via
`bun run tearleads:probes --mirror-r2`.

## Private R2 mirror and recovery

Three external metrics feeds mirror state into the private reviews R2 bucket
under `<prefix>/` (default `reviews`, configured via `AGENT_TOOL_REVIEWS_R2_*`,
`--r2-env-file`, or `telemetry.json`; writer credentials are required for
`--mirror-r2`):

```text
<prefix>/
  v1/
    events/<YYYY-MM-DD>/<event>.json  Immutable review ledger events (v1)
    summary.json                      Public reviews summary (`bun run reviews:report --mirror-r2`)
  ci-timings/v1/<owner>/<name>/       (default: a2f0/tearleads)
    <workflow>.json                   Private per-workflow CI run stores
    ci-timings.json                   Public CI aggregates (`bun run ci:report --mirror-r2`)
  nightly-probes/v1/a2f0/tearleads/
    nightly-probes.json               Append-only fixed-hardware probe history (`bun run tearleads:probes --mirror-r2`)
```

`delivery.json` has no R2 mirror because `bun run delivery:report` rebuilds it
directly from GitHub pull-request history and the profile checkout's
`traffic/views.json`.

To restore or regenerate any feed locally:

- **Reviews:** run
  `bun run reviews:report --r2-env-file ../matrix-secrets/tearleads/prod/reviews-reader.env`
  to pull all cached events from R2 and rebuild `reviews/summary.json`.
- **CI timings:** run
  `bun run ci:report --mirror-r2 --r2-env-file <writer-env>` to seed
  `~/.local/state/matrix/ci-timings` from R2 before reading recent GitHub runs
  and rewriting `tearleads/ci-timings.json`.
- **Delivery:** run `bun run delivery:report` to rebuild
  `tearleads/delivery.json`.
- **Nightly probes:** run
  `bun run tearleads:probes --mirror-only --mirror-r2 --r2-env-file <writer-env>`
  to restore `tearleads/nightly-probes.json` from R2 (or merge remote and local
  runs without re-running probes), or run
  `bun run tearleads:probes --repo-dir <tearleads-clone> --force --mirror-r2 --r2-env-file <writer-env>`
  on the same fixed hardware to append a fresh run. Hardware mismatches fail
  closed so runs from another host never mix into the same history. Run one
  writer at a time against R2 (avoid running manual `--force --mirror-r2`
  during the nightly cron window); `tearleads:probes --mirror-r2` merges remote
  history both before collecting and before uploading.

When a manual Tearleads metrics deployment cannot wait for a stale or broken
external feed, bypass only that feed with `--without-reviews`, `--without-ci`,
`--without-delivery`, or `--without-nightly-probes` on Tearleads'
`./scripts/deploy/deployProductionMetrics.sh` instead of loosening schema or
freshness checks.

## Commands

The commands are agent-tool's `screenshots status|link|capture` and
`videos status|link|capture`, which the managed
[take-screenshots skill](../.claude/skills/take-screenshots/SKILL.md) and
[take-videos skill](../.claude/skills/take-videos/SKILL.md) run. From this
workspace:

```sh
bun run artifacts status [repo...] [--all]    # screenshot link state and newest capture
bun run artifacts link [repo...] [--all] [--apply] [--supersede]   # point .screenshots at the store
bun run artifacts capture <repo> [--apply] [--allow-dirty] [-- args...]

bun run artifacts:videos status [repo...] [--all]       # video link state and newest capture
bun run artifacts:videos link [repo...] [--all] [--apply] [--supersede]      # point .videos at the store
bun run artifacts:videos capture <repo> [--apply] [--allow-dirty] [-- args...]
```

From any other clone, run its pinned `agent-tool screenshots <command>` or
`agent-tool videos <command>`. Each is a dry run until `--apply`; `--json`
prints the report as JSON. With no names, the workspace selects every checkout
that captures that artifact kind, and a clone selects itself.
Repositories that capture screenshots without a `videos` script or `.videos`
are skipped by `videos` until they adopt video capture.

- `link` creates `.screenshots` as a relative symlink to
  `<project>/screenshots` (and for `videos`, `.videos` to `<project>/videos`).
  An existing capture directory moves into an empty store; when both hold
  captures, or the link points elsewhere, it stops and reports instead of
  choosing. After comparing the two, `--supersede` moves the clone's capture
  to `<project>/superseded/` (`videos-*` for videos) and links it; nothing is
  deleted. Images moved into the store have no `capture.json`, so builds refuse
  them until one capture through `capture` records a commit. It also refuses
  when the root `.gitignore` lists `.screenshots/` or `.videos/` with a
  trailing slash, which does not match a symlink.
- `--all` selects every clone on this machine whose project the store already
  holds: Git repositories beside the store, linked worktrees included, and the
  checkouts of matrix workspaces beside it, which are exactly the places a
  clone that resolves this store can be. It reads each clone's identity from
  origin's URL, without GitHub, so a run over dozens of clones takes about a
  second; a renamed repository's clones join once one clone has recorded the
  rename online. A repository joins the store when one clone runs `link` or
  `capture`. `link --all --apply` links every clone in one run, and `status
  --all` exits 1 while any is not linked; `bun run health` suggests the link
  when one is not. `--supersede` still names its clone.
- `capture` runs the repository's `screenshots` or `videos` package script,
  forwarding arguments after `--`, under the project's lock (`.capture.lock`
  for screenshots, `.videos.capture.lock` for videos), so two clones never
  capture the same artifact kind into the store at once. The capture runs in
  its own process group, which receives `SIGINT` and `SIGTERM`, and the lock is
  held until every process in that group has exited. Once its checks pass, and
  before it starts, it links every clone of the store's projects, itself first,
  whose `.screenshots` or `.videos` is missing or an empty directory, so new
  clones and worktrees join without anyone running `link`; a refused capture
  links nothing.
  A clone holding its own capture, or one `link` refuses, is reported and left
  for a person. It refuses a clone with local changes, which would publish
  uncommitted work, unless `--allow-dirty`, which records `dirty: true` so
  builds refuse to publish it until a clean recapture. It records the commit, branch,
  whether that commit is on origin's default branch, and the outcome.
- `status` reports each clone's link and the newest capture relative to its
  HEAD: `current`, commits `behind` or `ahead`, or `diverged`. It exits 1 when
  any selected clone is not linked.

## Provenance

`capture.json` is written before the capture starts (`running`) and again when
it ends (`complete`, `failed`, or `incomplete`), atomically:

```json
{
  "schemaVersion": 1,
  "project": "tearleads",
  "repo": "a2f0/tearleads",
  "status": "complete",
  "commit": "e2a136a8d...",
  "branch": "main",
  "dirty": false,
  "merged": true,
  "args": [],
  "checkout": "/Users/a2f0/github/tearleads",
  "host": "studio",
  "startedAt": "2026-10-30T14:00:00.000Z",
  "finishedAt": "2026-10-30T14:09:12.000Z",
  "exitCode": 0
}
```

Non-empty `args` usually means a partial capture: only those screens or
layouts changed, and `over` names the capture whose other images it kept. A
partial capture inherits that capture's taint: over a dirty one it stays
`dirty`; over a `failed`, `running`, or `incomplete` one, or a store with no
record, it ends `incomplete`; and `merged` stays false or unknown. Only a full,
clean capture clears them. A capture whose clone changes commit or gains local
changes before it ends is `failed`.

## Namespaces

How a clone's namespace is chosen and reserved (the `repository.json` owner
file, renames and transfers, `--project`, and `MATRIX_ARTIFACTS_NO_GH`) is
agent-tool's
[shared store layout](https://github.com/a2f0/agent-tool/blob/main/docs/screenshots.md#layout).

## Locks

A capture that is killed outright leaves `.capture.lock` (screenshots) or
`.videos.capture.lock` (videos) behind. `capture`
reports a lock whose process is gone instead of removing it, since two
processes recovering at once could each remove the other's fresh lock. The
lock records the capture's process group, and while any process in it still
runs, the error names the group to stop; delete the file once it is gone.

## Repository contract

What a repository that captures screenshots must provide (the `screenshots`
package script, the ignore pattern, the output layout, and how builds read
captures) is
[adding screenshot capture to a repository](../.claude/skills/take-screenshots/references/adding-capture.md).
What a repository that captures marketing or demo videos must provide (the
`videos` package script, `.videos` ignore pattern without a trailing slash,
`VIDEO_OUTPUT_DIR`, shared-store guard, and per-cut output layout) is
[adding video capture to a repository](../.claude/skills/take-videos/references/adding-capture.md).
`bun run audit --rule screenshots-store` and `bun run audit --rule videos-store`
check each script and ignore pattern, and `--rule screenshots-gallery` checks
that a website stages screenshot captures with agent-tool.

Agents follow the
[take-screenshots skill's rules](../.claude/skills/take-screenshots/SKILL.md#rules)
and the [take-videos skill's rules](../.claude/skills/take-videos/SKILL.md#rules).
