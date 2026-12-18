export const PUBLIC_REVIEWS_SCHEMA_VERSION = 1 as const;

export type ReviewerName = "agy" | "claude" | "codex" | "opencode";
export type ReviewEffort = "low" | "medium" | "high" | "xhigh" | "max";
export type ReviewVerdict = "CLEAN" | "SUGGESTION" | "MINOR" | "MAJOR" | "BLOCKER";
export type PrState = "OPEN" | "MERGED" | "CLOSED";

export const REVIEWERS: ReadonlySet<string> = new Set(["agy", "claude", "codex", "opencode"]);
export const EFFORTS: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh", "max"]);
export const VERDICTS: ReadonlySet<string> = new Set(["CLEAN", "SUGGESTION", "MINOR", "MAJOR", "BLOCKER"]);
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

export interface PublicReviewsSummary {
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
}
