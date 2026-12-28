import { beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { MINIMUM_AGENT_TOOL, RULES } from "./audit";
import { main, parseBaseHealthReport, parsePushGateReport, parseScreenshotLinks, type Services } from "./cli";
import { checkoutFixture, gitIn, gitInit, tempDir } from "./testFixtures";

let root: string;

/** A conforming checkout whose origin metadata satisfies `status` without a network. */
function checkout(name: string): void {
  const directory = path.join(root, "checkouts", name);
  checkoutFixture(directory, MINIMUM_AGENT_TOOL);
  gitIn(directory, "commit", "-q", "-m", "init");
  gitIn(directory, "update-ref", "refs/remotes/origin/main", "HEAD");
  gitIn(directory, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
}

/** Run the CLI in its own process, as a script would, and return its exit status and JSON output. */
function matrix(...args: string[]): { status: number | null; output: Record<string, unknown> } {
  const cli = path.join(import.meta.dir, "cli.ts");
  const script = `import { main } from ${JSON.stringify(cli)}; process.exitCode = await main(${JSON.stringify(args)}, ${JSON.stringify(root)});`;
  const result = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });
  return { status: result.status, output: JSON.parse(result.stdout) as Record<string, unknown> };
}

beforeEach(() => {
  root = tempDir("matrix-cli");
  const manifest = { schemaVersion: 1, protocol: "ssh", discover: { owner: "a2f0", visibility: "public", exclude: [] }, repos: ["a2f0/good", "a2f0/missing"] };
  writeFileSync(path.join(root, "matrix.json"), `${JSON.stringify(manifest)}\n`);
  // Sweep ledgers live in the workspace's Git directory.
  gitInit(root);
  checkout("good");
});

test("audit exits zero only when every selected checkout passes", () => {
  expect(matrix("audit", "good")).toMatchObject({ status: 0, output: { ok: true, failures: {} } });
  expect(matrix("audit")).toMatchObject({ status: 1, output: { ok: false } });
  writeFileSync(path.join(root, "checkouts", "good", ".gitignore"), "node_modules/\n");
  expect(matrix("audit", "good", "--rule", "ds-store-ignored")).toMatchObject({ status: 1, output: { failures: { "ds-store-ignored": ["a2f0/good"] } } });
});

/** Services that record output and stand in for GitHub and the registry. */
const GIB = 1024 ** 3;
// What agent-tool 0.1.65 or later reports when nothing is left and no session shell runs.
const CLEAN_TEARDOWN = {
  ok: true,
  leftover: [],
  kept: [],
  stopped: [],
  untracked: [],
  worktrees: [],
  unavailable: [],
  skipped: [],
  sessionShells: [],
  notes: [],
};

const SSH_ONLY = { ghProtocol: "ssh", credentialHelpers: [], ssh: { hostname: "ssh.github.com", port: 443 }, problems: [] };

function fakeServices(overrides: Partial<Services> = {}) {
  const writes: string[] = [];
  const warnings: string[] = [];
  const calls = { discover: 0, registry: 0 };
  const services: Services = {
    write: text => {
      writes.push(text);
    },
    warn: text => {
      warnings.push(text);
    },
    listOwnerRepos: () => {
      calls.discover++;
      return ["a2f0/good", "a2f0/missing", "a2f0/new"];
    },
    // Released long enough ago that a pin without it is past the grace period.
    registryReleases: () => {
      calls.registry++;
      return { [MINIMUM_AGENT_TOOL]: "2026-01-01T00:00:00.000Z", "0.1.123": "2026-02-01T00:00:00.000Z" };
    },
    pushGate: () => ({ status: "none", detail: "no pre-push hook" }),
    strictFreshness: () => [],
    baseHealth: (_root, repo) => ({ repo, status: "green" }),
    diskSpace: () => ({ free: 200 * GIB, total: 500 * GIB }),
    teardown: () => CLEAN_TEARDOWN,
    branchPrune: (_root, directory) => ({ repo: `a2f0/${path.basename(directory)}`, defaultBranch: "main", deleteBranchOnMerge: true, prune: [], keep: [] }),
    gitTransport: () => SSH_ONLY,
    deslop: () => 0,
    stateMachines: () => 0,
    screenshotLinks: () => ({ unlinked: [], blocked: [] }),
    videoLinks: () => ({ unlinked: [], blocked: [] }),
    personalSkills: () => [],
    reviewSync: () => undefined,
    ...overrides,
  };
  return { services, writes, warnings, calls };
}

test("health reports findings without the network unless asked, and exits zero", async () => {
  const offline = fakeServices({
    listOwnerRepos: () => {
      throw new Error("health asked GitHub without --remote");
    },
    registryReleases: () => {
      throw new Error("health asked the registry without --remote");
    },
  });
  expect(await main(["health"], root, undefined, offline.services)).toBe(0);
  const report = JSON.parse(offline.writes.join("")) as Record<string, unknown>;
  expect(report).toMatchObject({ ok: false, remote: false, checkouts: { total: 2, ready: 1 }, audit: { failures: {}, unaudited: ["a2f0/missing"] } });
  expect(report).not.toHaveProperty("discovery");
  expect(report).not.toHaveProperty("defaultBranches");
  expect(report.disk).toEqual({ free: 200 * GIB, total: 500 * GIB, low: false });
  expect(report.suggestions).toEqual([
    "Inspect a2f0/missing before the next sweep: checkout missing; run sync.",
    // The fixture pins agent-tool without installing it.
    "Reinstall dependencies in a2f0/good; their node_modules lag their pinned packages or lockfile.",
  ]);

  const online = fakeServices({ diskSpace: () => ({ free: 31.5 * GIB, total: 926 * GIB }) });
  expect(await main(["health", "--remote", "--markdown"], root, undefined, online.services)).toBe(0);
  const markdown = online.writes.join("");
  expect(online.calls).toEqual({ discover: 1, registry: 1 });
  expect(markdown).toContain("- Disk: 31 GiB free of 926 GiB, under the 50 GiB a sweep needs.");
  expect(markdown).toContain(
    "1. Free disk space before the next sweep: 31 GiB free of 926 GiB; validation needs at least 50 GiB; `bun run space` lists what is safe to remove.",
  );
  expect(markdown).toContain(`- Audit (${RULES.length} rules): \`agent-tool-latest\` fails in 1; a2f0/missing not audited.`);
  expect(markdown).toContain("- Discovery: 1 new repository, 0 no longer found.");
  // Only present checkouts are asked about; a2f0/missing has none.
  expect(markdown).toContain("- Default branches: 1 green.");
  // The workspace's repository and the present checkout's.
  expect(markdown).toContain("- Branches: no orphaned branches.");
  expect(markdown).toContain("Onboard a2f0/new: `bun run discover --apply`");
  expect(markdown).toContain("- Git: GitHub over SSH through ssh.github.com:443, no HTTPS credential helper, gh on SSH.");

  // A preview that throws leaves that repository unread instead of stopping the report.
  const unreadable = fakeServices({
    branchPrune: () => {
      throw new Error("agent-tool branch prune could not run: spawnSync ETIMEDOUT");
    },
  });
  expect(await main(["health", "--remote", "--markdown"], root, undefined, unreadable.services)).toBe(0);
  expect(unreadable.writes.join("")).toContain("- Branches: unread in workspace, a2f0/good.");
});

test("health suggests linking clones that miss the shared screenshot store, after stale installs", async () => {
  const links = { unlinked: ["tearleads2", "matrix5/checkouts/nc"], blocked: ["app-own"] };
  const { services, writes } = fakeServices({ screenshotLinks: () => links });
  expect(await main(["health"], root, undefined, services)).toBe(0);
  const report = JSON.parse(writes.join("")) as { screenshots: unknown; suggestions: string[] };
  expect(report.screenshots).toEqual(links);
  expect(report.suggestions.at(-3)).toStartWith("Reinstall dependencies in a2f0/good");
  expect(report.suggestions.slice(-2)).toEqual([
    "Link 2 clones to the shared screenshot store (tearleads2, matrix5/checkouts/nc): `bun run artifacts link --all --apply`; see docs/artifacts.md.",
    "Decide how to link 1 clone to the shared screenshot store (app-own): `bun run artifacts link --all` says what each needs; see docs/artifacts.md.",
  ]);
  const markdown = fakeServices({ screenshotLinks: () => links });
  expect(await main(["health", "--markdown"], root, undefined, markdown.services)).toBe(0);
  expect(markdown.writes.join("")).toContain("- Screenshots: tearleads2, matrix5/checkouts/nc not linked to the shared store; app-own waiting on a decision.");
  const linked = fakeServices();
  expect(await main(["health", "--markdown"], root, undefined, linked.services)).toBe(0);
  expect(linked.writes.join("")).toContain("- Screenshots: every clone links the shared store.");
  expect(linked.writes.join("")).not.toContain("shared screenshot store");
  // A report that could not be read leaves health as it was.
  const unread = fakeServices({ screenshotLinks: () => undefined });
  expect(await main(["health", "--markdown"], root, undefined, unread.services)).toBe(0);
  expect(unread.writes.join("")).not.toContain("Screenshots");
});

test("health suggests linking clones that miss the shared video store", async () => {
  const links = { unlinked: ["tearleads2", "balebase"], blocked: ["tearleads11"] };
  const { services, writes } = fakeServices({ videoLinks: () => links });
  expect(await main(["health"], root, undefined, services)).toBe(0);
  const report = JSON.parse(writes.join("")) as { videos: unknown; suggestions: string[] };
  expect(report.videos).toEqual(links);
  expect(report.suggestions.slice(-2)).toEqual([
    "Link 2 clones to the shared video store (tearleads2, balebase): `bun run artifacts:videos link --all --apply`; see docs/artifacts.md.",
    "Decide how to link 1 clone to the shared video store (tearleads11): `bun run artifacts:videos link --all` says what each needs; see docs/artifacts.md.",
  ]);
  const markdown = fakeServices({ videoLinks: () => links });
  expect(await main(["health", "--markdown"], root, undefined, markdown.services)).toBe(0);
  expect(markdown.writes.join("")).toContain("- Videos: tearleads2, balebase not linked to the shared store; tearleads11 waiting on a decision.");
  const linked = fakeServices();
  expect(await main(["health", "--markdown"], root, undefined, linked.services)).toBe(0);
  expect(linked.writes.join("")).toContain("- Videos: every clone links the shared store.");
  const unread = fakeServices({ videoLinks: () => undefined });
  expect(await main(["health", "--markdown"], root, undefined, unread.services)).toBe(0);
  expect(unread.writes.join("")).not.toContain("Videos");
});

test("health suggests removing personal skills that override managed ones, with the machine's other suggestions", async () => {
  const personal = ["~/.agents/skills/space-cleanup", "~/.claude2/skills/seo-optimization"];
  const { services, writes } = fakeServices({
    personalSkills: () => personal,
    gitTransport: () => ({ ...SSH_ONLY, ghProtocol: "https", problems: ["gh uses https for github.com"] }),
  });
  expect(await main(["health"], root, undefined, services)).toBe(0);
  const report = JSON.parse(writes.join("")) as { personalSkills: unknown; suggestions: string[] };
  expect(report.personalSkills).toEqual(personal);
  expect(report.suggestions.slice(0, 2)).toEqual([
    "Keep Git on SSH: gh uses https for github.com; see docs/health.md#github-over-ssh.",
    "Remove 2 personal skills that override agent-tool's managed copies (~/.agents/skills/space-cleanup, ~/.claude2/skills/seo-optimization); see docs/tooling.md#shared-skills.",
  ]);
  const markdown = fakeServices({ personalSkills: () => personal });
  expect(await main(["health", "--markdown"], root, undefined, markdown.services)).toBe(0);
  expect(markdown.writes.join("")).toContain("- Personal skills: ~/.agents/skills/space-cleanup, ~/.claude2/skills/seo-optimization override managed skills.");
  const one = fakeServices({ personalSkills: () => ["/elsewhere/skills/space-cleanup"] });
  expect(await main(["health"], root, undefined, one.services)).toBe(0);
  expect((JSON.parse(one.writes.join("")) as { suggestions: string[] }).suggestions[0]).toBe(
    "Remove 1 personal skill that overrides agent-tool's managed copies (/elsewhere/skills/space-cleanup); see docs/tooling.md#shared-skills.",
  );
  const oneMarkdown = fakeServices({ personalSkills: () => ["~/.claude/skills/space-cleanup"] });
  expect(await main(["health", "--markdown"], root, undefined, oneMarkdown.services)).toBe(0);
  expect(oneMarkdown.writes.join("")).toContain("- Personal skills: ~/.claude/skills/space-cleanup overrides a managed skill.");
  const none = fakeServices();
  expect(await main(["health", "--markdown"], root, undefined, none.services)).toBe(0);
  expect(none.writes.join("")).toContain("- Personal skills: none override a managed skill.");
  expect(none.writes.join("")).not.toContain("Remove ");
  const unread = fakeServices({ personalSkills: () => undefined });
  expect(await main(["health", "--markdown"], root, undefined, unread.services)).toBe(0);
  expect(unread.writes.join("")).not.toContain("Personal skills");
});

test("sync reports each named checkout and exits 1 when one fails", async () => {
  const { services, writes, warnings } = fakeServices();
  // A fetch that fails at once keeps this test off the network; the checkout stays as it was.
  const ssh = process.env.GIT_SSH_COMMAND;
  process.env.GIT_SSH_COMMAND = "false";
  try {
    expect(await main(["sync", "good"], root, undefined, services)).toBe(1);
  } finally {
    if (ssh === undefined) delete process.env.GIT_SSH_COMMAND;
    else process.env.GIT_SSH_COMMAND = ssh;
  }
  const report = JSON.parse(writes.join("")) as { ok: boolean; results: Array<{ repo: string; action: string }>; unmanaged: unknown };
  expect(report).toMatchObject({ ok: false, results: [{ repo: "a2f0/good", action: "error" }], unmanaged: [] });
  expect(Object.keys(report).sort()).toEqual(["ok", "results", "unmanaged"]);
  expect(warnings.join("")).toStartWith("a2f0/good: error (");
});

test("reads which clones agent-tool's screenshots link --all dry run would link and which wait", () => {
  const results = [
    { name: "tearleads", before: "linked" },
    { name: "tearleads2", before: "missing", action: "link" },
    { name: "fork", before: "linked", blocked: "the store holds captures of a2f0/app, not someone/app" },
    { name: "own", before: "directory", blocked: ".screenshots holds a capture and the store already holds another" },
    { name: "first", before: "directory", action: "move-and-link" },
  ];
  expect(parseScreenshotLinks(JSON.stringify({ artifacts: "/store", apply: false, results }))).toEqual({
    unlinked: ["tearleads2", "first"],
    blocked: ["fork", "own"],
  });
  expect(parseScreenshotLinks("[]")).toEqual({ unlinked: [], blocked: [] });
  for (const output of ["", "not json", "null", "{}", '[{"name":"x"}]']) expect(parseScreenshotLinks(output)).toBeUndefined();
});

test("health suggests keeping Git on SSH right after disk and leftover processes", async () => {
  const { services, writes } = fakeServices({ gitTransport: () => ({ ...SSH_ONLY, ghProtocol: "https", problems: ["gh uses https for github.com"] }) });
  expect(await main(["health"], root, undefined, services)).toBe(0);
  const report = JSON.parse(writes.join("")) as { git: { ghProtocol: string }; suggestions: string[] };
  expect(report.git.ghProtocol).toBe("https");
  expect(report.suggestions[0]).toBe("Keep Git on SSH: gh uses https for github.com; see docs/health.md#github-over-ssh.");
});

test("teardown inspects the workspace and each present checkout, and exits 1 while anything remains", async () => {
  const calls: Array<[string, boolean]> = [];
  const { services, writes } = fakeServices({
    teardown: (_root, directory, apply) => {
      calls.push([path.relative(root, directory) || ".", apply]);
      return directory.endsWith("good") && !apply
        ? {
            ...CLEAN_TEARDOWN,
            ok: false,
            leftover: [{ id: "0123abcd", label: "site", ports: ["127.0.0.1:4000"] }],
            untracked: [
              { pid: 9, command: "python3 -m http.server", ports: ["*:8000"] },
              { pid: 10, command: "zsh", ports: [] },
            ],
          }
        : { ...CLEAN_TEARDOWN, stopped: apply ? [{ id: "0123abcd", stopped: true }] : [] };
    },
  });
  expect(await main(["teardown"], root, undefined, services)).toBe(1);
  // The missing checkout is skipped; the workspace comes first.
  expect(calls).toEqual([
    [".", false],
    ["checkouts/good", false],
  ]);
  expect(JSON.parse(writes.join(""))).toEqual({
    ok: false,
    applied: false,
    repos: [
      { repo: "workspace", path: root, ok: true, leftover: [], listeners: [], kept: [], stopped: [], worktrees: [], problems: [] },
      {
        repo: "a2f0/good",
        path: path.join(root, "checkouts", "good"),
        ok: false,
        leftover: ["site (0123abcd) on 127.0.0.1:4000"],
        listeners: ["pid 9 on *:8000: python3 -m http.server"],
        kept: [],
        stopped: [],
        worktrees: [],
        problems: [],
      },
    ],
    sessionShells: [],
    notes: [],
  });
  calls.length = 0;
  writes.length = 0;
  expect(await main(["teardown", "good", "--apply"], root, undefined, services)).toBe(0);
  expect(calls).toEqual([["checkouts/good", true]]);
  expect(JSON.parse(writes.join(""))).toMatchObject({ ok: true, applied: true, repos: [{ repo: "a2f0/good", stopped: ["0123abcd"] }] });
  // One repository failing to inspect is reported, and the rest still run.
  const failing = fakeServices({
    teardown: (_root, directory) => {
      if (directory === root) throw new Error("agent-tool teardown could not run: ENOENT");
      return CLEAN_TEARDOWN;
    },
  });
  expect(await main(["teardown"], root, undefined, failing.services)).toBe(1);
  expect(
    JSON.parse(failing.writes.join("")).repos.map((item: { repo: string; ok: boolean; problems: string[] }) => [item.repo, item.ok, item.problems]),
  ).toEqual([
    ["workspace", false, ["agent-tool teardown could not run: ENOENT"]],
    ["a2f0/good", true, []],
  ]);
});

test("teardown lists the session's background shells without failing or stopping them", async () => {
  const shells = [{ pid: 4242, ageSeconds: 3_900, shell: "zsh", chars: 812 }];
  const applies: boolean[] = [];
  const { services, writes } = fakeServices({
    teardown: (_root, _directory, apply) => {
      applies.push(apply);
      return { ...CLEAN_TEARDOWN, sessionShells: shells, notes: [] };
    },
  });
  for (const args of [["teardown"], ["teardown", "--apply"]]) {
    writes.length = 0;
    expect(await main(args, root, undefined, services)).toBe(0);
    expect(JSON.parse(writes.join(""))).toMatchObject({ ok: true, sessionShells: ["pid 4242 zsh, running 1h 5m"], notes: [] });
  }
  // --apply reaches agent-tool, whose teardown never stops session shells.
  expect(applies).toContain(true);
});

test("health suggests stopping what teardown finds", async () => {
  const { services, writes } = fakeServices({
    teardown: (_root, directory) => (directory === root ? CLEAN_TEARDOWN : { ...CLEAN_TEARDOWN, ok: false, unavailable: ["listening ports (lsof)"] }),
  });
  expect(await main(["health", "--markdown"], root, undefined, services)).toBe(0);
  const markdown = writes.join("");
  expect(markdown).toContain("- Running: teardown fails in a2f0/good.");
  expect(markdown).toContain(
    "1. Stop what earlier work left running in a2f0/good: `bun run teardown` lists it, `--apply` stops recorded processes, and untracked ones need stopping by hand.",
  );
});

test("health rejects arguments it does not take", async () => {
  await expect(main(["health", "dnbm"], root, undefined, fakeServices().services)).rejects.toThrow("Usage: matrix health");
  await expect(main(["health", "--apply"], root, undefined, fakeServices().services)).rejects.toThrow("Unknown health option '--apply'.");
});

test("sweep record warns about a new cause, and resolve quiets a recurring one", async () => {
  const { services, warnings } = fakeServices();
  expect(await main(["sweep", "start", "chore/one", "good", "missing"], root, undefined, services)).toBe(0);
  expect(await main(["sweep", "record", "chore/one", "good", "--retry", "machine-load:suite timed out"], root, undefined, services)).toBe(0);
  // The first ledger has nothing to compare with.
  expect(warnings).toEqual([]);
  expect(await main(["sweep", "start", "chore/two", "good"], root, undefined, services)).toBe(0);
  expect(await main(["sweep", "record", "chore/two", "good", "--retry", "host-load", "--retry", "machine-load"], root, undefined, services)).toBe(0);
  expect(warnings).toEqual([
    "Note: 'host-load' is a new retry cause; earlier ledgers use machine-load. Reuse one when it names the same cause, so retro can group them.\n",
  ]);
  warnings.length = 0;
  expect(await main(["sweep", "record", "chore/two", "good", "--reviewer", "custom-bot", "--fallback", "codex-quota"], root, undefined, services)).toBe(0);
  expect(warnings).toEqual([
    "Note: 'custom-bot' is not a canonical reviewer (agy, claude, codex, opencode); use the reviewer harness name so retro tallies stay grouped.\n",
    "Note: 'codex-quota' is an alias for 'reviewer-quota'; retro groups it under 'reviewer-quota'. Prefer 'reviewer-quota' directly.\n",
  ]);

  const retroOf = async () => {
    const run = fakeServices();
    await main(["sweep", "retro"], root, undefined, run.services);
    return JSON.parse(run.writes.join("")) as { recurring: Array<{ cause: string }>; resolved: Array<{ cause: string; resolution: { resolution: string } }> };
  };
  expect((await retroOf()).recurring.map(group => group.cause)).toEqual(["machine-load"]);
  expect(
    await main(
      ["sweep", "resolve", "retry", "machine-load", "--resolution", "Run at most two heavy suites at once", "--pr", "https://github.com/a2f0/matrix/pull/41"],
      root,
      undefined,
      services,
    ),
  ).toBe(0);
  expect(await retroOf()).toMatchObject({
    recurring: [],
    resolved: [{ cause: "machine-load", resolution: { resolution: "Run at most two heavy suites at once" } }],
  });

  // A cause that happens again after its resolution recurs again.
  expect(await main(["sweep", "record", "chore/two", "good", "--retry", "machine-load"], root, undefined, services)).toBe(0);
  expect((await retroOf()).recurring.map(group => group.cause)).toEqual(["machine-load"]);

  await expect(main(["sweep", "resolve", "retry", "machine-load"], root, undefined, services)).rejects.toThrow("Usage: matrix sweep resolve");
  await expect(main(["sweep", "resolve", "rerun", "machine-load", "--resolution", "x"], root, undefined, services)).rejects.toThrow("--kind must be one of");
  await expect(main(["sweep", "resolve", "retry", "machine-load:detail", "--resolution", "x"], root, undefined, services)).rejects.toThrow("without a detail");
});

test("status, discover, and deploy-secrets parse options like every other command", async () => {
  const { services, writes } = fakeServices();
  await expect(main(["status", "--apply"], root, undefined, services)).rejects.toThrow("Unknown status option '--apply'.");
  await expect(main(["sync", "-n"], root, undefined, services)).rejects.toThrow("Unknown sync option '-n'.");
  await expect(main(["discover", "good"], root, undefined, services)).rejects.toThrow("Usage: matrix discover [--apply]");
  await expect(main(["deploy-secrets", "--force"], root, undefined, services)).rejects.toThrow("Unknown deploy-secrets option '--force'.");
  expect(await main(["status", "good"], root, undefined, services)).toBe(0);
  expect(JSON.parse(writes.join(""))).toMatchObject({ ready: true, checkouts: [{ repo: "a2f0/good", ready: true }], staleInstalls: ["a2f0/good"] });
  writes.length = 0;
  expect(await main(["discover"], root, undefined, services)).toBe(0);
  expect(JSON.parse(writes.join(""))).toEqual({ applied: false, added: ["a2f0/new"], notDiscovered: [] });
});

test("status and health report when the workspace's own agent-tool install lags its pin", async () => {
  writeFileSync(path.join(root, "package.json"), `${JSON.stringify({ devDependencies: { "@a2f0/agent-tool": MINIMUM_AGENT_TOOL } })}\n`);
  const installed = path.join(root, "node_modules", "@a2f0", "agent-tool");
  mkdirSync(installed, { recursive: true });
  writeFileSync(path.join(installed, "package.json"), `${JSON.stringify({ version: "0.1.0" })}\n`);

  const statusRun = fakeServices();
  expect(await main(["status", "good"], root, undefined, statusRun.services)).toBe(0);
  expect(JSON.parse(statusRun.writes.join(""))).toMatchObject({
    ready: true,
    workspace: { agentTool: { pinned: MINIMUM_AGENT_TOOL, installed: "0.1.0", current: false } },
    staleInstalls: ["workspace", "a2f0/good"],
  });

  const healthRun = fakeServices();
  expect(await main(["health"], root, undefined, healthRun.services)).toBe(0);
  expect(JSON.parse(healthRun.writes.join(""))).toMatchObject({
    checkouts: { staleInstalls: ["workspace", "a2f0/good"] },
  });

  writeFileSync(path.join(installed, "package.json"), `${JSON.stringify({ version: MINIMUM_AGENT_TOOL })}\n`);
  const currentRun = fakeServices();
  expect(await main(["status", "good"], root, undefined, currentRun.services)).toBe(0);
  expect(JSON.parse(currentRun.writes.join(""))).toMatchObject({
    ready: true,
    workspace: { agentTool: { pinned: MINIMUM_AGENT_TOOL, installed: MINIMUM_AGENT_TOOL, current: true } },
    staleInstalls: ["a2f0/good"],
  });

  // Root bun.lock drift alone also flags "workspace" even when agent-tool is current.
  writeFileSync(
    path.join(root, "bun.lock"),
    `${JSON.stringify({
      lockfileVersion: 3,
      workspaces: { "": { name: "matrix", devDependencies: { playwright: "1.66.1" } } },
      packages: { playwright: ["playwright@1.66.1", "", {}, "sha512-x"] },
    })}\n`,
  );
  const lockRun = fakeServices();
  expect(await main(["status", "good"], root, undefined, lockRun.services)).toBe(0);
  expect(JSON.parse(lockRun.writes.join(""))).toMatchObject({
    workspace: {
      agentTool: { current: true },
      install: { lockfile: "bun.lock", current: false, staleCount: 1, stale: [{ package: "playwright", locked: "1.66.1", installed: null }] },
    },
    staleInstalls: ["workspace", "a2f0/good"],
  });
});

test("dispatches help, and rejects unknown commands and sweep actions", async () => {
  for (const argv of [[], ["--help"], ["-h"]]) {
    const { services, writes } = fakeServices();
    expect(await main(argv, root, undefined, services)).toBe(0);
    expect(writes.join("")).toStartWith("Usage: matrix <command>");
  }
  const { services } = fakeServices();
  // Names inherited from Object.prototype are not commands either.
  for (const command of ["bogus", "toString", "constructor"]) {
    await expect(main([command], root, undefined, services)).rejects.toThrow(`Unknown command '${command}'. Run matrix --help.`);
  }
  for (const action of [[], ["bogus"], ["toString"]]) {
    await expect(main(["sweep", ...action], root, undefined, services)).rejects.toThrow(
      "Usage: matrix sweep <start|brief|record|report|list|retro|resolve>; see matrix --help.",
    );
  }
  await expect(main(["sweep", "list", "extra"], root, undefined, services)).rejects.toThrow("Usage: matrix sweep list");
  await expect(main(["sweep", "retro", "chore/x", "--last", "2"], root, undefined, services)).rejects.toThrow(
    "sweep retro takes branches or --last, not both.",
  );
  const depsRun = fakeServices();
  expect(await main(["deps"], root, undefined, depsRun.services)).toBe(0);
  expect(JSON.parse(depsRun.writes.join(""))).toMatchObject({ cycles: [], waves: [["a2f0/good"]], missing: ["a2f0/missing"] });

  const depsMd = fakeServices();
  expect(await main(["deps", "--markdown"], root, undefined, depsMd.services)).toBe(0);
  expect(depsMd.writes.join("")).toContain("# Internal dependency graph");

  // sweep brief without repo names defaults to the existing ledger's subset of repos.
  const ledgerRun = fakeServices();
  expect(await main(["sweep", "start", "chore/subset", "good"], root, undefined, ledgerRun.services)).toBe(0);
  const briefFromLedger = fakeServices();
  expect(await main(["sweep", "brief", "chore/subset", "--remote"], root, undefined, briefFromLedger.services)).toBe(0);
  expect(JSON.parse(briefFromLedger.writes.join(""))).toMatchObject({
    branch: "chore/subset",
    checkouts: [{ repo: "a2f0/good", ledgerStatus: "pending", baseHealth: { status: "green" } }],
  });

  const briefMd = fakeServices();
  expect(await main(["sweep", "brief", "chore/subset", "--markdown"], root, undefined, briefMd.services)).toBe(0);
  expect(briefMd.writes.join("")).toContain("# Sweep briefs: `chore/subset`");
});

test("deslop scans the workspace and each present checkout, or the named ones, and forwards its flags and status", async () => {
  const calls: Array<{ directories: string[]; flags: string[] }> = [];
  const { services } = fakeServices({
    deslop: (_root, directories, flags) => {
      calls.push({ directories, flags });
      return calls.length === 1 ? 0 : 1;
    },
  });
  expect(await main(["deslop"], root, undefined, services)).toBe(0);
  expect(await main(["deslop", "good", "--limit", "0", "--min-score=5", "--include-tests", "--json"], root, undefined, services)).toBe(1);
  expect(calls).toEqual([
    { directories: [root, path.join(root, "checkouts", "good")], flags: [] },
    { directories: [path.join(root, "checkouts", "good")], flags: ["--limit", "0", "--min-score", "5", "--include-tests", "--json"] },
  ]);
  await expect(main(["deslop", "missing"], root, undefined, services)).rejects.toThrow("None of the named checkouts is present");
  await expect(main(["deslop", "--fix"], root, undefined, services)).rejects.toThrow("Unknown deslop option '--fix'.");
});

test("state-machines scans the workspace and each present checkout, or the named ones, and forwards its flags and status", async () => {
  const calls: Array<{ directories: string[]; flags: string[] }> = [];
  const { services } = fakeServices({
    stateMachines: (_root, directories, flags) => {
      calls.push({ directories, flags });
      return calls.length === 1 ? 0 : 1;
    },
  });
  expect(await main(["state-machines"], root, undefined, services)).toBe(0);
  expect(await main(["state-machines", "good", "--limit", "0", "--min-score=5", "--json"], root, undefined, services)).toBe(1);
  expect(calls).toEqual([
    { directories: [root, path.join(root, "checkouts", "good")], flags: [] },
    { directories: [path.join(root, "checkouts", "good")], flags: ["--limit", "0", "--min-score", "5", "--json"] },
  ]);
  await expect(main(["state-machines", "missing"], root, undefined, services)).rejects.toThrow("None of the named checkouts is present");
  await expect(main(["state-machines", "--fix"], root, undefined, services)).rejects.toThrow("Unknown state-machines option '--fix'.");
});

test("summarizes agent-tool's push-gate and base-health reports", () => {
  // Shapes as agent-tool 0.1.58 prints them.
  const absent = {
    ok: true,
    hook: { path: "scripts/git/hooks/pre-push", tracked: false, canonical: null, installed: false },
    pushGate: { declared: false, budgetSeconds: null },
    steps: [],
    errors: [],
    notes: ["No push gate: agent-tool.json has no pushGate section and scripts/git/hooks/pre-push is not tracked."],
  };
  expect(parsePushGateReport(absent, true)).toEqual({ status: "none", detail: absent.notes[0]! });
  const gated = {
    ...absent,
    hook: { ...absent.hook, tracked: true, canonical: true, installed: true },
    pushGate: { declared: true, budgetSeconds: 120 },
    notes: [],
  };
  expect(parsePushGateReport(gated, true)).toEqual({ status: "conforms" });
  const slow = "Step 'tests' runs a test run (bun test): bun test. Move it to CI, or give the step an allowSlow reason.";
  expect(parsePushGateReport({ ...gated, ok: false, errors: [slow] }, false)).toEqual({ status: "fails", problems: [slow] });
  const undeclared = "scripts/git/hooks/pre-push is tracked, but agent-tool.json declares no pushGate section; declare one, even with no steps.";
  expect(parsePushGateReport({ ...gated, ok: false, pushGate: absent.pushGate, errors: [undeclared] }, false)).toEqual({
    status: "fails",
    problems: [undeclared],
  });
  expect(parsePushGateReport({ ...gated, ok: false }, false)).toEqual({ status: "fails", problems: ["agent-tool push-gate check failed"] });
  // agent-tool passes a test step with an allowSlow reason; the matrix standard does not.
  const excused = {
    ...gated,
    steps: [
      { label: "lint", command: ["bun", "run", "lint"], allowSlow: null, ok: true, findings: [], errors: [] },
      {
        label: "tests",
        command: ["bun", "run", "test"],
        allowSlow: "fast unit tests",
        ok: true,
        findings: [
          { kind: "test", runner: "bun test", chain: ["package.json scripts.test: bun test", "bun test"] },
          { kind: "install", runner: "bun install", chain: ["bun install"] },
          { kind: "build", runner: "vite build", chain: ["vite build"] },
          { kind: "lint", runner: "eslint", chain: ["eslint"] },
        ],
        errors: [],
      },
    ],
  };
  expect(parsePushGateReport(excused, true)).toEqual({
    status: "fails",
    problems: [
      "Step 'tests' runs a test run (bun test) under allowSlow; move it to CI",
      "Step 'tests' runs a dependency install (bun install) under allowSlow; move it to CI",
      "Step 'tests' runs a build (vite build) under allowSlow; move it to CI",
      // A kind a later agent-tool adds keeps its own name.
      "Step 'tests' runs a lint (eslint) under allowSlow; move it to CI",
    ],
  });

  expect(parseBaseHealthReport("a2f0/x", { status: "green", failingJobs: [] })).toEqual({ repo: "a2f0/x", status: "green" });
  expect(parseBaseHealthReport("a2f0/x", { status: "no-ci" })).toEqual({ repo: "a2f0/x", status: "no-ci" });
  const red = {
    status: "red",
    failingJobs: [
      { workflow: "CI", runId: 1, job: "test", conclusion: "failure" },
      { workflow: "CI", runId: 1, job: "test", conclusion: "failure" },
      { workflow: "Deploy", runId: 2, job: "deploy", conclusion: "failure" },
    ],
    breakingRange: {
      from: "a",
      to: "b",
      truncated: false,
      merges: [
        { oid: "b", subject: "feat: x", pr: { number: 12 } },
        { oid: "c", subject: "direct", pr: null },
      ],
    },
    openRepairs: [],
  };
  expect(parseBaseHealthReport("a2f0/x", red)).toEqual({ repo: "a2f0/x", status: "red", detail: "CI / test, Deploy / deploy failing since #12" });
  expect(
    parseBaseHealthReport("a2f0/x", {
      ...red,
      failingJobs: [],
      breakingRange: { ...red.breakingRange, truncated: true },
      openRepairs: [{ number: 14, title: "fix: x", url: "u", references: [12] }],
    }),
  ).toEqual({ repo: "a2f0/x", status: "red", detail: "checks failing since #12 and earlier merges; repair open in #14" });
  expect(parseBaseHealthReport("a2f0/x", { status: "red", breakingRange: null })).toEqual({ repo: "a2f0/x", status: "red", detail: "checks failing" });
  expect(parseBaseHealthReport("a2f0/x", { status: "broken" })).toEqual({ repo: "a2f0/x", status: "unknown", detail: 'base-health reported "broken"' });
});

test("branches previews or prunes each repository's branches on GitHub, and fails when one cannot be pruned", async () => {
  const calls: Array<{ directory: string; apply: boolean }> = [];
  const report = (directory: string, apply: boolean) => ({
    repo: directory === root ? "a2f0/matrix" : "a2f0/good",
    defaultBranch: "main",
    deleteBranchOnMerge: false,
    prune: [{ name: "feat/done", oid: "a".repeat(40), committedDate: null, action: "delete", reason: "merged", pr: { number: 4 } }],
    keep: [
      { name: "main", action: "keep", reason: "default" },
      { name: "feat/wip", action: "keep", reason: "unmerged", aheadBy: 2, committedDate: "2026-12-01T00:00:00Z" },
    ],
    ...(apply && { applied: true, results: [{ name: "feat/done", outcome: directory === root ? "deleted" : "failed", error: "HTTP 422" }] }),
  });
  const { services, writes } = fakeServices({
    branchPrune: (_root, directory, apply) => {
      calls.push({ directory, apply });
      return report(directory, apply);
    },
  });
  expect(await main(["branches"], root, undefined, services)).toBe(0);
  const preview = JSON.parse(writes.join("")) as { ok: boolean; applied: boolean; repos: Array<Record<string, unknown>> };
  expect(preview).toMatchObject({ ok: true, applied: false });
  expect(preview.repos.map(repo => repo.repo)).toEqual(["a2f0/matrix", "a2f0/good"]);
  expect(preview.repos[1]).toMatchObject({
    deleteBranchOnMerge: false,
    prune: [{ name: "feat/done", reason: "merged" }],
    unmerged: [{ name: "feat/wip", aheadBy: 2 }],
    failed: [],
  });
  expect(calls).toEqual([
    { directory: root, apply: false },
    { directory: path.join(root, "checkouts", "good"), apply: false },
  ]);

  writes.length = 0;
  expect(await main(["branches", "--apply"], root, undefined, services)).toBe(1);
  const applied = JSON.parse(writes.join("")) as { ok: boolean; repos: Array<Record<string, unknown>> };
  expect(applied.ok).toBe(false);
  expect(applied.repos.map(repo => repo.failed)).toEqual([[], ["feat/done"]]);

  const unreadable = fakeServices({
    branchPrune: () => {
      throw new Error("gh: HTTP 502");
    },
  });
  expect(await main(["branches", "good"], root, undefined, unreadable.services)).toBe(1);
  expect(JSON.parse(unreadable.writes.join(""))).toEqual({ ok: false, applied: false, repos: [{ repo: "a2f0/good", error: "gh: HTTP 502" }] });
  await expect(main(["branches", "missing"], root, undefined, services)).rejects.toThrow("None of the named checkouts is present");
  await expect(main(["branches", "--force"], root, undefined, services)).rejects.toThrow("Unknown branches option '--force'.");
  // A report without its preview fields, such as an error object, is a repository that was not read.
  writes.length = 0;
  expect(await main(["branches", "good"], root, undefined, { ...services, branchPrune: () => ({ error: "Could not resolve to a Repository" }) })).toBe(1);
  expect(JSON.parse(writes.join(""))).toMatchObject({
    ok: false,
    repos: [{ repo: "a2f0/good", error: "branch prune printed no report: Could not resolve to a Repository" }],
  });
});

test("health --remote runs external inspections concurrently while preserving output order", async () => {
  checkout("second");
  writeFileSync(
    path.join(root, "matrix.json"),
    `${JSON.stringify({ schemaVersion: 1, protocol: "ssh", discover: { owner: "a2f0", visibility: "public", exclude: [] }, repos: ["a2f0/good", "a2f0/second"] })}\n`,
  );
  let active = 0;
  let peak = 0;
  const track = async <T>(delayMs: number, value: T): Promise<T> => {
    active++;
    peak = Math.max(peak, active);
    await Bun.sleep(delayMs);
    active--;
    return value;
  };
  const { services, writes } = fakeServices({
    listOwnerRepos: () => track(15, ["a2f0/good", "a2f0/second"]),
    registryReleases: () => track(15, { [MINIMUM_AGENT_TOOL]: "2026-01-01T00:00:00.000Z" }),
    strictFreshness: () => track(15, []),
    baseHealth: (_root, repo) => track(repo === "a2f0/good" ? 25 : 5, { repo, status: "green" }),
    teardown: () => track(15, CLEAN_TEARDOWN),
    branchPrune: (_root, directory) =>
      track(15, { repo: `a2f0/${path.basename(directory)}`, defaultBranch: "main", deleteBranchOnMerge: true, prune: [], keep: [] }),
    screenshotLinks: () => track(15, { unlinked: [], blocked: [] }),
  });
  expect(await main(["health", "--remote"], root, undefined, services)).toBe(0);
  expect(peak).toBeGreaterThan(1);
  const report = JSON.parse(writes.join("")) as { defaultBranches: { green: string[] }; branches: Array<{ repo: string }> };
  expect(report.defaultBranches.green).toEqual(["a2f0/good", "a2f0/second"]);
  expect(report.branches.map(branch => branch.repo)).toEqual([`a2f0/${path.basename(root)}`, "a2f0/good", "a2f0/second"]);
});

test("audit preloads push-gate checks for gated checkouts and surfaces preload errors on the rule", async () => {
  const gated = path.join(root, "checkouts", "good");
  mkdirSync(path.join(gated, "scripts", "git", "hooks"), { recursive: true });
  writeFileSync(path.join(gated, "scripts", "git", "hooks", "pre-push"), '#!/bin/sh\nexec agent-tool push-gate run --pre-push "$@"\n');
  writeFileSync(
    path.join(gated, "agent-tool.json"),
    `${JSON.stringify({ schemaVersion: 1, hooks: { files: [{ source: "scripts/git/hooks/pre-push", target: "pre-push" }] }, pushGate: { steps: [] } })}\n`,
  );
  gitIn(gated, "add", "scripts/git/hooks/pre-push", "agent-tool.json");
  gitIn(gated, "commit", "-q", "-m", "add push gate");

  const seen: string[] = [];
  const okRun = fakeServices({
    pushGate: (_root, directory) => {
      seen.push(directory);
      return { status: "conforms" };
    },
  });
  expect(await main(["audit", "good", "--rule", "push-gate"], root, undefined, okRun.services)).toBe(0);
  expect(seen).toEqual([gated]);

  const errRun = fakeServices({
    pushGate: () => {
      throw new Error("push-gate check crashed");
    },
  });
  expect(await main(["audit", "good", "--rule", "push-gate"], root, undefined, errRun.services)).toBe(1);
  expect(JSON.parse(errRun.writes.join(""))).toMatchObject({
    ok: false,
    failures: { "push-gate": ["a2f0/good"] },
    checkouts: [{ failed: [{ rule: "push-gate", detail: "could not run agent-tool push-gate check: push-gate check crashed" }] }],
  });
});

test("health --remote cancels queued work when a remote service fails", async () => {
  for (const name of ["r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8"]) checkout(name);
  const repos = ["a2f0/good", "a2f0/r1", "a2f0/r2", "a2f0/r3", "a2f0/r4", "a2f0/r5", "a2f0/r6", "a2f0/r7", "a2f0/r8"];
  writeFileSync(
    path.join(root, "matrix.json"),
    `${JSON.stringify({ schemaVersion: 1, protocol: "ssh", discover: { owner: "a2f0", visibility: "public", exclude: [] }, repos })}\n`,
  );
  let branchCalls = 0;
  const { services } = fakeServices({
    teardown: async () => {
      await Bun.sleep(20);
      return CLEAN_TEARDOWN;
    },
    listOwnerRepos: () => {
      throw new Error("gh repo list failed");
    },
    branchPrune: (_root, directory) => {
      branchCalls++;
      return { repo: `a2f0/${path.basename(directory)}`, defaultBranch: "main", deleteBranchOnMerge: true, prune: [], keep: [] };
    },
  });
  await expect(main(["health", "--remote"], root, undefined, services)).rejects.toThrow("gh repo list failed");
  expect(branchCalls).toBeLessThan(repos.length);

  // When a nested preload (registryReleases) fails ahead of queued outer tasks, its original error must surface.
  let registryBranchCalls = 0;
  const registryFailure = fakeServices({
    registryReleases: () => {
      throw new Error("Could not read @a2f0/agent-tool's releases from the registry: offline");
    },
    strictFreshness: async () => {
      await Bun.sleep(20);
      return [];
    },
    branchPrune: (_root, directory) => {
      registryBranchCalls++;
      return { repo: `a2f0/${path.basename(directory)}`, defaultBranch: "main", deleteBranchOnMerge: true, prune: [], keep: [] };
    },
  });
  await expect(main(["health", "--remote"], root, undefined, registryFailure.services)).rejects.toThrow(
    "Could not read @a2f0/agent-tool's releases from the registry: offline",
  );
  expect(registryBranchCalls).toBeLessThan(repos.length);
});
