import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPublicReviewsSummary } from "../scripts/reports/reviews/aggregate";
import type { GitHubPrRecord } from "../scripts/reports/reviews/githubPrs";
import { loadReviewLedgers } from "../scripts/reports/reviews/ledger";
import { pullReviewsFromR2, resolveR2PullTarget } from "../scripts/reports/reviews/r2Pull";
import { generateReviewsReport } from "../scripts/reports/reviews/report";
import { assertPublicSummarySafe } from "../scripts/reports/reviews/schema";
import { inspectReviewSync } from "./reviewSync";

const directories: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix = "reviews-report-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

const HEAD_1 = "1".repeat(40);
const HEAD_2 = "2".repeat(40);
const HEAD_3 = "3".repeat(40);
const HEAD_4 = "4".repeat(40);
const BASE_OID = "0".repeat(40);

function writeEvent(dir: string, date: string, name: string, payload: Record<string, unknown>): string {
  const file = path.join(dir, "v1", date, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`);
  return file;
}

function started(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    event: "started",
    id,
    at: "2026-12-18T10:00:00.000Z",
    source: "live",
    repo: "a2f0/agent-tool",
    branch: "feat/demo",
    prNumber: null,
    reviewer: "claude",
    requestedModel: null,
    effort: "xhigh",
    effortSource: "default",
    baseCommit: BASE_OID,
    headCommit: HEAD_1,
    diffBytes: 1200,
    changedFiles: 3,
    timeoutMs: 600_000,
    maxAttempts: 2,
    requestedBy: "agy",
    agentToolVersion: "0.1.104",
    machineId: "secret-machine-uuid-never-public",
    ...overrides,
  };
}

function finished(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    event: "finished",
    id,
    at: "2026-12-18T10:01:00.000Z",
    source: "live",
    durationMs: 60_000,
    attempts: [{ durationMs: 60_000, outcome: { status: "reviewed", verdict: "CLEAN" } }],
    actualModel: "claude-opus-5-5",
    outcome: { status: "reviewed", verdict: "CLEAN" },
    costUsd: 0.25,
    ...overrides,
  };
}

function carried(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    event: "carried",
    id,
    at: "2026-12-18T10:10:00.000Z",
    source: "live",
    repo: "a2f0/agent-tool",
    branch: "feat/demo",
    reviewedHead: HEAD_2,
    head: HEAD_3,
    baseCommit: BASE_OID,
    ...overrides,
  };
}

function escapeXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function listBucketXml(bucket: string, keyPrefix: string, objects: Map<string, string>): Response {
  const matched = [...objects.keys()].filter(k => k.startsWith(keyPrefix)).sort();
  const items = matched.map(k => `<Contents><Key>${escapeXml(k)}</Key><Size>${objects.get(k)!.length}</Size></Contents>`).join("");
  const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${escapeXml(bucket)}</Name><Prefix>${escapeXml(keyPrefix)}</Prefix><KeyCount>${matched.length}</KeyCount><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`;
  return new Response(xml, { status: 200, headers: { "Content-Type": "application/xml" } });
}

function startMockS3(bucket: string) {
  const objects = new Map<string, string>();
  let getCount = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const key = decodeURIComponent(url.pathname.slice(bucket.length + 1).replace(/^\/+/, ""));
      if (req.method === "PUT") {
        objects.set(key, await req.text());
        return new Response(null, { status: 200, headers: { ETag: '"ok"' } });
      }
      if (req.method !== "GET") return new Response("MethodNotAllowed", { status: 405 });
      if (url.searchParams.get("list-type") === "2") return listBucketXml(bucket, url.searchParams.get("prefix") ?? "", objects);
      getCount += 1;
      const body = objects.get(key);
      return body === undefined
        ? new Response("NoSuchKey", { status: 404 })
        : new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });
  servers.push(server);
  return {
    endpoint: `http://127.0.0.1:${server.port}`,
    objects,
    get getCount() {
      return getCount;
    },
  };
}

test("strict public-repo allowlist drops private/null repos and never leaks machineId or branch names", () => {
  const ledgerDir = makeTempDir();
  writeEvent(ledgerDir, "2026-12-18", "pub-1.started.json", started("pub-1", { repo: "A2F0/Agent-Tool" }));
  writeEvent(ledgerDir, "2026-12-18", "pub-1.finished.json", finished("pub-1"));
  writeEvent(ledgerDir, "2026-12-18", "priv-1.started.json", started("priv-1", { repo: "a2f0/private-secret-repo", branch: "secret/branch" }));
  writeEvent(ledgerDir, "2026-12-18", "priv-1.finished.json", finished("priv-1"));
  writeEvent(ledgerDir, "2026-12-18", "local-1.started.json", started("local-1", { repo: null }));
  writeEvent(ledgerDir, "2026-12-18", "local-1.finished.json", finished("local-1"));

  const loaded = loadReviewLedgers([ledgerDir], Date.parse("2026-12-18T12:00:00.000Z"));
  const { summary, droppedRuns } = buildPublicReviewsSummary({
    runs: loaded.runs,
    carried: loaded.carried,
    allowedRepos: ["a2f0/agent-tool", "a2f0/matrix"],
    prs: [],
    generatedAt: "2026-12-18T12:00:00.000Z",
  });

  expect(droppedRuns).toBe(2);
  expect(summary.repositories).toEqual(["a2f0/agent-tool"]);
  expect(summary.totals.runs).toBe(1);
  expect(summary.agentToolVersionCoverage).toEqual({
    liveRuns: 1,
    liveWithVersion: 1,
    versions: { "0.1.104": 1 },
  });
  const text = JSON.stringify(summary);
  expect(text).not.toContain("private-secret-repo");
  expect(text).not.toContain("secret-machine-uuid");
  expect(text).not.toContain("feat/demo");
  expect(text).not.toContain("secret/branch");
});

test("assertPublicSummarySafe rejects leaked fields or unlisted repositories", () => {
  const { summary } = buildPublicReviewsSummary({
    runs: [],
    carried: [],
    allowedRepos: ["a2f0/agent-tool"],
    prs: [],
    generatedAt: "2026-12-18T12:00:00.000Z",
  });
  const poisoned = { ...summary, machineId: "leak" } as unknown as typeof summary;
  expect(() => assertPublicSummarySafe(poisoned, new Set(["a2f0/agent-tool"]))).toThrow(/Forbidden field/);
  const unlisted = { ...summary, repositories: ["a2f0/private"] };
  expect(() => assertPublicSummarySafe(unlisted, new Set(["a2f0/agent-tool"]))).toThrow(/Unlisted repository/);
});

test("joins PRs by commit and pre-open branch window without bleeding across reused branches, and computes blockingByRound", () => {
  const ledgerDir = makeTempDir();
  // Older PR #10 on branch feat/demo (merged Dec 10)
  writeEvent(ledgerDir, "2026-12-10", "old-r1.started.json", started("old-r1", { at: "2026-12-10T09:00:00.000Z", headCommit: HEAD_4, branch: "feat/demo" }));
  writeEvent(
    ledgerDir,
    "2026-12-10",
    "old-r1.finished.json",
    finished("old-r1", { at: "2026-12-10T09:02:00.000Z", outcome: { status: "reviewed", verdict: "CLEAN" } }),
  );

  // Newer PR #20 reuses branch feat/demo (created Dec 18 10:30, merged Dec 18 11:00)
  // Round 1 happened BEFORE pr open (Dec 18 10:00) on HEAD_1 (later squashed/replaced) -> MAJOR
  writeEvent(ledgerDir, "2026-12-18", "new-r1.started.json", started("new-r1", { at: "2026-12-18T10:00:00.000Z", headCommit: HEAD_1, branch: "feat/demo" }));
  writeEvent(
    ledgerDir,
    "2026-12-18",
    "new-r1.finished.json",
    finished("new-r1", { at: "2026-12-18T10:02:00.000Z", outcome: { status: "reviewed", verdict: "MAJOR" } }),
  );
  // Round 2 matched by headCommit HEAD_2 -> CLEAN
  writeEvent(ledgerDir, "2026-12-18", "new-r2.started.json", started("new-r2", { at: "2026-12-18T10:15:00.000Z", headCommit: HEAD_2, branch: "feat/demo" }));
  writeEvent(
    ledgerDir,
    "2026-12-18",
    "new-r2.finished.json",
    finished("new-r2", { at: "2026-12-18T10:16:00.000Z", outcome: { status: "reviewed", verdict: "CLEAN" } }),
  );
  // Carried commit HEAD_3 from HEAD_2
  writeEvent(ledgerDir, "2026-12-18", "carry-1.carried.json", carried("carry-1", { at: "2026-12-18T10:25:00.000Z" }));

  const prs: GitHubPrRecord[] = [
    {
      repo: "a2f0/agent-tool",
      number: 10,
      url: "https://github.com/a2f0/agent-tool/pull/10",
      state: "MERGED",
      createdAt: "2026-12-10T09:10:00.000Z",
      mergedAt: "2026-12-10T09:30:00.000Z",
      closedAt: "2026-12-10T09:30:00.000Z",
      updatedAt: "2026-12-10T09:30:00.000Z",
      headRefName: "feat/demo",
      headRefOid: HEAD_4,
      commitOids: [HEAD_4],
    },
    {
      repo: "a2f0/agent-tool",
      number: 20,
      url: "https://github.com/a2f0/agent-tool/pull/20",
      state: "MERGED",
      createdAt: "2026-12-18T10:30:00.000Z",
      mergedAt: "2026-12-18T11:00:00.000Z",
      closedAt: "2026-12-18T11:00:00.000Z",
      updatedAt: "2026-12-18T11:00:00.000Z",
      headRefName: "feat/demo",
      headRefOid: HEAD_3,
      commitOids: [HEAD_2, HEAD_3],
    },
  ];

  const loaded = loadReviewLedgers([ledgerDir], Date.parse("2026-12-18T12:00:00.000Z"));
  const { summary } = buildPublicReviewsSummary({
    runs: loaded.runs,
    carried: loaded.carried,
    allowedRepos: ["a2f0/agent-tool"],
    prs,
    generatedAt: "2026-12-18T12:00:00.000Z",
  });

  expect(summary.totals.matchedPrs).toBe(2);
  expect(summary.blockingByRound).toEqual([
    { round: 1, prs: 2, runs: 2, reviewed: 2, blockingRuns: 1, blockingPrs: 1 },
    { round: 2, prs: 1, runs: 1, reviewed: 1, blockingRuns: 0, blockingPrs: 0 },
  ]);
  expect(summary.recentPrs.map(pr => ({ number: pr.number, rounds: pr.rounds, runs: pr.runs, carried: pr.carried, finalVerdict: pr.finalVerdict }))).toEqual([
    { number: 20, rounds: 2, runs: 2, carried: 1, finalVerdict: "CLEAN" },
    { number: 10, rounds: 1, runs: 1, carried: 0, finalVerdict: "CLEAN" },
  ]);
});

test("pullReviewsFromR2 caches incrementally and generateReviewsReport supports R2 pull + summary mirror", async () => {
  const dir = makeTempDir();
  const cacheDir = path.join(dir, "cache");
  const ledgerDir = path.join(dir, "ledger");
  const outPath = path.join(dir, "artifacts", "summary.json");
  const mock = startMockS3("tearleads-reviews-prod");

  mock.objects.set("reviews/v1/events/2026-12-18/r2-1.started.json", JSON.stringify(started("r2-1", { repo: "a2f0/tearleads" })));
  mock.objects.set("reviews/v1/events/2026-12-18/r2-1.finished.json", JSON.stringify(finished("r2-1", { durationMs: 42_000 })));

  const env: NodeJS.ProcessEnv = {
    AGENT_TOOL_REVIEWS_R2_BUCKET: "tearleads-reviews-prod",
    AGENT_TOOL_REVIEWS_R2_ENDPOINT: mock.endpoint,
    AGENT_TOOL_REVIEWS_R2_ACCESS_KEY_ID: "reader-key",
    AGENT_TOOL_REVIEWS_R2_SECRET_ACCESS_KEY: "reader-secret",
  };
  const target = resolveR2PullTarget({ env });
  expect(target).not.toBeNull();

  const firstPull = await pullReviewsFromR2(target!, cacheDir);
  expect(firstPull).toMatchObject({ remoteKeys: 2, cached: 0, downloaded: 2, errors: [] });
  expect(mock.getCount).toBe(2);

  // Second pull downloads 0 objects because both are already cached locally.
  const secondPull = await pullReviewsFromR2(target!, cacheDir);
  expect(secondPull).toMatchObject({ remoteKeys: 2, cached: 2, downloaded: 0, errors: [] });
  expect(mock.getCount).toBe(2);

  const receipt = await generateReviewsReport({
    outPath,
    allowedRepos: ["a2f0/tearleads"],
    r2Only: true,
    skipGithub: true,
    mirrorR2: true,
    cacheDir,
    ledgerDir,
    env,
    now: new Date("2026-12-18T12:00:00.000Z"),
  });
  expect(receipt.totals.runs).toBe(1);
  expect(receipt.mirroredR2Key).toBe("reviews/v1/summary.json");
  expect(mock.objects.has("reviews/v1/summary.json")).toBe(true);
  expect(JSON.parse(readFileSync(outPath, "utf8")).totals.runs).toBe(1);
});

test("inspectReviewSync reports disabled, fresh, and stale unsynced ledger events", () => {
  const dir = makeTempDir();
  const ledgerDir = path.join(dir, "ledger");
  const configPath = path.join(dir, "telemetry.json");
  const env: NodeJS.ProcessEnv = {
    AGENT_TOOL_REVIEWS_DIR: ledgerDir,
    AGENT_TOOL_TELEMETRY_CONFIG: configPath,
  };

  expect(inspectReviewSync(env)).toBeUndefined();

  writeFileSync(
    configPath,
    JSON.stringify({
      schemaVersion: 1,
      reviews: { enabled: true, bucket: "tearleads-reviews-prod", endpoint: "https://example.r2.cloudflarestorage.com" },
    }),
  );
  const eventPath = writeEvent(ledgerDir, "2026-12-16", "run-1.started.json", started("run-1"));
  const nowMs = Date.parse("2026-12-18T12:00:00.000Z");

  // Recent event (1h old) is pending but not stale.
  const oneHourAgo = new Date(nowMs - 3_600_000);
  utimesSync(eventPath, oneHourAgo, oneHourAgo);
  expect(inspectReviewSync(env, nowMs)).toMatchObject({ pending: 1, stale: false, bucket: "tearleads-reviews-prod" });

  // Old event (30h old) is stale.
  const thirtyHoursAgo = new Date(nowMs - 30 * 3_600_000);
  utimesSync(eventPath, thirtyHoursAgo, thirtyHoursAgo);
  expect(inspectReviewSync(env, nowMs)).toMatchObject({ pending: 1, stale: true, oldestAgeHours: 30 });

  // Once listed in matching synced.json, pending drops to 0.
  writeFileSync(
    path.join(ledgerDir, "synced.json"),
    JSON.stringify({
      schemaVersion: 1,
      bucket: "tearleads-reviews-prod",
      endpoint: "https://example.r2.cloudflarestorage.com",
      prefix: "reviews",
      lastSyncedAt: "2026-12-18T11:55:00.000Z",
      keys: { "v1/2026-12-16/run-1.started.json": "2026-12-18T11:55:00.000Z" },
    }),
  );
  expect(inspectReviewSync(env, nowMs)).toMatchObject({ pending: 0, stale: false, oldestAgeHours: null });
});
