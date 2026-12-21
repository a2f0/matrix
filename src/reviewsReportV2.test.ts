import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPublicReviewsSummary } from "../scripts/reports/reviews/aggregate";
import { diffBucket } from "../scripts/reports/reviews/aggregateV2";
import type { GitHubPrRecord } from "../scripts/reports/reviews/githubPrs";
import { loadReviewLedgers } from "../scripts/reports/reviews/ledger";
import { assertPublicSummarySafe, type PublicReviewsSummary } from "../scripts/reports/reviews/schema";

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const HEAD_1 = "1".repeat(40);
const HEAD_2 = "2".repeat(40);
const HEAD_3 = "3".repeat(40);
const NOW = "2026-12-20T12:00:00.000Z";
const REPOS = ["a2f0/agent-tool", "a2f0/tearleads"];

function writeEvent(dir: string, name: string, payload: Record<string, unknown>): void {
  const file = path.join(dir, "v1", String(payload.at).slice(0, 10), name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(payload));
}

interface RunSpec {
  readonly id: string;
  readonly at: string;
  readonly durationMs: number;
  readonly repo?: string;
  readonly reviewer?: string;
  readonly requestedBy?: string | null;
  readonly diffBytes?: number | null;
  readonly head?: string;
  readonly verdict?: string;
  readonly failed?: string;
  readonly attempts?: number;
  readonly usage?: Record<string, number>;
  readonly costUsd?: number;
  readonly source?: "live" | "backfill";
  readonly unfinished?: boolean;
}

function startedPayload(spec: RunSpec, source: "live" | "backfill"): Record<string, unknown> {
  return {
    schemaVersion: 1,
    event: "started",
    id: spec.id,
    at: spec.at,
    source,
    repo: spec.repo ?? "a2f0/tearleads",
    branch: "feat/never-public",
    prNumber: null,
    reviewer: spec.reviewer ?? "codex",
    requestedModel: null,
    effort: "high",
    baseCommit: "0".repeat(40),
    headCommit: spec.head ?? HEAD_1,
    diffBytes: spec.diffBytes === undefined ? 2048 : spec.diffBytes,
    changedFiles: 2,
    timeoutMs: 600_000,
    maxAttempts: 2,
    requestedBy: spec.requestedBy === undefined ? "hermes" : spec.requestedBy,
    agentToolVersion: "0.1.104",
    machineId: "never-public-machine",
  };
}

function writeRun(dir: string, spec: RunSpec): void {
  const source = spec.source ?? "live";
  writeEvent(dir, `${spec.id}.started.json`, startedPayload(spec, source));
  if (spec.unfinished) return;
  const outcome = spec.failed ? { status: "failed", reason: spec.failed } : { status: "reviewed", verdict: spec.verdict ?? "CLEAN" };
  const attempts = Array.from({ length: spec.attempts ?? 1 }, () => ({ durationMs: spec.durationMs, outcome }));
  writeEvent(dir, `${spec.id}.finished.json`, {
    schemaVersion: 1,
    event: "finished",
    id: spec.id,
    at: new Date(Date.parse(spec.at) + spec.durationMs).toISOString(),
    source,
    durationMs: spec.durationMs,
    attempts,
    actualModel: "gpt-5.5",
    outcome,
    ...(spec.usage ? { usage: spec.usage } : {}),
    ...(spec.costUsd === undefined ? {} : { costUsd: spec.costUsd }),
  });
}

function pr(overrides: Partial<GitHubPrRecord>): GitHubPrRecord {
  return {
    repo: "a2f0/tearleads",
    number: 1,
    url: "https://github.com/a2f0/tearleads/pull/1",
    state: "MERGED",
    createdAt: "2026-12-18T09:00:00.000Z",
    mergedAt: "2026-12-18T13:00:00.000Z",
    closedAt: "2026-12-18T13:00:00.000Z",
    updatedAt: "2026-12-18T13:00:00.000Z",
    headRefName: "feat/never-public",
    headRefOid: HEAD_2,
    commitOids: [HEAD_1, HEAD_2],
    ...overrides,
  };
}

function build(specs: readonly RunSpec[], prs: readonly GitHubPrRecord[] = []): PublicReviewsSummary {
  const dir = mkdtempSync(path.join(tmpdir(), "reviews-v2-"));
  directories.push(dir);
  for (const spec of specs) writeRun(dir, spec);
  const loaded = loadReviewLedgers([dir], Date.parse(NOW));
  return buildPublicReviewsSummary({ runs: loaded.runs, carried: loaded.carried, allowedRepos: REPOS, prs, generatedAt: NOW }).summary;
}

test("emits the exact schemaVersion 2 key set in contract order", () => {
  const summary = build([{ id: "a", at: "2026-12-18T10:00:00.000Z", durationMs: 1000 }]);
  expect(summary.schemaVersion).toBe(2);
  expect(Object.keys(summary)).toEqual([
    "schemaVersion",
    "generatedAt",
    "newestEventAt",
    "repositories",
    "agentToolVersionCoverage",
    "totals",
    "groups",
    "daily",
    "failuresByReason",
    "blockingByRound",
    "recentPrs",
    "callerReviewerMatrix",
    "byDiffSize",
    "retryStats",
    "turnaround",
    "byRepository",
    "runRows",
  ]);
  expect(Object.keys(summary.totals).at(-1)).toBe("usage");
  expect(Object.keys(summary.groups[0]!).at(-1)).toBe("usage");
  const text = JSON.stringify(summary);
  expect(text).not.toContain("never-public");
  expect(text).not.toContain(HEAD_1);
});

test("buckets diff sizes at the contract boundaries", () => {
  expect([null, 0, 5120, 5121, 25 * 1024, 100 * 1024, 300 * 1024, 300 * 1024 + 1].map(diffBucket)).toEqual(["unknown", "xs", "xs", "s", "s", "m", "l", "xl"]);
});

test("aggregates usage, caller x reviewer, diff size, retries, repositories and run rows", () => {
  const usage = { inputTokens: 100, outputTokens: 10, cacheReadTokens: 300 };
  const summary = build([
    { id: "a", at: "2026-12-18T10:00:00.000Z", durationMs: 4000, diffBytes: 4096, usage, costUsd: 0.4 },
    { id: "b", at: "2026-12-18T10:30:00.000Z", durationMs: 2000, diffBytes: 2048, verdict: "MAJOR", reviewer: "claude", requestedBy: null, usage },
    { id: "c", at: "2026-12-19T10:00:00.000Z", durationMs: 9000, diffBytes: 400_000, failed: "timeout", attempts: 2 },
    { id: "d", at: "2026-12-19T11:00:00.000Z", durationMs: 1000, diffBytes: null, attempts: 2, repo: "a2f0/agent-tool", source: "backfill" },
    { id: "e", at: "2026-12-20T11:59:00.000Z", durationMs: 1000, unfinished: true },
  ]);

  expect(summary.totals.usage).toEqual({ runsWithUsage: 2, inputTokens: 200, outputTokens: 20, cacheReadTokens: 600, cacheCreationTokens: 0 });
  expect(summary.callerReviewerMatrix.map(c => [c.requestedBy, c.reviewer, c.runs, c.reviewed, c.blocking, c.failed])).toEqual([
    ["hermes", "codex", 4, 2, 0, 1],
    ["unknown", "claude", 1, 1, 1, 0],
  ]);
  const xs = summary.byDiffSize.find(b => b.bucket === "xs")!;
  expect(summary.byDiffSize.map(b => b.bucket)).toEqual(["xs", "s", "m", "l", "xl", "unknown"]);
  expect(xs).toMatchObject({ runs: 3, reviewed: 2, blocking: 1, p50DurationMs: 2000, p90DurationMs: 4000, msPerKib: 1000, usdPerKib: 0.1 });
  expect(summary.byDiffSize.find(b => b.bucket === "unknown")!.usdPerKib).toBeNull();
  expect(summary.retryStats).toEqual({ runsWithAttempts: 4, multiAttemptRuns: 2, recoveredRuns: 1, totalAttempts: 6 });
  expect(summary.byRepository.map(r => [r.repo, r.runs, r.liveRuns, r.backfillRuns, r.failed])).toEqual([
    ["a2f0/tearleads", 4, 4, 0, 1],
    ["a2f0/agent-tool", 1, 0, 1, 0],
  ]);
  expect(summary.repositories).toEqual(["a2f0/agent-tool", "a2f0/tearleads"]);
  expect(summary.runRows).toEqual([
    ["2026-12-18", 1, "claude", "high", "live", "blocking", 2000, "unknown", "xs"],
    ["2026-12-18", 1, "codex", "high", "live", "reviewed", 4000, "hermes", "xs"],
    ["2026-12-19", 1, "codex", "high", "live", "failed", 9000, "hermes", "xl"],
    ["2026-12-19", 0, "codex", "high", "backfill", "reviewed", 1000, "hermes", "unknown"],
    ["2026-12-20", 1, "codex", "high", "live", "inProgress", null, "hermes", "xs"],
  ]);
});

test("computes rounds per caller pair and turnaround for merged non-blocking PRs", () => {
  const summary = build(
    [
      { id: "r1", at: "2026-12-18T10:00:00.000Z", durationMs: 600_000, verdict: "MAJOR" },
      { id: "r2", at: "2026-12-18T11:00:00.000Z", durationMs: 600_000, head: HEAD_2 },
      { id: "r3", at: "2026-12-18T10:00:00.000Z", durationMs: 600_000, head: HEAD_3, repo: "a2f0/agent-tool" },
    ],
    [
      pr({}),
      pr({
        repo: "a2f0/agent-tool",
        number: 7,
        url: "https://github.com/a2f0/agent-tool/pull/7",
        headRefOid: HEAD_3,
        commitOids: [HEAD_3],
        mergedAt: null,
        state: "OPEN",
      }),
    ],
  );
  expect(summary.callerReviewerMatrix).toEqual([{ requestedBy: "hermes", reviewer: "codex", runs: 3, reviewed: 3, blocking: 1, failed: 0, medianRounds: 1.5 }]);
  // First run 10:00 to last clean finish 11:10; 20 review minutes over a 4 h lifetime.
  expect(summary.turnaround).toEqual({ prs: 1, p50FirstReviewToCleanMs: 4_200_000, p90FirstReviewToCleanMs: 4_200_000, medianReviewShareOfLifetime: 0.0833 });
  expect(summary.byRepository.map(r => [r.repo, r.prs])).toEqual([
    ["a2f0/tearleads", 1],
    ["a2f0/agent-tool", 1],
  ]);
});

test("assertPublicSummarySafe rejects malformed v2 sections", () => {
  const summary = build([{ id: "a", at: "2026-12-18T10:00:00.000Z", durationMs: 1000 }]);
  const allowed = new Set(REPOS);
  expect(() => assertPublicSummarySafe(summary, allowed)).not.toThrow();
  const badRow = { ...summary, runRows: [["2026-12-18", 5, "codex", "high", "live", "reviewed", 1, "hermes", "xs"]] } as unknown as PublicReviewsSummary;
  expect(() => assertPublicSummarySafe(badRow, allowed)).toThrow(/repoIndex/);
  const shortRow = { ...summary, runRows: [["2026-12-18", 0]] } as unknown as PublicReviewsSummary;
  expect(() => assertPublicSummarySafe(shortRow, allowed)).toThrow(/9-element/);
  const leakedRepo = { ...summary, byRepository: [{ ...summary.byRepository[0]!, repo: "a2f0/private" }] };
  expect(() => assertPublicSummarySafe(leakedRepo, allowed)).toThrow(/Unlisted repository/);
  const extraUsage = { ...summary, totals: { ...summary.totals, usage: { ...summary.totals.usage, costUsd: 1 } } };
  expect(() => assertPublicSummarySafe(extraUsage, allowed)).toThrow(/Forbidden field/);
  const missingBucket = { ...summary, byDiffSize: summary.byDiffSize.slice(1) };
  expect(() => assertPublicSummarySafe(missingBucket, allowed)).toThrow(/every bucket/);
  const nanTurnaround = { ...summary, turnaround: { ...summary.turnaround, p50FirstReviewToCleanMs: Number.NaN } };
  expect(() => assertPublicSummarySafe(nanTurnaround, allowed)).toThrow(/finite non-negative/);
});

test("maps unrecognized callers to unknown and drops malformed usage counts", () => {
  const summary = build([
    { id: "a", at: "2026-12-18T10:00:00.000Z", durationMs: 1000, requestedBy: "evil", usage: { inputTokens: -5, outputTokens: 1.5, cacheReadTokens: 7 } },
  ]);
  expect(summary.callerReviewerMatrix.map(c => c.requestedBy)).toEqual(["unknown"]);
  expect(summary.runRows[0]![7]).toBe("unknown");
  expect(summary.totals.usage).toEqual({ runsWithUsage: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 7, cacheCreationTokens: 0 });
});
