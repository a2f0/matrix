export const PUBLIC_REVIEWS_SCHEMA_VERSION = 2 as const;

export type ReviewerName = "agy" | "claude" | "codex" | "opencode";
export type ReviewEffort = "low" | "medium" | "high" | "xhigh" | "max";
export type ReviewVerdict = "CLEAN" | "SUGGESTION" | "MINOR" | "MAJOR" | "BLOCKER";
export type PrState = "OPEN" | "MERGED" | "CLOSED";
/** Agent harness that requested a review (`requestedBy`), or `unknown` when the ledger has none. */
export type ReviewCaller = "agy" | "claude" | "codex" | "opencode" | "hermes" | "omp" | "unknown";

export const REVIEWERS: ReadonlySet<string> = new Set(["agy", "claude", "codex", "opencode"]);
export const EFFORTS: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh", "max"]);
export const VERDICTS: ReadonlySet<string> = new Set(["CLEAN", "SUGGESTION", "MINOR", "MAJOR", "BLOCKER"]);
/** Callers recorded by agent-tool's ledger `requestedBy` (its `REVIEW_CALLERS`). */
export const LEDGER_CALLERS: ReadonlySet<string> = new Set(["agy", "claude", "codex", "opencode", "hermes", "omp"]);
export const KNOWN_FAILURE_REASONS: ReadonlySet<string> = new Set([
  "timeout",
  "quota",
  "auth",
  "service-error",
  "invalid-request",
  "context-limit",
  "output-limit",
  "reviewer-unavailable",
  "degenerate-output",
  "interrupted",
  "head-moved",
  "reviewer-exit",
  "internal",
]);

export interface PublicAgentToolVersionCoverage {
  readonly liveRuns: number;
  readonly liveWithVersion: number;
  readonly versions: Readonly<Record<string, number>>;
}

export interface PublicReviewTotals {
  readonly runs: number;
  readonly liveRuns: number;
  readonly backfillRuns: number;
  readonly reviewed: number;
  readonly blocking: number;
  readonly failed: number;
  readonly abandoned: number;
  readonly inProgress: number;
  readonly carried: number;
  readonly matchedPrs: number;
  readonly totalCostUsd: number | null;
  readonly usage: PublicUsageTotals;
}

export interface PublicReviewGroup {
  readonly reviewer: ReviewerName;
  readonly model: string | null;
  readonly effort: ReviewEffort;
  readonly runs: number;
  readonly liveRuns: number;
  readonly backfillRuns: number;
  readonly reviewed: number;
  readonly blocking: number;
  readonly failed: number;
  readonly abandoned: number;
  readonly p50DurationMs: number | null;
  readonly p90DurationMs: number | null;
  readonly maxDurationMs: number | null;
  readonly durationCount: number;
  readonly totalCostUsd: number | null;
  readonly usage: PublicUsageTotals;
}

export interface PublicReviewDay {
  readonly date: string;
  readonly runs: number;
  readonly liveRuns: number;
  readonly backfillRuns: number;
  readonly reviewed: number;
  readonly blocking: number;
  readonly failed: number;
  readonly abandoned: number;
}

export interface PublicRoundBucket {
  readonly round: number;
  readonly prs: number;
  readonly runs: number;
  readonly reviewed: number;
  readonly blockingRuns: number;
  readonly blockingPrs: number;
}

export interface PublicReviewedPr {
  readonly repo: string;
  readonly number: number;
  readonly url: string;
  readonly state: PrState;
  readonly createdAt: string;
  readonly mergedAt: string | null;
  readonly rounds: number;
  readonly runs: number;
  readonly carried: number;
  readonly finalVerdict: ReviewVerdict | null;
  readonly reviewers: readonly ReviewerName[];
  readonly hasBackfill: boolean;
  readonly lastReviewedAt: string;
}

export interface PublicReviewsSummary extends PublicV2Sections {
  readonly schemaVersion: typeof PUBLIC_REVIEWS_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly newestEventAt: string | null;
  readonly repositories: readonly string[];
  readonly agentToolVersionCoverage: PublicAgentToolVersionCoverage;
  readonly totals: PublicReviewTotals;
  readonly groups: readonly PublicReviewGroup[];
  readonly daily: readonly PublicReviewDay[];
  readonly failuresByReason: Readonly<Record<string, number>>;
  readonly blockingByRound: readonly PublicRoundBucket[];
  readonly recentPrs: readonly PublicReviewedPr[];
}

const TOP_KEYS = new Set([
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
const COVERAGE_KEYS = new Set(["liveRuns", "liveWithVersion", "versions"]);
const TOTALS_KEYS = new Set([
  "runs",
  "liveRuns",
  "backfillRuns",
  "reviewed",
  "blocking",
  "failed",
  "abandoned",
  "inProgress",
  "carried",
  "matchedPrs",
  "totalCostUsd",
  "usage",
]);
const GROUP_KEYS = new Set([
  "reviewer",
  "model",
  "effort",
  "runs",
  "liveRuns",
  "backfillRuns",
  "reviewed",
  "blocking",
  "failed",
  "abandoned",
  "p50DurationMs",
  "p90DurationMs",
  "maxDurationMs",
  "durationCount",
  "totalCostUsd",
  "usage",
]);
const DAY_KEYS = new Set(["date", "runs", "liveRuns", "backfillRuns", "reviewed", "blocking", "failed", "abandoned"]);
const ROUND_KEYS = new Set(["round", "prs", "runs", "reviewed", "blockingRuns", "blockingPrs"]);
const PR_KEYS = new Set([
  "repo",
  "number",
  "url",
  "state",
  "createdAt",
  "mergedAt",
  "rounds",
  "runs",
  "carried",
  "finalVerdict",
  "reviewers",
  "hasBackfill",
  "lastReviewedAt",
]);

function assertExactKeys(value: unknown, allowed: ReadonlySet<string>, label: string): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Public summary ${label} must be an object.`);
  }
  const keys = Object.keys(value);
  for (const key of keys) {
    if (!allowed.has(key)) throw new Error(`Forbidden field '${label}.${key}' in public summary.`);
  }
  for (const key of allowed) {
    if (!Object.hasOwn(value, key)) throw new Error(`Missing required field '${label}.${key}' in public summary.`);
  }
}

function assertAllowedPr(pr: PublicReviewedPr, allowedRepos: ReadonlySet<string>): void {
  assertExactKeys(pr, PR_KEYS, "recentPrs[]");
  if (!allowedRepos.has(pr.repo)) throw new Error(`Unlisted repository '${pr.repo}' in public summary recentPrs.`);
  const expectedPrefix = `https://github.com/${pr.repo}/pull/`;
  if (!pr.url.startsWith(expectedPrefix)) throw new Error(`Unexpected PR URL '${pr.url}' for ${pr.repo}.`);
}

export const MODEL_PATTERN = /^[A-Za-z0-9._:/()[\] -]{1,120}$/;
export const VERSION_PATTERN = /^[0-9A-Za-z._+-]{1,64}$/;

function assertAllowedFailureReasons(failuresByReason: Readonly<Record<string, number>>): void {
  for (const reason of Object.keys(failuresByReason)) {
    if (!KNOWN_FAILURE_REASONS.has(reason)) {
      throw new Error(`Unknown failure reason '${reason}' in public summary failuresByReason.`);
    }
  }
}

function assertAllowedModelAndVersions(summary: PublicReviewsSummary): void {
  for (const version of Object.keys(summary.agentToolVersionCoverage.versions)) {
    if (!VERSION_PATTERN.test(version)) {
      throw new Error(`Unsafe agentToolVersion '${version}' in public summary.`);
    }
  }
  for (const group of summary.groups) {
    assertExactKeys(group, GROUP_KEYS, "groups[]");
    if (group.model !== null && !MODEL_PATTERN.test(group.model)) {
      throw new Error(`Unsafe model identifier '${group.model}' in public summary.`);
    }
  }
}

/**
 * Validate a public reviews summary against the closed public field allowlist
 * and strict public-repository allowlist before publishing or writing to disk.
 */
export function assertPublicSummarySafe(summary: PublicReviewsSummary, allowedRepos: ReadonlySet<string>): void {
  assertExactKeys(summary, TOP_KEYS, "root");
  if (summary.schemaVersion !== PUBLIC_REVIEWS_SCHEMA_VERSION) {
    throw new Error(`Unsupported summary schemaVersion '${String(summary.schemaVersion)}'.`);
  }
  assertExactKeys(summary.agentToolVersionCoverage, COVERAGE_KEYS, "agentToolVersionCoverage");
  assertExactKeys(summary.totals, TOTALS_KEYS, "totals");
  for (const repo of summary.repositories) {
    if (!allowedRepos.has(repo)) throw new Error(`Unlisted repository '${repo}' in public summary repositories.`);
  }
  assertAllowedModelAndVersions(summary);
  for (const day of summary.daily) assertExactKeys(day, DAY_KEYS, "daily[]");
  assertAllowedFailureReasons(summary.failuresByReason);
  for (const bucket of summary.blockingByRound) assertExactKeys(bucket, ROUND_KEYS, "blockingByRound[]");
  for (const pr of summary.recentPrs) assertAllowedPr(pr, allowedRepos);
  assertV2Sections(summary, allowedRepos);
}

// ---- schemaVersion 2 sections (contract: a2f0/matrix#124) ----

export type DiffBucket = "xs" | "s" | "m" | "l" | "xl" | "unknown";
export const DIFF_BUCKETS: readonly DiffBucket[] = ["xs", "s", "m", "l", "xl", "unknown"];
type RunRowSource = "live" | "backfill";
export type RunRowStatus = "reviewed" | "blocking" | "failed" | "abandoned" | "inProgress";

export interface PublicUsageTotals {
  readonly runsWithUsage: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
}

export interface PublicCallerReviewerCell {
  readonly requestedBy: ReviewCaller;
  readonly reviewer: ReviewerName;
  readonly runs: number;
  readonly reviewed: number;
  readonly blocking: number;
  readonly failed: number;
  readonly medianRounds: number | null;
}

export interface PublicDiffSizeBucket {
  readonly bucket: DiffBucket;
  readonly runs: number;
  readonly reviewed: number;
  readonly blocking: number;
  readonly failed: number;
  readonly p50DurationMs: number | null;
  readonly p90DurationMs: number | null;
  readonly msPerKib: number | null;
  readonly usdPerKib: number | null;
}

export interface PublicRetryStats {
  readonly runsWithAttempts: number;
  readonly multiAttemptRuns: number;
  readonly recoveredRuns: number;
  readonly totalAttempts: number;
}

export interface PublicTurnaround {
  readonly prs: number;
  readonly p50FirstReviewToCleanMs: number | null;
  readonly p90FirstReviewToCleanMs: number | null;
  readonly medianReviewShareOfLifetime: number | null;
}

export interface PublicRepositoryBreakdown {
  readonly repo: string;
  readonly runs: number;
  readonly liveRuns: number;
  readonly backfillRuns: number;
  readonly reviewed: number;
  readonly blocking: number;
  readonly failed: number;
  readonly abandoned: number;
  readonly prs: number;
  readonly totalCostUsd: number | null;
}

/** `[date, repoIndex, reviewer, effort, source, status, durationMs, requestedBy, diffBucket]`. */
export type PublicRunRow = readonly [string, number, ReviewerName, ReviewEffort, RunRowSource, RunRowStatus, number | null, ReviewCaller, DiffBucket];

export interface PublicV2Sections {
  readonly callerReviewerMatrix: readonly PublicCallerReviewerCell[];
  readonly byDiffSize: readonly PublicDiffSizeBucket[];
  readonly retryStats: PublicRetryStats;
  readonly turnaround: PublicTurnaround;
  readonly byRepository: readonly PublicRepositoryBreakdown[];
  readonly runRows: readonly PublicRunRow[];
}

const USAGE_KEYS = new Set(["runsWithUsage", "inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens"]);
const CELL_KEYS = new Set(["requestedBy", "reviewer", "runs", "reviewed", "blocking", "failed", "medianRounds"]);
const DIFF_KEYS = new Set(["bucket", "runs", "reviewed", "blocking", "failed", "p50DurationMs", "p90DurationMs", "msPerKib", "usdPerKib"]);
const RETRY_KEYS = new Set(["runsWithAttempts", "multiAttemptRuns", "recoveredRuns", "totalAttempts"]);
const TURNAROUND_KEYS = new Set(["prs", "p50FirstReviewToCleanMs", "p90FirstReviewToCleanMs", "medianReviewShareOfLifetime"]);
const REPO_KEYS = new Set(["repo", "runs", "liveRuns", "backfillRuns", "reviewed", "blocking", "failed", "abandoned", "prs", "totalCostUsd"]);
const CALLERS: ReadonlySet<string> = new Set([...LEDGER_CALLERS, "unknown"]);
const ROW_SOURCES: ReadonlySet<string> = new Set(["live", "backfill"]);
const ROW_STATUSES: ReadonlySet<string> = new Set(["reviewed", "blocking", "failed", "abandoned", "inProgress"]);
const BUCKETS: ReadonlySet<string> = new Set(DIFF_BUCKETS);
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function assertEnum(value: unknown, allowed: ReadonlySet<string>, label: string): void {
  if (typeof value !== "string" || !allowed.has(value)) throw new Error(`Unexpected ${label} '${String(value)}' in public summary.`);
}

function assertUsage(value: unknown, label: string): void {
  assertExactKeys(value, USAGE_KEYS, label);
  for (const count of Object.values(value as Record<string, unknown>)) {
    if (!Number.isSafeInteger(count) || (count as number) < 0) throw new Error(`Public summary ${label} counts must be non-negative integers.`);
  }
}

function assertRunRow(row: unknown, repoCount: number): void {
  if (!Array.isArray(row) || row.length !== 9) throw new Error("Public summary runRows[] must be 9-element tuples.");
  const [date, repoIndex, reviewer, effort, source, status, durationMs, requestedBy, bucket] = row;
  if (typeof date !== "string" || !DATE_PATTERN.test(date)) throw new Error(`Unexpected runRows date '${String(date)}' in public summary.`);
  if (!Number.isSafeInteger(repoIndex) || repoIndex < 0 || repoIndex >= repoCount) throw new Error("Public summary runRows repoIndex out of range.");
  assertEnum(reviewer, REVIEWERS, "runRows reviewer");
  assertEnum(effort, EFFORTS, "runRows effort");
  assertEnum(source, ROW_SOURCES, "runRows source");
  assertEnum(status, ROW_STATUSES, "runRows status");
  if (durationMs !== null && (!Number.isSafeInteger(durationMs) || durationMs < 0))
    throw new Error("Public summary runRows durationMs must be null or an integer.");
  assertEnum(requestedBy, CALLERS, "runRows requestedBy");
  assertEnum(bucket, BUCKETS, "runRows diffBucket");
}

/** Every numeric field of a v2 section object must be a finite, non-negative number (or null). */
function assertNumbers(value: object, label: string): void {
  for (const [key, field] of Object.entries(value)) {
    if (typeof field === "number" && (!Number.isFinite(field) || field < 0))
      throw new Error(`Public summary ${label}.${key} must be a finite non-negative number.`);
    if (typeof field !== "number" && field !== null && typeof field !== "string") throw new Error(`Public summary ${label}.${key} has an unexpected type.`);
  }
}

function assertCellsAndBuckets(summary: PublicReviewsSummary): void {
  for (const cell of summary.callerReviewerMatrix) {
    assertExactKeys(cell, CELL_KEYS, "callerReviewerMatrix[]");
    assertNumbers(cell, "callerReviewerMatrix[]");
    assertEnum(cell.requestedBy, CALLERS, "callerReviewerMatrix requestedBy");
    assertEnum(cell.reviewer, REVIEWERS, "callerReviewerMatrix reviewer");
  }
  const buckets = summary.byDiffSize.map(item => {
    assertExactKeys(item, DIFF_KEYS, "byDiffSize[]");
    assertNumbers(item, "byDiffSize[]");
    return item.bucket;
  });
  if (buckets.join(",") !== DIFF_BUCKETS.join(",")) throw new Error("Public summary byDiffSize must list every bucket in order.");
}

/** Validate the schemaVersion 2 sections; every repository string must be listed and allowed. */
function assertV2Sections(summary: PublicReviewsSummary, allowedRepos: ReadonlySet<string>): void {
  assertUsage(summary.totals.usage, "totals.usage");
  for (const group of summary.groups) assertUsage(group.usage, "groups[].usage");
  assertCellsAndBuckets(summary);
  assertExactKeys(summary.retryStats, RETRY_KEYS, "retryStats");
  assertNumbers(summary.retryStats, "retryStats");
  assertExactKeys(summary.turnaround, TURNAROUND_KEYS, "turnaround");
  assertNumbers(summary.turnaround, "turnaround");
  const listed = new Set(summary.repositories);
  for (const row of summary.byRepository) {
    assertExactKeys(row, REPO_KEYS, "byRepository[]");
    assertNumbers(row, "byRepository[]");
    if (!listed.has(row.repo) || !allowedRepos.has(row.repo)) throw new Error(`Unlisted repository '${row.repo}' in public summary byRepository.`);
  }
  for (const row of summary.runRows) assertRunRow(row, summary.repositories.length);
}
