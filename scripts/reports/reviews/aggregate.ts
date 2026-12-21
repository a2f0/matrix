import { computeV2Sections, type MatchedPrDetail, sumUsage } from "./aggregateV2";
import type { GitHubPrRecord } from "./githubPrs";
import { matchEventsToPrs } from "./githubPrs";
import type { PairedReviewRun, RawCarriedEvent } from "./ledger";
import {
  assertPublicSummarySafe,
  PUBLIC_REVIEWS_SCHEMA_VERSION,
  type PublicAgentToolVersionCoverage,
  type PublicReviewDay,
  type PublicReviewedPr,
  type PublicReviewGroup,
  type PublicReviewsSummary,
  type PublicReviewTotals,
  type PublicRoundBucket,
  type ReviewEffort,
  type ReviewerName,
  type ReviewVerdict,
} from "./schema";
import { isBlocking, percentile, roundUsd } from "./stats";

const VERDICT_RANK: Readonly<Record<ReviewVerdict, number>> = { CLEAN: 0, SUGGESTION: 1, MINOR: 2, MAJOR: 3, BLOCKER: 4 };
const DEFAULT_RECENT_PR_LIMIT = 100;

export interface BuildSummaryOptions {
  readonly runs: readonly PairedReviewRun[];
  readonly carried: readonly RawCarriedEvent[];
  readonly allowedRepos: readonly string[];
  readonly prs: readonly GitHubPrRecord[];
  readonly generatedAt?: string;
  readonly recentLimit?: number;
}

export interface BuildSummaryResult {
  readonly summary: PublicReviewsSummary;
  readonly droppedRuns: number;
  readonly droppedCarried: number;
}

function mostSevere(verdicts: readonly ReviewVerdict[]): ReviewVerdict | null {
  if (verdicts.length === 0) return null;
  let worst = verdicts[0]!;
  for (const verdict of verdicts) {
    if (VERDICT_RANK[verdict] > VERDICT_RANK[worst]) worst = verdict;
  }
  return worst;
}

function buildCanonicalRepoMap(allowedRepos: readonly string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const repo of allowedRepos) map.set(repo.toLowerCase(), repo);
  return map;
}

function filterAllowedRuns(runs: readonly PairedReviewRun[], canonical: ReadonlyMap<string, string>): { allowed: PairedReviewRun[]; dropped: number } {
  const allowed: PairedReviewRun[] = [];
  let dropped = 0;
  for (const run of runs) {
    const repo = run.repo ? canonical.get(run.repo.toLowerCase()) : undefined;
    if (!repo) dropped += 1;
    else allowed.push({ ...run, repo });
  }
  return { allowed, dropped };
}

function filterAllowedCarried(carried: readonly RawCarriedEvent[], canonical: ReadonlyMap<string, string>): { allowed: RawCarriedEvent[]; dropped: number } {
  const allowed: RawCarriedEvent[] = [];
  let dropped = 0;
  for (const item of carried) {
    const repo = item.repo ? canonical.get(item.repo.toLowerCase()) : undefined;
    if (!repo) dropped += 1;
    else allowed.push({ ...item, repo });
  }
  return { allowed, dropped };
}

function computeVersionCoverage(runs: readonly PairedReviewRun[]): PublicAgentToolVersionCoverage {
  let liveRuns = 0;
  let liveWithVersion = 0;
  const counts = new Map<string, number>();
  for (const run of runs) {
    if (run.source !== "live") continue;
    liveRuns += 1;
    if (!run.agentToolVersion) continue;
    liveWithVersion += 1;
    counts.set(run.agentToolVersion, (counts.get(run.agentToolVersion) ?? 0) + 1);
  }
  const versions: Record<string, number> = {};
  for (const [ver, count] of [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]))) versions[ver] = count;
  return { liveRuns, liveWithVersion, versions };
}

interface MutableGroup {
  readonly reviewer: ReviewerName;
  readonly model: string | null;
  readonly effort: ReviewEffort;
  runs: number;
  liveRuns: number;
  backfillRuns: number;
  reviewed: number;
  blocking: number;
  failed: number;
  abandoned: number;
  durations: number[];
  costSum: number;
  hasCost: boolean;
  readonly members: PairedReviewRun[];
}

function accumulateGroup(group: MutableGroup, run: PairedReviewRun): void {
  group.runs += 1;
  group.members.push(run);
  if (run.source === "live") group.liveRuns += 1;
  else group.backfillRuns += 1;
  if (run.status === "reviewed") {
    group.reviewed += 1;
    if (isBlocking(run.verdict)) group.blocking += 1;
  } else if (run.status === "failed") group.failed += 1;
  else if (run.status === "abandoned") group.abandoned += 1;
  if (run.source === "live" && run.durationMs !== null) group.durations.push(run.durationMs);
  if (run.costUsd !== null) {
    group.costSum += run.costUsd;
    group.hasCost = true;
  }
}

function finalizeGroup(group: MutableGroup): PublicReviewGroup {
  const sorted = [...group.durations].sort((a, b) => a - b);
  return {
    reviewer: group.reviewer,
    model: group.model,
    effort: group.effort,
    runs: group.runs,
    liveRuns: group.liveRuns,
    backfillRuns: group.backfillRuns,
    reviewed: group.reviewed,
    blocking: group.blocking,
    failed: group.failed,
    abandoned: group.abandoned,
    p50DurationMs: percentile(sorted, 0.5),
    p90DurationMs: percentile(sorted, 0.9),
    maxDurationMs: sorted.length > 0 ? sorted.at(-1)! : null,
    durationCount: sorted.length,
    totalCostUsd: group.hasCost ? roundUsd(group.costSum) : null,
    usage: sumUsage(group.members),
  };
}

function computeGroups(runs: readonly PairedReviewRun[]): PublicReviewGroup[] {
  const byKey = new Map<string, MutableGroup>();
  for (const run of runs) {
    const key = `${run.reviewer}\0${run.actualModel ?? ""}\0${run.effort}`;
    let group = byKey.get(key);
    if (!group) {
      group = {
        reviewer: run.reviewer,
        model: run.actualModel,
        effort: run.effort,
        runs: 0,
        liveRuns: 0,
        backfillRuns: 0,
        reviewed: 0,
        blocking: 0,
        failed: 0,
        abandoned: 0,
        durations: [],
        costSum: 0,
        hasCost: false,
        members: [],
      };
      byKey.set(key, group);
    }
    accumulateGroup(group, run);
  }
  return [...byKey.values()]
    .map(finalizeGroup)
    .sort(
      (a, b) => b.runs - a.runs || a.reviewer.localeCompare(b.reviewer) || (a.model ?? "").localeCompare(b.model ?? "") || a.effort.localeCompare(b.effort),
    );
}

interface MutableDay {
  readonly date: string;
  runs: number;
  liveRuns: number;
  backfillRuns: number;
  reviewed: number;
  blocking: number;
  failed: number;
  abandoned: number;
}

function computeDaily(runs: readonly PairedReviewRun[]): PublicReviewDay[] {
  const byDate = new Map<string, MutableDay>();
  for (const run of runs) {
    const date = new Date(Date.parse(run.startedAt)).toISOString().slice(0, 10);
    const day = byDate.get(date) ?? { date, runs: 0, liveRuns: 0, backfillRuns: 0, reviewed: 0, blocking: 0, failed: 0, abandoned: 0 };
    day.runs += 1;
    if (run.source === "live") day.liveRuns += 1;
    else day.backfillRuns += 1;
    if (run.status === "reviewed") {
      day.reviewed += 1;
      if (isBlocking(run.verdict)) day.blocking += 1;
    } else if (run.status === "failed") day.failed += 1;
    else if (run.status === "abandoned") day.abandoned += 1;
    byDate.set(date, day);
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

function computeFailuresByReason(runs: readonly PairedReviewRun[]): Record<string, number> {
  const counts = new Map<string, number>();
  for (const run of runs) {
    if (run.status !== "failed") continue;
    counts.set(run.reason, (counts.get(run.reason) ?? 0) + 1);
  }
  const out: Record<string, number> = {};
  for (const [reason, count] of [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) out[reason] = count;
  return out;
}

function orderedReviewedHeads(runs: readonly PairedReviewRun[]): string[] {
  const earliest = new Map<string, { at: number; id: string }>();
  for (const run of runs) {
    if (run.status !== "reviewed") continue;
    const at = Date.parse(run.startedAt);
    const prev = earliest.get(run.headCommit);
    if (!prev || at < prev.at || (at === prev.at && run.id < prev.id)) earliest.set(run.headCommit, { at, id: run.id });
  }
  return [...earliest.entries()].sort((a, b) => a[1].at - b[1].at || a[1].id.localeCompare(b[1].id)).map(([head]) => head);
}

interface MutableRoundBucket {
  readonly round: number;
  prs: number;
  runs: number;
  reviewed: number;
  blockingRuns: number;
  blockingPrs: number;
}

function addRoundRun(run: PairedReviewRun, round: number, buckets: Map<number, MutableRoundBucket>, verdictsByRound: Map<number, ReviewVerdict[]>): void {
  const bucket = buckets.get(round) ?? { round, prs: 0, runs: 0, reviewed: 0, blockingRuns: 0, blockingPrs: 0 };
  bucket.runs += 1;
  if (run.status === "reviewed") {
    bucket.reviewed += 1;
    if (isBlocking(run.verdict)) bucket.blockingRuns += 1;
    const list = verdictsByRound.get(round) ?? [];
    list.push(run.verdict);
    verdictsByRound.set(round, list);
  }
  buckets.set(round, bucket);
}

function recordPrRounds(runs: readonly PairedReviewRun[], buckets: Map<number, MutableRoundBucket>): { rounds: number; finalVerdict: ReviewVerdict | null } {
  const heads = orderedReviewedHeads(runs);
  const headRound = new Map<string, number>(heads.map((head, index) => [head, index + 1]));
  const verdictsByRound = new Map<number, ReviewVerdict[]>();

  for (const run of runs) {
    const round = headRound.get(run.headCommit);
    if (round !== undefined) addRoundRun(run, round, buckets, verdictsByRound);
  }
  for (const [round, verdicts] of verdictsByRound) {
    const bucket = buckets.get(round)!;
    bucket.prs += 1;
    const worst = mostSevere(verdicts);
    if (worst && isBlocking(worst)) bucket.blockingPrs += 1;
  }

  const finalVerdict = heads.length > 0 ? mostSevere(verdictsByRound.get(heads.length) ?? []) : null;
  return { rounds: heads.length, finalVerdict };
}

function summarizeMatchedPrs(
  runs: readonly PairedReviewRun[],
  carried: readonly RawCarriedEvent[],
  prs: readonly GitHubPrRecord[],
  recentLimit: number,
): { matchedPrs: number; blockingByRound: PublicRoundBucket[]; recentPrs: PublicReviewedPr[]; details: MatchedPrDetail[] } {
  const { runsByPr, carriedByPr, prsByKey } = matchEventsToPrs(runs, carried, prs);
  const buckets = new Map<number, MutableRoundBucket>();
  const rows: PublicReviewedPr[] = [];
  const details: MatchedPrDetail[] = [];

  for (const [key, pr] of prsByKey) {
    const prRuns = runsByPr.get(key) ?? [];
    const prCarried = carriedByPr.get(key) ?? [];
    if (prRuns.length === 0 && prCarried.length === 0) continue;
    const { rounds, finalVerdict } = recordPrRounds(prRuns, buckets);
    details.push({ pr, runs: prRuns, rounds, finalVerdict });
    const reviewers = [...new Set(prRuns.map(run => run.reviewer))].sort() as ReviewerName[];
    const timestamps = [...prRuns.map(run => run.finishedAt ?? run.startedAt), ...prCarried.map(item => item.at)].sort();
    rows.push({
      repo: pr.repo,
      number: pr.number,
      url: pr.url,
      state: pr.state,
      createdAt: pr.createdAt,
      mergedAt: pr.mergedAt,
      rounds,
      runs: prRuns.length,
      carried: prCarried.length,
      finalVerdict,
      reviewers,
      hasBackfill: prRuns.some(run => run.source === "backfill"),
      lastReviewedAt: timestamps.at(-1) ?? pr.updatedAt,
    });
  }

  rows.sort((a, b) => Date.parse(b.lastReviewedAt) - Date.parse(a.lastReviewedAt) || b.number - a.number);
  const blockingByRound = [...buckets.values()].sort((a, b) => a.round - b.round);
  return { matchedPrs: rows.length, blockingByRound, recentPrs: rows.slice(0, recentLimit), details };
}

function sumRunCosts(runs: readonly PairedReviewRun[]): number | null {
  let sum = 0;
  let hasCost = false;
  for (const run of runs) {
    if (run.costUsd !== null) {
      sum += run.costUsd;
      hasCost = true;
    }
  }
  return hasCost ? roundUsd(sum) : null;
}

function computeTotals(runs: readonly PairedReviewRun[], carriedCount: number, matchedPrs: number): PublicReviewTotals {
  const liveRuns = runs.filter(run => run.source === "live").length;
  const reviewed = runs.filter(run => run.status === "reviewed");
  return {
    runs: runs.length,
    liveRuns,
    backfillRuns: runs.length - liveRuns,
    reviewed: reviewed.length,
    blocking: reviewed.filter(run => isBlocking(run.verdict)).length,
    failed: runs.filter(run => run.status === "failed").length,
    abandoned: runs.filter(run => run.status === "abandoned").length,
    inProgress: runs.filter(run => run.status === "in-progress").length,
    carried: carriedCount,
    matchedPrs,
    totalCostUsd: sumRunCosts(runs),
    usage: sumUsage(runs),
  };
}

function newestTimestamp(runs: readonly PairedReviewRun[], carried: readonly RawCarriedEvent[]): string | null {
  let newestMs = Number.NEGATIVE_INFINITY;
  let newestIso: string | null = null;
  for (const run of runs) {
    const candidate = run.finishedAt ?? run.startedAt;
    const ms = Date.parse(candidate);
    if (ms > newestMs) {
      newestMs = ms;
      newestIso = candidate;
    }
  }
  for (const item of carried) {
    const ms = Date.parse(item.at);
    if (ms > newestMs) {
      newestMs = ms;
      newestIso = item.at;
    }
  }
  return newestIso;
}

/**
 * Filter runs/carried events strictly to the public repository allowlist,
 * join GitHub PR metadata, aggregate metrics, and validate the closed public schema.
 */
export function buildPublicReviewsSummary(options: BuildSummaryOptions): BuildSummaryResult {
  const canonical = buildCanonicalRepoMap(options.allowedRepos);
  const { allowed: runs, dropped: droppedRuns } = filterAllowedRuns(options.runs, canonical);
  const { allowed: carried, dropped: droppedCarried } = filterAllowedCarried(options.carried, canonical);
  const allowedPrs = options.prs
    .map(pr => {
      const repo = canonical.get(pr.repo.toLowerCase());
      return repo ? { ...pr, repo } : null;
    })
    .filter((pr): pr is GitHubPrRecord => pr !== null);

  const repositories = [...new Set([...runs.map(run => run.repo!), ...carried.map(item => item.repo!)])].sort();
  const prStats = summarizeMatchedPrs(runs, carried, allowedPrs, options.recentLimit ?? DEFAULT_RECENT_PR_LIMIT);
  const summary: PublicReviewsSummary = {
    schemaVersion: PUBLIC_REVIEWS_SCHEMA_VERSION,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    newestEventAt: newestTimestamp(runs, carried),
    repositories,
    agentToolVersionCoverage: computeVersionCoverage(runs),
    totals: computeTotals(runs, carried.length, prStats.matchedPrs),
    groups: computeGroups(runs),
    daily: computeDaily(runs),
    failuresByReason: computeFailuresByReason(runs),
    blockingByRound: prStats.blockingByRound,
    recentPrs: prStats.recentPrs,
    ...computeV2Sections(runs, prStats.details, repositories),
  };

  assertPublicSummarySafe(summary, new Set(canonical.values()));
  return { summary, droppedRuns, droppedCarried };
}
