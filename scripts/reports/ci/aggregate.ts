import { percentile } from "../reviews/stats";
import { groupSorted, rate, weekStart } from "../shared/publish";
import {
  CI_TIMINGS_SCHEMA_VERSION,
  type CiBucketStats,
  type CiLaneShare,
  type CiStreak,
  type CiTimingsSummary,
  type CiTurboRates,
  type CiWorkflowSummary,
  LANE,
} from "./schema";
import { latestAttempts, type RunStore, type StoredRun } from "./store";

/** One workflow the report covers, with the gate job its wall clock ends at and the scheduled jobs whose pass streaks it tracks. */
export interface CiWorkflowConfig {
  readonly workflow: string;
  readonly gate: string | null;
  readonly streakJobs: readonly string[];
}

const FAILED = new Set(["failure", "timed_out", "startup_failure"]);
/** A lane name that is not safe to publish is counted under this name. */
const OTHER_LANE = "other";

const dateOf = (run: StoredRun): string => run.createdAt.slice(0, 10);

function conclusionCounts(runs: readonly StoredRun[]): Pick<CiBucketStats, "success" | "failure" | "cancelled" | "other"> {
  let success = 0;
  let failure = 0;
  let cancelled = 0;
  for (const run of runs) {
    if (run.conclusion === "success") success += 1;
    else if (FAILED.has(run.conclusion ?? "")) failure += 1;
    else if (run.conclusion === "cancelled") cancelled += 1;
  }
  return { success, failure, cancelled, other: runs.length - success - failure - cancelled };
}

/**
 * Runs whose wall clock and start lag compare fairly: successful first
 * attempts with both measured, the rule `agent-tool ci timings` applies to its
 * own summary. The export leaves both null when no job ran or the named gate
 * job is missing, so those runs drop out here too.
 */
function timedRuns(runs: readonly StoredRun[]): StoredRun[] {
  return runs.filter(run => run.attempt === 1 && run.conclusion === "success" && run.wallMs !== null && run.startLagMs !== null);
}

function p(values: readonly number[], ratio: number): number | null {
  return percentile(
    [...values].sort((a, b) => a - b),
    ratio,
  );
}

function turboRates(runs: readonly StoredRun[]): CiTurboRates | null {
  const counted = runs.filter(run => run.turbo !== null);
  if (counted.length === 0) return null;
  const hit = counted.reduce((sum, run) => sum + run.turbo!.hit, 0);
  const miss = counted.reduce((sum, run) => sum + run.turbo!.miss, 0);
  const bypass = counted.reduce((sum, run) => sum + run.turbo!.bypass, 0);
  return { hit, miss, bypass, hitRate: rate(hit, hit + miss) };
}

/** Aggregate statistics for one set of runs, each at its latest attempt. */
export function bucketStats(runs: readonly StoredRun[]): CiBucketStats {
  const timed = timedRuns(runs);
  const reruns = runs.filter(run => run.attempt > 1);
  const walls = timed.map(run => run.wallMs!);
  const lags = timed.map(run => run.startLagMs!);
  return {
    runs: runs.length,
    ...conclusionCounts(runs),
    reruns: reruns.length,
    rerunRate: rate(reruns.length, runs.length),
    flakyPasses: reruns.filter(run => run.conclusion === "success").length,
    timedRuns: timed.length,
    wallP50Ms: p(walls, 0.5),
    wallP90Ms: p(walls, 0.9),
    startLagP50Ms: p(lags, 0.5),
    startLagP90Ms: p(lags, 0.9),
    turbo: turboRates(runs),
  };
}

const publicLane = (lane: string): string => (LANE.test(lane) && lane !== OTHER_LANE ? lane : OTHER_LANE);

/** How often each lane finished last among the timed runs, largest share first. */
export function laneShares(runs: readonly StoredRun[]): CiLaneShare[] {
  const lanes = timedRuns(runs)
    .map(run => run.lastToFinish)
    .filter((lane): lane is string => lane !== null)
    .map(publicLane);
  return groupSorted(lanes, lane => lane)
    .map(([lane, group]) => ({ lane, runs: group.length, share: rate(group.length, lanes.length)! }))
    .sort((a, b) => b.runs - a.runs || a.lane.localeCompare(b.lane));
}

type JobOutcome = "pass" | "fail" | null;

function jobOutcome(run: StoredRun, job: string): JobOutcome {
  const found = run.jobs.find(candidate => candidate.lane === job || candidate.name === job);
  if (found?.conclusion === "success") return "pass";
  return FAILED.has(found?.conclusion ?? "") ? "fail" : null;
}

/**
 * Pass streaks of one job across scheduled (nightly) runs, oldest first. A
 * failed or timed-out job ends a streak; a skipped or cancelled one, or a run
 * without the job, neither extends nor ends it.
 */
export function jobStreak(runs: readonly StoredRun[], job: string): CiStreak {
  const scheduled = runs.filter(run => run.event === "schedule").sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const outcomes = scheduled.map(run => ({ run, outcome: jobOutcome(run, job) })).filter(item => item.outcome !== null);
  let current = 0;
  let longest = 0;
  for (const { outcome } of outcomes) {
    current = outcome === "pass" ? current + 1 : 0;
    longest = Math.max(longest, current);
  }
  const last = outcomes.at(-1);
  const lastJob = last?.run.jobs.find(candidate => candidate.lane === job || candidate.name === job);
  return {
    job: publicLane(job),
    runs: outcomes.length,
    passes: outcomes.filter(item => item.outcome === "pass").length,
    failures: outcomes.filter(item => item.outcome === "fail").length,
    current,
    longest,
    lastConclusion: lastJob?.conclusion ?? null,
    lastRunDate: last ? dateOf(last.run) : null,
  };
}

function buildWorkflow(config: CiWorkflowConfig, store: RunStore, recentFrom: string): CiWorkflowSummary {
  const runs = latestAttempts(store.runs);
  const dates = runs.map(dateOf).sort();
  return {
    workflow: config.workflow,
    gate: config.gate === null ? null : publicLane(config.gate),
    firstRunDate: dates[0] ?? null,
    lastRunDate: dates.at(-1) ?? null,
    totals: bucketStats(runs),
    lastToFinish: laneShares(runs),
    lastToFinishRecent: laneShares(runs.filter(run => dateOf(run) >= recentFrom)),
    daily: groupSorted(runs, dateOf).map(([date, group]) => ({ date, ...bucketStats(group) })),
    weekly: groupSorted(runs, run => weekStart(dateOf(run))).map(([week, group]) => ({ week, ...bucketStats(group) })),
    streaks: config.streakJobs.map(job => jobStreak(runs, job)),
  };
}

/** Build the public CI timings summary from each workflow's merged run store. */
export function buildCiTimingsSummary(
  repo: string,
  workflows: ReadonlyArray<{ config: CiWorkflowConfig; store: RunStore }>,
  now: Date,
  recentDays: number,
): CiTimingsSummary {
  const recentFrom = new Date(now.getTime() - recentDays * 86_400_000).toISOString().slice(0, 10);
  return {
    schemaVersion: CI_TIMINGS_SCHEMA_VERSION,
    generatedAt: now.toISOString(),
    repo,
    recentDays,
    workflows: workflows.map(({ config, store }) => buildWorkflow(config, store, recentFrom)),
  };
}
