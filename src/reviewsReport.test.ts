import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPublicReviewsSummary } from "../scripts/reports/reviews/aggregate";
import { fetchRepoPrsViaGh, type GitHubPrRecord } from "../scripts/reports/reviews/githubPrs";
import { loadReviewLedgers } from "../scripts/reports/reviews/ledger";
import { pullReviewsFromR2 } from "../scripts/reports/reviews/r2Pull";
import { defaultReviewsSummaryPath, generateReviewsReport, run as runReportCli } from "../scripts/reports/reviews/report";
import { assertPublicSummarySafe } from "../scripts/reports/reviews/schema";
import { resolveR2PullTarget, scopedCacheDir } from "../scripts/reports/shared/r2";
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

function listBucketXml(bucket: string, keyPrefix: string, objects: Map<string, string>, token: string | null, pageSize: number): Response {
  const matched = [...objects.keys()].filter(k => k.startsWith(keyPrefix)).sort();
  const start = token ? Number(token) : 0;
  const slice = matched.slice(start, start + pageSize);
  const isTruncated = start + slice.length < matched.length;
  const nextTag = isTruncated ? `<NextContinuationToken>${start + slice.length}</NextContinuationToken>` : "";
  const items = slice.map(k => `<Contents><Key>${escapeXml(k)}</Key><Size>${objects.get(k)!.length}</Size></Contents>`).join("");
  const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${escapeXml(bucket)}</Name><Prefix>${escapeXml(keyPrefix)}</Prefix><KeyCount>${slice.length}</KeyCount><IsTruncated>${isTruncated ? "true" : "false"}</IsTruncated>${nextTag}${items}</ListBucketResult>`;
  return new Response(xml, { status: 200, headers: { "Content-Type": "application/xml" } });
}

function getObjectResponse(key: string, objects: Map<string, string>, failGetKeys: ReadonlySet<string>): Response {
  if (failGetKeys.has(key)) return new Response("InternalError", { status: 500 });
  const body = objects.get(key);
  return body === undefined ? new Response("NoSuchKey", { status: 404 }) : new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
}

function startMockS3(bucket: string, failGetKeys: ReadonlySet<string> = new Set(), pageSize = 1000) {
  const objects = new Map<string, string>();
  let getCount = 0;
  let listCount = 0;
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
      if (url.searchParams.get("list-type") === "2") {
        listCount += 1;
        return listBucketXml(bucket, url.searchParams.get("prefix") ?? "", objects, url.searchParams.get("continuation-token"), pageSize);
      }
      getCount += 1;
      return getObjectResponse(key, objects, failGetKeys);
    },
  });
  servers.push(server);
  return {
    endpoint: `http://127.0.0.1:${server.port}`,
    objects,
    get getCount() {
      return getCount;
    },
    get listCount() {
      return listCount;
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

test("accepts SUGGESTION verdicts, sanitizes unknown failure reasons, and enforces closed reason set", () => {
  const ledgerDir = makeTempDir();
  writeEvent(ledgerDir, "2026-12-18", "sug-1.started.json", started("sug-1"));
  writeEvent(ledgerDir, "2026-12-18", "sug-1.finished.json", finished("sug-1", { outcome: { status: "reviewed", verdict: "SUGGESTION" } }));
  writeEvent(ledgerDir, "2026-12-18", "fail-1.started.json", started("fail-1", { headCommit: HEAD_2 }));
  writeEvent(ledgerDir, "2026-12-18", "fail-1.finished.json", finished("fail-1", { outcome: { status: "failed", reason: "leaked-custom-error-text" } }));

  const loaded = loadReviewLedgers([ledgerDir], Date.parse("2026-12-18T12:00:00.000Z"));
  const { summary } = buildPublicReviewsSummary({
    runs: loaded.runs,
    carried: [],
    allowedRepos: ["a2f0/agent-tool"],
    prs: [],
    generatedAt: "2026-12-18T12:00:00.000Z",
  });
  expect(summary.totals.reviewed).toBe(1);
  expect(summary.totals.abandoned).toBe(0);
  expect(summary.totals.failed).toBe(1);
  expect(summary.failuresByReason).toEqual({ internal: 1 });
  expect(() => assertPublicSummarySafe({ ...summary, failuresByReason: { "arbitrary-text": 1 } }, new Set(["a2f0/agent-tool"]))).toThrow(
    /Unknown failure reason/,
  );
});

test("fetchRepoPrsViaGh paginates PRs and commits under GraphQL first:100 limit and excludes private repos", async () => {
  const queries: string[] = [];
  const publicResult = await fetchRepoPrsViaGh("a2f0/agent-tool", "2026-12-01T00:00:00.000Z", query => {
    queries.push(query);
    expect(query).not.toContain("first: 250");
    if (query.includes("pullRequest(number: 5)")) {
      return {
        repository: {
          pullRequest: {
            commits: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ commit: { oid: HEAD_2 } }] },
          },
        },
      };
    }
    if (query.includes('after: "pr-page-2"')) {
      return {
        repository: {
          isPrivate: false,
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                number: 4,
                url: "https://github.com/a2f0/agent-tool/pull/4",
                state: "MERGED",
                createdAt: "2026-12-10T00:00:00.000Z",
                mergedAt: "2026-12-10T01:00:00.000Z",
                closedAt: "2026-12-10T01:00:00.000Z",
                updatedAt: "2026-12-10T01:00:00.000Z",
                headRefName: "feat/four",
                headRefOid: HEAD_4,
                commits: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ commit: { oid: HEAD_4 } }] },
              },
            ],
          },
        },
      };
    }
    return {
      repository: {
        isPrivate: false,
        pullRequests: {
          pageInfo: { hasNextPage: true, endCursor: "pr-page-2" },
          nodes: [
            {
              number: 5,
              url: "https://github.com/a2f0/agent-tool/pull/5",
              state: "MERGED",
              createdAt: "2026-12-18T00:00:00.000Z",
              mergedAt: "2026-12-18T01:00:00.000Z",
              closedAt: "2026-12-18T01:00:00.000Z",
              updatedAt: "2026-12-18T01:00:00.000Z",
              headRefName: "feat/five",
              headRefOid: HEAD_3,
              commits: { pageInfo: { hasNextPage: true, endCursor: "c-2" }, nodes: [{ commit: { oid: HEAD_1 } }] },
            },
          ],
        },
      },
    };
  });

  expect(publicResult.isPrivate).toBe(false);
  expect(publicResult.prs.map(pr => pr.number)).toEqual([5, 4]);
  expect(publicResult.prs[0]!.commitOids).toEqual([HEAD_1, HEAD_2, HEAD_3]);
  expect(queries).toHaveLength(3);

  const privateResult = await fetchRepoPrsViaGh("a2f0/secret", "2026-12-01T00:00:00.000Z", () => ({
    repository: { isPrivate: true, pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } },
  }));
  expect(privateResult).toEqual({ isPrivate: true, prs: [] });
});

test("generateReviewsReport enforces GitHub public visibility, fails on R2 download errors, isolates cache per target, and honors MATRIX_ARTIFACTS_DIR", async () => {
  const dir = makeTempDir();
  const ledgerDir = path.join(dir, "ledger");
  const outPath = path.join(dir, "out", "summary.json");
  writeEvent(ledgerDir, "2026-12-18", "pub.started.json", started("pub", { repo: "a2f0/agent-tool" }));
  writeEvent(ledgerDir, "2026-12-18", "pub.finished.json", finished("pub"));
  writeEvent(ledgerDir, "2026-12-18", "priv.started.json", started("priv", { repo: "a2f0/accidentally-private", headCommit: HEAD_4 }));
  writeEvent(ledgerDir, "2026-12-18", "priv.finished.json", finished("priv"));

  const receipt = await generateReviewsReport({
    outPath,
    allowedRepos: ["a2f0/agent-tool", "a2f0/accidentally-private"],
    localOnly: true,
    ledgerDir,
    fetchRepoPrs: repo =>
      repo === "a2f0/accidentally-private"
        ? { isPrivate: true, prs: [] }
        : {
            isPrivate: false,
            prs: [
              {
                repo,
                number: 99,
                url: `https://github.com/${repo}/pull/99`,
                state: "MERGED",
                createdAt: "2026-12-18T09:50:00.000Z",
                mergedAt: "2026-12-18T10:30:00.000Z",
                closedAt: "2026-12-18T10:30:00.000Z",
                updatedAt: "2026-12-18T10:30:00.000Z",
                headRefName: "feat/demo",
                headRefOid: HEAD_1,
                commitOids: [HEAD_1],
              },
            ],
          },
    now: new Date("2026-12-18T12:00:00.000Z"),
  });
  expect(receipt.repositories).toEqual(["a2f0/agent-tool"]);
  expect(receipt.totals.matchedPrs).toBe(1);
  expect(receipt.droppedRuns).toBe(1);

  expect(() => resolveR2PullTarget({ env: {}, envFile: path.join(dir, "missing.env") })).toThrow(/R2 env file not found/);

  const failKey = "reviews/v1/events/2026-12-18/fail-get.started.json";
  const flakyMock = startMockS3("tearleads-reviews-prod", new Set([failKey]));
  flakyMock.objects.set(failKey, JSON.stringify(started("fail-get")));
  const brokenOut = path.join(dir, "out", "broken.json");
  await expect(
    generateReviewsReport({
      outPath: brokenOut,
      allowedRepos: ["a2f0/agent-tool"],
      r2Only: true,
      skipGithub: true,
      cacheDir: path.join(dir, "cache"),
      ledgerDir,
      env: {
        AGENT_TOOL_REVIEWS_R2_BUCKET: "tearleads-reviews-prod",
        AGENT_TOOL_REVIEWS_R2_ENDPOINT: flakyMock.endpoint,
        AGENT_TOOL_REVIEWS_R2_ACCESS_KEY_ID: "k",
        AGENT_TOOL_REVIEWS_R2_SECRET_ACCESS_KEY: "s",
      },
    }),
  ).rejects.toThrow(/R2 download failure/);
  expect(existsSync(brokenOut)).toBe(false);

  const dirA = scopedCacheDir(path.join(dir, "c"), {
    bucket: "b1",
    endpoint: "https://e",
    region: "auto",
    prefix: "p1",
    accessKeyId: "k",
    secretAccessKey: "s",
  });
  const dirB = scopedCacheDir(path.join(dir, "c"), {
    bucket: "b1",
    endpoint: "https://e",
    region: "auto",
    prefix: "p2",
    accessKeyId: "k",
    secretAccessKey: "s",
  });
  expect(dirA).not.toBe(dirB);
  expect(defaultReviewsSummaryPath({ MATRIX_ARTIFACTS_DIR: "/tmp/custom-artifacts" })).toBe("/tmp/custom-artifacts/reviews/summary.json");

  const lockedLedger = path.join(dir, "locked");
  mkdirSync(path.join(lockedLedger, "v1"), { recursive: true });
  chmodSync(path.join(lockedLedger, "v1"), 0o000);
  const cfg = path.join(dir, "locked-telemetry.json");
  writeFileSync(cfg, JSON.stringify({ schemaVersion: 1, reviews: { enabled: true, bucket: "b", endpoint: "https://e.example" } }));
  try {
    const syncState = inspectReviewSync({ AGENT_TOOL_REVIEWS_DIR: lockedLedger, AGENT_TOOL_TELEMETRY_CONFIG: cfg });
    expect(syncState?.error).toBeDefined();
  } finally {
    chmodSync(path.join(lockedLedger, "v1"), 0o700);
  }
});

test("resolveR2PullTarget fails closed on broken/incomplete R2 config, honors explicit --r2-env-file precedence and empty prefix, and pullReviewsFromR2 paginates", async () => {
  const dir = makeTempDir();
  // Malformed telemetry.json throws instead of silently falling back to local-only.
  const badTelemetry = path.join(dir, "bad.json");
  writeFileSync(badTelemetry, "{broken");
  expect(() => resolveR2PullTarget({ env: { AGENT_TOOL_TELEMETRY_CONFIG: badTelemetry } })).toThrow(/malformed JSON/);

  // Enabled telemetry.json without credentials throws instead of silently returning null.
  const incompleteTelemetry = path.join(dir, "incomplete.json");
  writeFileSync(incompleteTelemetry, JSON.stringify({ schemaVersion: 1, reviews: { enabled: true, bucket: "b", endpoint: "https://e.example" } }));
  expect(() => resolveR2PullTarget({ env: { AGENT_TOOL_TELEMETRY_CONFIG: incompleteTelemetry } })).toThrow(/Incomplete R2/);

  // Explicit --r2-env-file wins over ambient env credentials, and explicit empty prefix "" is preserved.
  const envFile = path.join(dir, "reader.env");
  writeFileSync(envFile, "AGENT_TOOL_REVIEWS_R2_ACCESS_KEY_ID=reader-from-file\nAGENT_TOOL_REVIEWS_R2_SECRET_ACCESS_KEY=secret-from-file\n");
  const emptyPrefixTelemetry = path.join(dir, "empty-prefix.json");
  writeFileSync(
    emptyPrefixTelemetry,
    JSON.stringify({
      schemaVersion: 1,
      reviews: { enabled: true, bucket: "example-bucket", endpoint: "https://e.example", prefix: "" },
    }),
  );
  const resolved = resolveR2PullTarget({
    env: {
      AGENT_TOOL_TELEMETRY_CONFIG: emptyPrefixTelemetry,
      AGENT_TOOL_REVIEWS_R2_ACCESS_KEY_ID: "ambient-writer",
      AGENT_TOOL_REVIEWS_R2_SECRET_ACCESS_KEY: "ambient-secret",
    },
    envFile,
  });
  expect(resolved).toMatchObject({
    bucket: "example-bucket",
    prefix: "",
    accessKeyId: "reader-from-file",
    secretAccessKey: "secret-from-file",
  });

  // Paginated S3 listing pulls all pages and rejects corrupt JSON payloads before caching.
  const pagedMock = startMockS3("example-bucket", new Set(), 1);
  pagedMock.objects.set("v1/events/2026-12-18/a.started.json", JSON.stringify(started("a")));
  pagedMock.objects.set("v1/events/2026-12-18/a.finished.json", JSON.stringify(finished("a", { durationMs: 30_000 })));
  const pullRes = await pullReviewsFromR2(
    {
      bucket: "example-bucket",
      endpoint: pagedMock.endpoint,
      region: "auto",
      prefix: "",
      accessKeyId: "k",
      secretAccessKey: "s",
    },
    path.join(dir, "paged-cache"),
  );
  expect(pagedMock.listCount).toBe(2);
  expect(pullRes).toMatchObject({ remoteKeys: 2, downloaded: 2, errors: [] });
});

test("computes live-only duration percentiles, daily aggregates, and rejects unsafe model/version strings", () => {
  const ledgerDir = makeTempDir();
  writeEvent(ledgerDir, "2026-12-17", "r1.started.json", started("r1", { at: "2026-12-17T10:00:00.000Z", source: "live" }));
  writeEvent(ledgerDir, "2026-12-17", "r1.finished.json", finished("r1", { at: "2026-12-17T10:01:00.000Z", source: "live", durationMs: 10_000 }));
  writeEvent(ledgerDir, "2026-12-18", "r2.started.json", started("r2", { at: "2026-12-18T10:00:00.000Z", source: "live", headCommit: HEAD_2 }));
  writeEvent(ledgerDir, "2026-12-18", "r2.finished.json", finished("r2", { at: "2026-12-18T10:02:00.000Z", source: "live", durationMs: 50_000 }));
  writeEvent(ledgerDir, "2026-12-18", "bf.started.json", started("bf", { at: "2026-12-18T11:00:00.000Z", source: "backfill", headCommit: HEAD_3 }));
  writeEvent(ledgerDir, "2026-12-18", "bf.finished.json", finished("bf", { at: "2026-12-18T11:10:00.000Z", source: "backfill", durationMs: 999_000 }));

  const loaded = loadReviewLedgers([ledgerDir], Date.parse("2026-12-18T12:00:00.000Z"));
  const { summary } = buildPublicReviewsSummary({
    runs: loaded.runs,
    carried: [],
    allowedRepos: ["a2f0/agent-tool"],
    prs: [],
    generatedAt: "2026-12-18T12:00:00.000Z",
  });
  expect(summary.groups[0]).toMatchObject({
    runs: 3,
    liveRuns: 2,
    backfillRuns: 1,
    durationCount: 2,
    p50DurationMs: 10_000,
    p90DurationMs: 50_000,
    maxDurationMs: 50_000,
  });
  expect(summary.daily).toEqual([
    { date: "2026-12-17", runs: 1, liveRuns: 1, backfillRuns: 0, reviewed: 1, blocking: 0, failed: 0, abandoned: 0 },
    { date: "2026-12-18", runs: 2, liveRuns: 1, backfillRuns: 1, reviewed: 2, blocking: 0, failed: 0, abandoned: 0 },
  ]);
  expect(() => assertPublicSummarySafe({ ...summary, groups: [{ ...summary.groups[0]!, model: "bad\nmodel" }] }, new Set(["a2f0/agent-tool"]))).toThrow(
    /Unsafe model identifier/,
  );
  expect(() =>
    assertPublicSummarySafe(
      { ...summary, agentToolVersionCoverage: { liveRuns: 1, liveWithVersion: 1, versions: { "bad version!": 1 } } },
      new Set(["a2f0/agent-tool"]),
    ),
  ).toThrow(/Unsafe agentToolVersion/);
});

test("preserves real bracketed/parenthesized models, sanitizes unsafe ledger model/version strings, and enforces CLI guards", async () => {
  const dir = makeTempDir();
  const ledgerDir = path.join(dir, "ledger");
  writeEvent(ledgerDir, "2026-12-18", "m1.started.json", started("m1", { agentToolVersion: "0.1.104" }));
  writeEvent(ledgerDir, "2026-12-18", "m1.finished.json", finished("m1", { actualModel: "claude-opus-5-5[1m]" }));
  writeEvent(ledgerDir, "2026-12-18", "m2.started.json", started("m2", { headCommit: HEAD_2, agentToolVersion: "bad version!\n" }));
  writeEvent(ledgerDir, "2026-12-18", "m2.finished.json", finished("m2", { actualModel: "Gemini 3 Pro (High)" }));
  writeEvent(ledgerDir, "2026-12-18", "m3.started.json", started("m3", { headCommit: HEAD_3 }));
  writeEvent(ledgerDir, "2026-12-18", "m3.finished.json", finished("m3", { actualModel: "unsafe<script>" }));

  const loaded = loadReviewLedgers([ledgerDir], Date.parse("2026-12-18T12:00:00.000Z"));
  const { summary } = buildPublicReviewsSummary({
    runs: loaded.runs,
    carried: [],
    allowedRepos: ["a2f0/agent-tool"],
    prs: [],
    generatedAt: "2026-12-18T12:00:00.000Z",
  });
  expect(summary.groups.map(g => g.model).sort()).toEqual(["Gemini 3 Pro (High)", "claude-opus-5-5[1m]", null]);
  expect(summary.agentToolVersionCoverage).toEqual({ liveRuns: 3, liveWithVersion: 2, versions: { "0.1.104": 2 } });

  // Empty ledger refuses to overwrite summary.json.
  const emptyDir = makeTempDir();
  await expect(
    generateReviewsReport({
      outPath: path.join(dir, "empty-out.json"),
      allowedRepos: ["a2f0/agent-tool"],
      localOnly: true,
      skipGithub: true,
      ledgerDir: emptyDir,
    }),
  ).rejects.toThrow(/no review ledger events/);

  // Explicit --r2-env-file with standard AGENT_TOOL_REVIEWS_R2_* wins even if telemetry.json uses custom env names.
  const customCfg = path.join(dir, "custom-telemetry.json");
  writeFileSync(
    customCfg,
    JSON.stringify({
      schemaVersion: 1,
      reviews: {
        enabled: true,
        bucket: "example-bucket",
        endpoint: "https://e.example",
        credentials: { accessKeyIdEnv: "AGENT_TOOL_REVIEWS_WRITER_ID", secretAccessKeyEnv: "AGENT_TOOL_REVIEWS_WRITER_SECRET" },
      },
    }),
  );
  const readerEnv = path.join(dir, "std-reader.env");
  writeFileSync(readerEnv, "AGENT_TOOL_REVIEWS_R2_ACCESS_KEY_ID=std-reader\nAGENT_TOOL_REVIEWS_R2_SECRET_ACCESS_KEY=std-secret\n");
  expect(resolveR2PullTarget({ env: { AGENT_TOOL_TELEMETRY_CONFIG: customCfg }, envFile: readerEnv })).toMatchObject({
    accessKeyId: "std-reader",
    secretAccessKey: "std-secret",
  });

  // Malformed telemetry.json surfaces as an error state in inspectReviewSync instead of silently returning undefined.
  const brokenCfg = path.join(dir, "broken.json");
  writeFileSync(brokenCfg, "{bad json");
  expect(inspectReviewSync({ AGENT_TOOL_TELEMETRY_CONFIG: brokenCfg })?.error).toBeDefined();

  // CLI rejects unsafe flag combinations cleanly with exit code 1.
  expect(await runReportCli(["--skip-github"])).toBe(1);
  expect(await runReportCli(["--skip-github", "--out", path.join(dir, "x.json"), "--mirror-r2"])).toBe(1);
  expect(await runReportCli(["--local-only", "--r2-only"])).toBe(1);
});

test("generateReviewsReport fetches GitHub PRs across repositories concurrently while preserving sorted repository order", async () => {
  const dir = makeTempDir();
  const ledgerDir = path.join(dir, "ledger");
  for (const [id, repo, head] of [
    ["11111111-1111-4111-8111-111111111111", "a2f0/zeta", HEAD_1],
    ["22222222-2222-4222-8222-222222222222", "a2f0/alpha", HEAD_2],
    ["33333333-3333-4333-8333-333333333333", "a2f0/mid", HEAD_3],
  ] as const) {
    writeEvent(ledgerDir, "2026-12-20", `${id}-started.json`, {
      schemaVersion: 1,
      id,
      event: "started",
      at: "2026-12-20T10:00:00.000Z",
      source: "live",
      repo,
      branch: "feat/demo",
      prNumber: null,
      reviewer: "claude",
      requestedModel: null,
      effort: "xhigh",
      effortSource: "default",
      baseCommit: BASE_OID,
      headCommit: head,
      diffBytes: 100,
      changedFiles: 1,
      timeoutMs: 600000,
      maxAttempts: 2,
      requestedBy: "agy",
      agentToolVersion: "0.1.109",
      machineId: "machine-1",
    });
    writeEvent(ledgerDir, "2026-12-20", `${id}-finished.json`, {
      schemaVersion: 1,
      id,
      event: "finished",
      at: "2026-12-20T10:01:00.000Z",
      source: "live",
      durationMs: 60000,
      attempts: [{ durationMs: 60000, outcome: { status: "reviewed", verdict: "CLEAN" } }],
      actualModel: "claude-opus-5-6",
      outcome: { status: "reviewed", verdict: "CLEAN" },
    });
  }

  let inFlight = 0;
  let maxInFlight = 0;
  const outPath = path.join(dir, "summary.json");
  const receipt = await generateReviewsReport({
    outPath,
    allowedRepos: ["a2f0/zeta", "a2f0/alpha", "a2f0/mid"],
    localOnly: true,
    ledgerDir,
    fetchRepoPrs: async repo => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Bun.sleep(repo === "a2f0/alpha" ? 30 : 10);
      inFlight -= 1;
      return { isPrivate: false, prs: [] };
    },
  });
  expect(maxInFlight).toBeGreaterThan(1);
  expect(receipt.repositories).toEqual(["a2f0/alpha", "a2f0/mid", "a2f0/zeta"]);
});
