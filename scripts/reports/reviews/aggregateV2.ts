import type { GitHubPrRecord } from "./githubPrs";
import type { PairedReviewRun, RunUsage } from "./ledger";
import {
  DIFF_BUCKETS,
  type DiffBucket,
  type PublicCallerReviewerCell,
  type PublicDiffSizeBucket,
  type PublicRepositoryBreakdown,
  type PublicRetryStats,
  type PublicRunRow,
  type PublicTurnaround,
  type PublicUsageTotals,
  type PublicV2Sections,
  type ReviewVerdict,
  type RunRowStatus,
} from "./schema";
import { isBlocking, median, percentile, roundTo, roundUsd } from "./stats";

const KIB = 1024;
const BUCKET_LIMITS: readonly [DiffBucket, number][] = [
  ["xs", 5 * KIB],
  ["s", 25 * KIB],
  ["m", 100 * KIB],
  ["l", 300 * KIB],
];

/** One matched PR with its runs, review rounds, and final-round verdict. */
export interface MatchedPrDetail {
  readonly pr: GitHubPrRecord;
  readonly runs: readonly PairedReviewRun[];
  readonly rounds: number;
  readonly finalVerdict: ReviewVerdict | null;
}

export function diffBucket(diffBytes: number | null): DiffBucket {
  if (diffBytes === null) return "unknown";
  for (const [bucket, limit] of BUCKET_LIMITS) if (diffBytes <= limit) return bucket;
  return "xl";
}

function rowStatus(run: PairedReviewRun): RunRowStatus {
  if (run.status === "reviewed") return isBlocking(run.verdict) ? "blocking" : "reviewed";
  if (run.status === "in-progress") return "inProgress";
  return run.status;
}

interface Counts {
  runs: number;
  reviewed: number;
  blocking: number;
  failed: number;
}

function emptyCounts(): Counts {
  return { runs: 0, reviewed: 0, blocking: 0, failed: 0 };
}

/** v1 counting: `reviewed` includes blocking runs, `blocking` is the MAJOR/BLOCKER subset. */
function countRun(counts: Counts, run: PairedReviewRun): void {
  counts.runs += 1;
  if (run.status === "reviewed") {
    counts.reviewed += 1;
    if (isBlocking(run.verdict)) counts.blocking += 1;
  } else if (run.status === "failed") counts.failed += 1;
}

export function sumUsage(runs: readonly PairedReviewRun[]): PublicUsageTotals {
  const total = { runsWithUsage: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
  for (const run of runs) {
    const usage: RunUsage | null = run.usage;
    if (!usage) continue;
    total.runsWithUsage += 1;
    total.inputTokens += usage.inputTokens;
    total.outputTokens += usage.outputTokens;
    total.cacheReadTokens += usage.cacheReadTokens;
    total.cacheCreationTokens += usage.cacheCreationTokens;
  }
  return total;
}

function computeCallerReviewerMatrix(runs: readonly PairedReviewRun[], prs: readonly MatchedPrDetail[]): PublicCallerReviewerCell[] {
  const cells = new Map<string, Counts & { requestedBy: PairedReviewRun["requestedBy"]; reviewer: PairedReviewRun["reviewer"] }>();
  const keyOf = (run: PairedReviewRun): string => `${run.requestedBy}\0${run.reviewer}`;
  for (const run of runs) {
    const key = keyOf(run);
    const cell = cells.get(key) ?? { ...emptyCounts(), requestedBy: run.requestedBy, reviewer: run.reviewer };
    countRun(cell, run);
    cells.set(key, cell);
  }
  const roundsByKey = new Map<string, number[]>();
  for (const detail of prs) {
    for (const key of new Set(detail.runs.map(keyOf))) {
      const list = roundsByKey.get(key) ?? [];
      list.push(detail.rounds);
      roundsByKey.set(key, list);
    }
  }
  return [...cells.entries()]
    .sort((a, b) => a[1].requestedBy.localeCompare(b[1].requestedBy) || a[1].reviewer.localeCompare(b[1].reviewer))
    .map(([key, cell]) => ({
      requestedBy: cell.requestedBy,
      reviewer: cell.reviewer,
      runs: cell.runs,
      reviewed: cell.reviewed,
      blocking: cell.blocking,
      failed: cell.failed,
      medianRounds: median(roundsByKey.get(key) ?? []),
    }));
}

interface DiffRates {
  readonly durations: number[];
  readonly msPerKib: number[];
  costSum: number;
  costKib: number;
}

function addDiffRates(rates: DiffRates, run: PairedReviewRun): void {
  if (run.finishedAt === null || run.durationMs === null) return;
  rates.durations.push(run.durationMs);
  if (run.diffBytes === null || run.diffBytes <= 0) return;
  const kib = run.diffBytes / KIB;
  rates.msPerKib.push(run.durationMs / kib);
  if (run.costUsd === null) return;
  rates.costSum += run.costUsd;
  rates.costKib += kib;
}

function finalizeDiffBucket(bucket: DiffBucket, runs: readonly PairedReviewRun[]): PublicDiffSizeBucket {
  const counts = emptyCounts();
  const rates: DiffRates = { durations: [], msPerKib: [], costSum: 0, costKib: 0 };
  for (const run of runs) {
    countRun(counts, run);
    addDiffRates(rates, run);
  }
  const durations = rates.durations.sort((a, b) => a - b);
  const medianMs = median(rates.msPerKib);
  return {
    bucket,
    ...counts,
    p50DurationMs: percentile(durations, 0.5),
    p90DurationMs: percentile(durations, 0.9),
    msPerKib: medianMs === null ? null : roundTo(medianMs, 1),
    usdPerKib: rates.costKib > 0 ? roundUsd(rates.costSum / rates.costKib) : null,
  };
}

function computeByDiffSize(runs: readonly PairedReviewRun[]): PublicDiffSizeBucket[] {
  return DIFF_BUCKETS.map(bucket =>
    finalizeDiffBucket(
      bucket,
      runs.filter(run => diffBucket(run.diffBytes) === bucket),
    ),
  );
}

function computeRetryStats(runs: readonly PairedReviewRun[]): PublicRetryStats {
  const stats = { runsWithAttempts: 0, multiAttemptRuns: 0, recoveredRuns: 0, totalAttempts: 0 };
  for (const run of runs) {
    if (run.finishedAt === null || run.attemptCount === null) continue;
    stats.runsWithAttempts += 1;
    stats.totalAttempts += run.attemptCount;
    if (run.attemptCount <= 1) continue;
    stats.multiAttemptRuns += 1;
    if (run.status === "reviewed") stats.recoveredRuns += 1;
  }
  return stats;
}

function prTurnaround(detail: MatchedPrDetail): { cleanMs: number; share: number | null } | null {
  const { pr, runs, finalVerdict } = detail;
  if (pr.mergedAt === null || finalVerdict === null || isBlocking(finalVerdict)) return null;
  const starts = runs.map(run => Date.parse(run.startedAt));
  const reviewedEnds = runs.filter(run => run.status === "reviewed" && run.finishedAt !== null).map(run => Date.parse(run.finishedAt!));
  if (starts.length === 0 || reviewedEnds.length === 0) return null;
  const cleanMs = Math.max(0, Math.max(...reviewedEnds) - Math.min(...starts));
  const lifetimeMs = Date.parse(pr.mergedAt) - Date.parse(pr.createdAt);
  const reviewMs = runs.reduce((sum, run) => sum + (run.durationMs ?? 0), 0);
  const share = lifetimeMs > 0 ? Math.min(1, Math.max(0, reviewMs / lifetimeMs)) : null;
  return { cleanMs, share };
}

function computeTurnaround(prs: readonly MatchedPrDetail[]): PublicTurnaround {
  const clean: number[] = [];
  const shares: number[] = [];
  for (const detail of prs) {
    const item = prTurnaround(detail);
    if (!item) continue;
    clean.push(item.cleanMs);
    if (item.share !== null) shares.push(item.share);
  }
  clean.sort((a, b) => a - b);
  const share = median(shares);
  return {
    prs: clean.length,
    p50FirstReviewToCleanMs: percentile(clean, 0.5),
    p90FirstReviewToCleanMs: percentile(clean, 0.9),
    medianReviewShareOfLifetime: share === null ? null : roundTo(share, 4),
  };
}

function computeByRepository(runs: readonly PairedReviewRun[], prs: readonly MatchedPrDetail[]): PublicRepositoryBreakdown[] {
  const rows = new Map<string, Counts & { liveRuns: number; abandoned: number; costSum: number; hasCost: boolean }>();
  for (const run of runs) {
    const repo = run.repo!;
    const row = rows.get(repo) ?? { ...emptyCounts(), liveRuns: 0, abandoned: 0, costSum: 0, hasCost: false };
    countRun(row, run);
    if (run.source === "live") row.liveRuns += 1;
    if (run.status === "abandoned") row.abandoned += 1;
    if (run.costUsd !== null) {
      row.costSum += run.costUsd;
      row.hasCost = true;
    }
    rows.set(repo, row);
  }
  const prCounts = new Map<string, number>();
  for (const detail of prs) prCounts.set(detail.pr.repo, (prCounts.get(detail.pr.repo) ?? 0) + 1);
  return [...rows.entries()]
    .map(([repo, row]) => ({
      repo,
      runs: row.runs,
      liveRuns: row.liveRuns,
      backfillRuns: row.runs - row.liveRuns,
      reviewed: row.reviewed,
      blocking: row.blocking,
      failed: row.failed,
      abandoned: row.abandoned,
      prs: prCounts.get(repo) ?? 0,
      totalCostUsd: row.hasCost ? roundUsd(row.costSum) : null,
    }))
    .sort((a, b) => b.runs - a.runs || a.repo.localeCompare(b.repo));
}

function computeRunRows(runs: readonly PairedReviewRun[], repositories: readonly string[]): PublicRunRow[] {
  const repoIndex = new Map(repositories.map((repo, index) => [repo, index]));
  // Order by date, reviewer, then start time and id so output is stable across ledger merges.
  return [...runs]
    .sort(
      (a, b) =>
        a.startedAt.slice(0, 10).localeCompare(b.startedAt.slice(0, 10)) ||
        a.reviewer.localeCompare(b.reviewer) ||
        a.startedAt.localeCompare(b.startedAt) ||
        a.id.localeCompare(b.id),
    )
    .map(
      (run): PublicRunRow => [
        new Date(Date.parse(run.startedAt)).toISOString().slice(0, 10),
        repoIndex.get(run.repo!)!,
        run.reviewer,
        run.effort,
        run.source,
        rowStatus(run),
        run.finishedAt === null || run.durationMs === null ? null : Math.round(run.durationMs),
        run.requestedBy,
        diffBucket(run.diffBytes),
      ],
    );
}

/** Build the schemaVersion 2 sections from allowlisted runs and matched PR details. */
export function computeV2Sections(runs: readonly PairedReviewRun[], prs: readonly MatchedPrDetail[], repositories: readonly string[]): PublicV2Sections {
  return {
    callerReviewerMatrix: computeCallerReviewerMatrix(runs, prs),
    byDiffSize: computeByDiffSize(runs),
    retryStats: computeRetryStats(runs),
    turnaround: computeTurnaround(prs),
    byRepository: computeByRepository(runs, prs),
    runRows: computeRunRows(runs, repositories),
  };
}
