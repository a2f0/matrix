import { expect, test } from "bun:test";
import type { Audit } from "./audit";
import { parsePruneReport } from "./branches";
import type { CheckoutStatus } from "./checkouts";
import { assessHealth, markdownHealth } from "./health";
import type { Retro } from "./sweepRetro";
import type { Teardown } from "./teardown";

function status(repo: string, overrides: Partial<CheckoutStatus> = {}): CheckoutStatus {
  return {
    repo,
    path: `checkouts/${repo.split("/")[1]}`,
    present: true,
    ready: true,
    branch: "main",
    defaultBranch: "main",
    head: "a".repeat(40),
    changes: 0,
    ahead: 0,
    behind: 0,
    ...overrides,
  };
}

const cleanAudit: Audit = { ok: true, rules: [{ id: "agents-md", summary: "", source: "" }], failures: {}, checkouts: [] };
const quietRetro: Retro = { sweeps: [], recurring: [], resolved: [], isolated: [], reviews: { verdicts: {}, reviewers: {} }, unfinished: [] };

const GIB = 1024 ** 3;

test("reports nothing to do for a healthy matrix", () => {
  const health = assessHealth({
    statuses: [status("a2f0/one")],
    unmanaged: [],
    audit: cleanAudit,
    retro: quietRetro,
    disk: { free: 69.8 * GIB, total: 926 * GIB },
  });
  expect(health).toMatchObject({ ok: true, remote: false, suggestions: [], checkouts: { total: 1, ready: 1 } });
  expect(markdownHealth(health, new Date("2026-10-28T12:00:00Z"))).toBe(
    [
      "# Matrix health",
      "",
      "Checked 2026-10-28T12:00:00.000Z from local checkouts.",
      "",
      "- Checkouts: 1 of 1 ready; no stale installs; no unmanaged entries.",
      "- Audit (1 rule): every checkout passes.",
      "- Disk: 69 GiB free of 926 GiB.",
      "- Discovery: not checked; run with --remote.",
      "- Default branches: not checked; run with --remote.",
      "- Branches: not checked; run with --remote.",
      "- Sweeps: 0 ledgers read; no unresolved recurring friction; nothing unfinished.",
      "",
      "## Next steps",
      "",
      "Nothing to do.",
      "",
    ].join("\n"),
  );
});

test("orders suggestions from disk and checkout state to standards to friction", () => {
  const health = assessHealth({
    statuses: [
      status("a2f0/one", { ready: false, branch: "feat/x" }),
      status("a2f0/two", { agentTool: { pinned: "0.1.21", installed: "0.1.19", current: false } }),
    ],
    unmanaged: ["checkouts/old"],
    audit: { ...cleanAudit, ok: false, failures: { "agent-tool-latest": ["a2f0/one", "a2f0/two"] } },
    retro: {
      ...quietRetro,
      sweeps: ["docs/links"],
      recurring: [
        {
          kind: "retry",
          cause: "enospc",
          occurrences: 3,
          repos: ["a2f0/one", "a2f0/two", "a2f0/three"],
          sweeps: ["docs/links"],
          details: [],
          lastSeen: "2026-10-26T00:00:00.000Z",
        },
      ],
      resolved: [
        {
          kind: "retry",
          cause: "website-teardown",
          occurrences: 2,
          repos: ["a2f0/one"],
          sweeps: ["docs/links", "chore/x"],
          details: [],
          lastSeen: "2026-10-26T00:00:00.000Z",
          resolution: { kind: "retry", cause: "website-teardown", resolution: "Bounded the teardown", at: "2026-10-27T00:00:00.000Z" },
        },
      ],
      unfinished: [{ branch: "docs/links", repo: "a2f0/two", status: "open", pr: "https://github.com/a2f0/two/pull/3" }],
    },
    discovery: { added: ["a2f0/new"], notDiscovered: [] },
    disk: { free: 31 * GIB, total: 926 * GIB },
  });
  expect(health.ok).toBe(false);
  expect(health.suggestions).toEqual([
    "Free disk space before the next sweep: 31 GiB free of 926 GiB; validation needs at least 50 GiB; `bun run space` lists what is safe to remove.",
    "Inspect a2f0/one before the next sweep: on branch feat/x.",
    "Reinstall dependencies in a2f0/two; their node_modules lag their pinned packages or lockfile.",
    "Onboard a2f0/new: `bun run discover --apply`, then the onboarding steps in AGENTS.md.",
    "Fix `agent-tool-latest` in 2 checkouts (a2f0/one, a2f0/two); `bun run audit --rule agent-tool-latest` has the details.",
    "Resolve recurring retry `enospc` (3 repositories, 1 sweep), then `bun run sweep resolve retry enospc`; see docs/sweeps.md#retro.",
    "Finish a2f0/two in sweep `docs/links`: open (https://github.com/a2f0/two/pull/3).",
    "Remove or manage checkouts/old; matrix leaves unmanaged entries alone.",
  ]);
  const markdown = markdownHealth(health);
  expect(markdown).toContain("- Discovery: 1 new repository, 0 no longer found.");
  expect(markdown).toContain("- Disk: 31 GiB free of 926 GiB, under the 50 GiB a sweep needs.");
  expect(markdown).toContain("- Sweeps: 1 ledger read; retry `enospc` in 3 (1 resolved); 1 unfinished.");
  expect(markdown).toContain("5. Fix `agent-tool-latest`");
  expect(health.sweeps.resolved).toEqual([{ kind: "retry", cause: "website-teardown" }]);
});

test("reports leftover processes, Git transport, unaudited checkouts, and lost repositories", () => {
  const running: Teardown = {
    ok: false,
    applied: false,
    repos: [
      { repo: "a2f0/one", path: "checkouts/one", ok: false, leftover: ["dev server"], listeners: [], kept: [], stopped: [], worktrees: [], problems: [] },
    ],
    sessionShells: [],
    notes: [],
  };
  const health = assessHealth({
    statuses: [status("a2f0/one"), status("a2f0/two", { agentTool: { pinned: "0.1.21", installed: "0.1.19", current: false } })],
    unmanaged: ["checkouts/old"],
    audit: {
      ...cleanAudit,
      ok: false,
      failures: { "agents-md": ["a2f0/one"] },
      checkouts: [{ repo: "a2f0/two", path: "checkouts/two", error: "unreadable", failed: [], skipped: [] }],
    },
    retro: { ...quietRetro, unfinished: [{ branch: "docs/links", repo: "a2f0/two", status: "blocked", reason: "waits on a release" }] },
    discovery: { added: [], notDiscovered: ["a2f0/gone"] },
    running,
    git: { ghProtocol: "https", credentialHelpers: [], ssh: { error: "no" }, problems: ["gh uses https"] },
  });
  expect(health.suggestions).toEqual([
    "Stop what earlier work left running in a2f0/one: `bun run teardown` lists it, `--apply` stops recorded processes, and untracked ones need stopping by hand.",
    "Keep Git on SSH: gh uses https; see docs/health.md#github-over-ssh.",
    "Reinstall dependencies in a2f0/two; their node_modules lag their pinned packages or lockfile.",
    "Check a2f0/gone: it is managed, but discovery no longer finds it (renamed, archived, or no longer public?).",
    "Fix `agents-md` in 1 checkout (a2f0/one); `bun run audit --rule agents-md` has the details.",
    "Finish a2f0/two in sweep `docs/links`: blocked, waits on a release.",
    "Remove or manage checkouts/old; matrix leaves unmanaged entries alone.",
  ]);
  expect(markdownHealth(health, new Date("2026-10-28T12:00:00Z"))).toBe(
    [
      "# Matrix health",
      "",
      "Checked 2026-10-28T12:00:00.000Z, including GitHub discovery and the npm registry.",
      "",
      "- Checkouts: 2 of 2 ready; stale installs in a2f0/two; unmanaged checkouts/old.",
      "- Audit (1 rule): `agents-md` fails in 1; a2f0/two not audited.",
      "- Git: 1 way to leave SSH for GitHub.",
      "- Running: teardown fails in a2f0/one.",
      "- Discovery: 0 new repositories, 1 no longer found.",
      "- Default branches: not checked; run with --remote.",
      "- Branches: not checked; run with --remote.",
      "- Sweeps: 0 ledgers read; no unresolved recurring friction; 1 unfinished.",
      "",
      "## Next steps",
      "",
      ...health.suggestions.map((suggestion, index) => `${index + 1}. ${suggestion}`),
      "",
    ].join("\n"),
  );
});

test("renders a clean remote report with Git on SSH and nothing running", () => {
  const health = assessHealth({
    statuses: [status("a2f0/one")],
    unmanaged: [],
    audit: { ...cleanAudit, checkouts: [{ repo: "a2f0/one", path: "checkouts/one", error: "unreadable", failed: [], skipped: [] }] },
    retro: quietRetro,
    discovery: { added: [], notDiscovered: [] },
    running: { ok: true, applied: false, repos: [], sessionShells: [], notes: [] },
    git: { ghProtocol: "ssh", credentialHelpers: [], ssh: { hostname: "ssh.github.com", port: 443 }, problems: [] },
  });
  expect(markdownHealth(health, new Date("2026-10-28T12:00:00Z"))).toBe(
    [
      "# Matrix health",
      "",
      "Checked 2026-10-28T12:00:00.000Z, including GitHub discovery and the npm registry.",
      "",
      "- Checkouts: 1 of 1 ready; no stale installs; no unmanaged entries.",
      "- Audit (1 rule): every audited checkout passes; a2f0/one not audited.",
      "- Git: GitHub over SSH through ssh.github.com:443, no HTTPS credential helper, gh on SSH.",
      "- Running: repository teardown checks pass.",
      "- Discovery: matrix.json matches the owner's repositories.",
      "- Default branches: not checked; run with --remote.",
      "- Branches: not checked; run with --remote.",
      "- Sweeps: 0 ledgers read; no unresolved recurring friction; nothing unfinished.",
      "",
      "## Next steps",
      "",
      "Nothing to do.",
      "",
    ].join("\n"),
  );
  // The session's background shells are informational: listed on the Running line, never a next step.
  const shells = assessHealth({
    statuses: [status("a2f0/one")],
    unmanaged: [],
    audit: cleanAudit,
    retro: quietRetro,
    running: { ok: true, applied: false, repos: [], sessionShells: ["pid 4242 zsh, running 1h 5m"], notes: [] },
  });
  const markdown = markdownHealth(shells, new Date("2026-10-28T12:00:00Z"));
  expect(markdown).toContain("- Running: repository teardown checks pass; this session still runs 1 background shell (pid 4242 zsh, running 1h 5m).");
  expect(markdown).not.toContain("Stop what earlier work left running");
  // Notes, such as no harness found, say an empty list means unknown rather than none.
  const unknown = assessHealth({
    statuses: [status("a2f0/one")],
    unmanaged: [],
    audit: cleanAudit,
    retro: quietRetro,
    running: { ok: true, applied: false, repos: [], sessionShells: [], notes: ["no known agent harness above teardown"] },
  });
  expect(unknown.running).toEqual({ leftover: [], sessionShells: [], notes: ["no known agent harness above teardown"] });
  expect(markdownHealth(unknown, new Date("2026-10-28T12:00:00Z"))).toContain(
    "- Running: repository teardown checks pass (no known agent harness above teardown).",
  );
});

test("reports default-branch CI and asks for a red branch's repair before standards", () => {
  const health = assessHealth({
    statuses: [status("a2f0/one"), status("a2f0/two"), status("a2f0/three"), status("a2f0/four"), status("a2f0/five")],
    unmanaged: [],
    audit: { ...cleanAudit, ok: false, failures: { "agents-md": ["a2f0/four"] } },
    retro: quietRetro,
    discovery: { added: [], notDiscovered: [] },
    defaultBranches: [
      { repo: "a2f0/one", status: "green" },
      { repo: "a2f0/two", status: "red", detail: "CI gate failing since #12, #13" },
      { repo: "a2f0/three", status: "pending" },
      { repo: "a2f0/four", status: "no-ci" },
      { repo: "a2f0/five", status: "unknown", detail: "gh: HTTP 502" },
    ],
  });
  expect(health.defaultBranches).toEqual({
    green: ["a2f0/one"],
    pending: ["a2f0/three"],
    noCi: ["a2f0/four"],
    red: [{ repo: "a2f0/two", detail: "CI gate failing since #12, #13" }],
    unknown: [{ repo: "a2f0/five", detail: "gh: HTTP 502" }],
  });
  expect(health.suggestions).toEqual([
    "Repair a2f0/two's default branch: CI gate failing since #12, #13. The next `ship-pr` there starts with it; see docs/tooling.md#base-freshness.",
    "Check a2f0/five's default-branch CI by hand: gh: HTTP 502.",
    "Fix `agents-md` in 1 checkout (a2f0/four); `bun run audit --rule agents-md` has the details.",
  ]);
  expect(markdownHealth(health)).toContain(
    "- Default branches: 1 green, red in a2f0/two, running in a2f0/three, no push CI in a2f0/four, unread in a2f0/five.",
  );
});

test("suggests deleting orphaned branches, automatic deletion, and settling stale work no PR holds", () => {
  const now = new Date("2026-12-11T12:00:00Z");
  const keep = (name: string, reason: string, committedDate: string) => ({ name, action: "keep", reason, committedDate });
  const nc = parsePruneReport(
    "a2f0/nc",
    {
      repo: "a2f0/nc",
      deleteBranchOnMerge: false,
      prune: [
        { name: "feat/a", reason: "merged" },
        { name: "feat/b", reason: "closed" },
      ],
      keep: [
        keep("main", "default", "2026-12-11T00:00:00Z"),
        // A fresh push is a session about to open its PR; only older work is stale.
        keep("feat/fresh", "unmerged", "2026-12-09T00:00:00Z"),
        keep("feat/old", "unmerged", "2026-11-18T00:00:00Z"),
        keep("feat/open", "open-pr", "2026-10-01T00:00:00Z"),
      ],
    },
    { now, checkout: "checkouts/nc" },
  );
  expect(nc).toEqual({
    repo: "a2f0/nc",
    status: "read",
    orphaned: ["feat/a", "feat/b"],
    merged: 1,
    stale: [{ name: "feat/old", days: 23 }],
    autoDelete: false,
    checkout: "checkouts/nc",
  });
  const tidy = parsePruneReport(
    "a2f0/tidy",
    { repo: "a2f0/tidy", deleteBranchOnMerge: true, prune: [{ name: "fix/c" }], keep: [] },
    { now, checkout: "checkouts/tidy" },
  );
  expect(parsePruneReport("workspace", { error: "nope" })).toEqual({ repo: "workspace", status: "unknown", detail: "branch prune printed no report: nope" });
  const health = assessHealth({
    statuses: [status("a2f0/nc"), status("a2f0/tidy")],
    unmanaged: [],
    audit: cleanAudit,
    retro: quietRetro,
    branches: [nc, tidy, { repo: "a2f0/odd", status: "unknown", detail: "gh: HTTP 502" }],
  });
  expect(health.suggestions).toEqual([
    "Delete 3 orphaned branches on GitHub in a2f0/nc, a2f0/tidy: `bun run branches nc tidy --apply`; see docs/health.md#orphaned-branches.",
    "Let GitHub delete merged branches: `gh repo edit a2f0/nc --delete-branch-on-merge`; see docs/health.md#orphaned-branches.",
    "Settle 1 branch in a2f0/nc holding commits on no PR (feat/old, tip 23 days old): abandon superseded work with `node_modules/.bin/agent-tool --repo checkouts/nc branch abandon <branch> <head> --body-file <file>`, then again with `--apply`; see docs/health.md#orphaned-branches.",
    "Check a2f0/odd's branches by hand: gh: HTTP 502.",
  ]);
  expect(markdownHealth(health)).toContain("- Branches: 3 orphaned branches, 1 stale without a PR, unread in a2f0/odd.");
  // The workspace's own repository has no checkout name, so only the unnamed run reaches it.
  const workspace = parsePruneReport(
    "workspace",
    { repo: "a2f0/matrix", deleteBranchOnMerge: true, prune: [{ name: "feat/x" }], keep: [] },
    { now, checkout: "." },
  );
  expect(assessHealth({ statuses: [], unmanaged: [], audit: cleanAudit, retro: quietRetro, branches: [workspace, tidy] }).suggestions).toContain(
    "Delete 2 orphaned branches on GitHub in a2f0/matrix, a2f0/tidy: `bun run branches --apply`, which prunes every repository, the workspace's included; see docs/health.md#orphaned-branches.",
  );
  // Automatic deletion does nothing for a closed PR's branch, so only merged leftovers suggest it.
  const closedOnly = parsePruneReport(
    "a2f0/closed",
    { repo: "a2f0/closed", deleteBranchOnMerge: false, prune: [{ name: "fix/x", reason: "closed" }], keep: [] },
    { now },
  );
  expect(assessHealth({ statuses: [], unmanaged: [], audit: cleanAudit, retro: quietRetro, branches: [closedOnly] }).suggestions).not.toContainEqual(
    expect.stringContaining("delete-branch-on-merge"),
  );
  // A repository that keeps automatic deletion off but has nothing piled up is left alone.
  const quiet = parsePruneReport("a2f0/quiet", { repo: "a2f0/quiet", deleteBranchOnMerge: false, prune: [], keep: [] }, { now });
  expect(assessHealth({ statuses: [], unmanaged: [], audit: cleanAudit, retro: quietRetro, branches: [quiet] }).suggestions).toEqual([]);
  // With no repository read, nothing is called clean.
  const unread = assessHealth({
    statuses: [],
    unmanaged: [],
    audit: cleanAudit,
    retro: quietRetro,
    branches: [{ repo: "a2f0/odd", status: "unknown", detail: "gh: HTTP 502" }],
  });
  expect(markdownHealth(unread)).toContain("- Branches: unread in a2f0/odd.");
});

test("surfaces stale unsynced review ledger events in health suggestions and markdown", () => {
  const stale = assessHealth({
    statuses: [status("a2f0/one")],
    unmanaged: [],
    audit: cleanAudit,
    retro: quietRetro,
    reviewSync: { bucket: "tearleads-reviews-prod", pending: 5, oldestAgeHours: 30.4, stale: true, lastSyncedAt: null },
  });
  expect(stale.ok).toBe(false);
  expect(stale.suggestions).toEqual([
    "Sync 5 pending review ledger events to tearleads-reviews-prod (oldest 30h ago) (with agent-tool 0.1.104+ reviews sync).",
  ]);
  expect(markdownHealth(stale)).toContain("- Review sync (tearleads-reviews-prod): 5 pending events, oldest 30h ago (stale).");

  const unreadable = assessHealth({
    statuses: [status("a2f0/one")],
    unmanaged: [],
    audit: cleanAudit,
    retro: quietRetro,
    reviewSync: { bucket: "tearleads-reviews-prod", pending: 0, oldestAgeHours: null, stale: false, lastSyncedAt: null, error: "EACCES" },
  });
  expect(unreadable.ok).toBe(false);
  expect(unreadable.suggestions).toEqual(["Check local review ledger sync state for tearleads-reviews-prod: EACCES."]);
  expect(markdownHealth(unreadable)).toContain("- Review sync (tearleads-reviews-prod): unreadable (EACCES).");

  const fresh = assessHealth({
    statuses: [status("a2f0/one")],
    unmanaged: [],
    audit: cleanAudit,
    retro: quietRetro,
    reviewSync: { bucket: "tearleads-reviews-prod", pending: 2, oldestAgeHours: 1.2, stale: false, lastSyncedAt: "2026-12-18T11:00:00.000Z" },
  });
  expect(fresh.ok).toBe(true);
  expect(fresh.suggestions).toEqual([]);
  expect(markdownHealth(fresh)).toContain("- Review sync (tearleads-reviews-prod): 2 pending events, oldest 1h ago.");
});

test("reports a stale workspace agent-tool or bun.lock install in health suggestions and markdown", () => {
  const stale = assessHealth({
    statuses: [status("a2f0/one")],
    workspaceInstall: { agentTool: { pinned: "0.1.109", installed: "0.1.107", current: false } },
    unmanaged: [],
    audit: cleanAudit,
    retro: quietRetro,
  });
  expect(stale.ok).toBe(false);
  expect(stale.checkouts.staleInstalls).toEqual(["workspace"]);
  expect(stale.suggestions).toEqual(["Reinstall dependencies in workspace; their node_modules lag their pinned packages or lockfile."]);
  expect(markdownHealth(stale)).toContain("- Checkouts: 1 of 1 ready; stale installs in workspace; no unmanaged entries.");

  const staleLock = assessHealth({
    statuses: [status("a2f0/one")],
    workspaceInstall: {
      agentTool: { pinned: "0.1.109", installed: "0.1.109", current: true },
      install: { lockfile: "bun.lock", current: false, staleCount: 1, stale: [{ package: "playwright", locked: "1.66.1", installed: null }] },
    },
    unmanaged: [],
    audit: cleanAudit,
    retro: quietRetro,
  });
  expect(staleLock.ok).toBe(false);
  expect(staleLock.checkouts.staleInstalls).toEqual(["workspace"]);

  const brokenLock = assessHealth({
    statuses: [status("a2f0/one")],
    workspaceInstall: {
      agentTool: { pinned: "0.1.109", installed: "0.1.109", current: true },
      install: { lockfile: "bun.lock", current: false, staleCount: 0, stale: [], error: "could not parse bun.lock: bad json" },
    },
    unmanaged: [],
    audit: cleanAudit,
    retro: quietRetro,
  });
  expect(brokenLock.ok).toBe(false);
  expect(brokenLock.suggestions).toEqual(["Repair bun.lock in workspace: could not parse bun.lock: bad json."]);

  const current = assessHealth({
    statuses: [status("a2f0/one")],
    workspaceInstall: {
      agentTool: { pinned: "0.1.109", installed: "0.1.109", current: true },
      install: { lockfile: "bun.lock", current: true, staleCount: 0, stale: [] },
    },
    unmanaged: [],
    audit: cleanAudit,
    retro: quietRetro,
  });
  expect(current.ok).toBe(true);
  expect(current.checkouts.staleInstalls).toEqual([]);
});
