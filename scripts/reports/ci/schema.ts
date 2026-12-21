import {
  arr,
  assertMatches,
  DATE,
  INSTANT,
  int,
  nullableInt,
  nullableNum,
  nullableObj,
  nullableStr,
  num,
  obj,
  REPOSITORY,
  type Spec,
  str,
} from "../shared/closedSchema";

export const CI_TIMINGS_SCHEMA_VERSION = 1 as const;

/**
 * A job or lane name safe to publish: printable, bounded, no markup, and
 * nothing shaped like a branch or ref (a slash between non-spaces, as in
 * `feat/x`; lanes separate a called workflow with ` / `) or a commit SHA.
 */
export const LANE = /^(?!.*\S\/\S)(?!.*[0-9a-f]{12})[\p{L}\p{N} _.,:;()[\]/&+#'-]{1,120}$/iu;
const WORKFLOW = /^[A-Za-z0-9_.-]{1,100}\.ya?ml$/;
const CONCLUSION = /^[a-z_]{1,40}$/;

export interface CiTurboRates {
  readonly hit: number;
  readonly miss: number;
  readonly bypass: number;
  readonly hitRate: number | null;
}

export interface CiBucketStats {
  readonly runs: number;
  readonly success: number;
  readonly failure: number;
  readonly cancelled: number;
  readonly other: number;
  readonly reruns: number;
  readonly rerunRate: number | null;
  readonly flakyPasses: number;
  readonly timedRuns: number;
  readonly wallP50Ms: number | null;
  readonly wallP90Ms: number | null;
  readonly startLagP50Ms: number | null;
  readonly startLagP90Ms: number | null;
  readonly turbo: CiTurboRates | null;
}

interface CiDay extends CiBucketStats {
  readonly date: string;
}

interface CiWeek extends CiBucketStats {
  readonly week: string;
}

export interface CiLaneShare {
  readonly lane: string;
  readonly runs: number;
  readonly share: number;
}

export interface CiStreak {
  readonly job: string;
  readonly runs: number;
  readonly passes: number;
  readonly failures: number;
  readonly current: number;
  readonly longest: number;
  readonly lastConclusion: string | null;
  readonly lastRunDate: string | null;
}

export interface CiWorkflowSummary {
  readonly workflow: string;
  readonly gate: string | null;
  readonly firstRunDate: string | null;
  readonly lastRunDate: string | null;
  readonly totals: CiBucketStats;
  readonly lastToFinish: readonly CiLaneShare[];
  readonly lastToFinishRecent: readonly CiLaneShare[];
  readonly daily: readonly CiDay[];
  readonly weekly: readonly CiWeek[];
  readonly streaks: readonly CiStreak[];
}

export interface CiTimingsSummary {
  readonly schemaVersion: typeof CI_TIMINGS_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly repo: string;
  readonly recentDays: number;
  readonly workflows: readonly CiWorkflowSummary[];
}

const TURBO_SPEC = nullableObj({ hit: int, miss: int, bypass: int, hitRate: nullableNum });
const BUCKET_KEYS: Record<string, Spec> = {
  runs: int,
  success: int,
  failure: int,
  cancelled: int,
  other: int,
  reruns: int,
  rerunRate: nullableNum,
  flakyPasses: int,
  timedRuns: int,
  wallP50Ms: nullableInt,
  wallP90Ms: nullableInt,
  startLagP50Ms: nullableInt,
  startLagP90Ms: nullableInt,
  turbo: TURBO_SPEC,
};
const LANE_SHARE_SPEC = obj({ lane: str(LANE), runs: int, share: num });
const STREAK_SPEC = obj({
  job: str(LANE),
  runs: int,
  passes: int,
  failures: int,
  current: int,
  longest: int,
  lastConclusion: nullableStr(CONCLUSION),
  lastRunDate: nullableStr(DATE),
});

const WORKFLOW_SPEC = obj({
  workflow: str(WORKFLOW),
  gate: nullableStr(LANE),
  firstRunDate: nullableStr(DATE),
  lastRunDate: nullableStr(DATE),
  totals: obj(BUCKET_KEYS),
  lastToFinish: arr(LANE_SHARE_SPEC),
  lastToFinishRecent: arr(LANE_SHARE_SPEC),
  daily: arr(obj({ date: str(DATE), ...BUCKET_KEYS })),
  weekly: arr(obj({ week: str(DATE), ...BUCKET_KEYS })),
  streaks: arr(STREAK_SPEC),
});

/** The exact public shape of `ci-timings.json`; every key and type, at every depth. */
const CI_TIMINGS_SPEC: Spec = obj({
  schemaVersion: int,
  generatedAt: str(INSTANT),
  repo: str(REPOSITORY),
  recentDays: int,
  workflows: arr(WORKFLOW_SPEC),
});

/** Refuse a summary that is not exactly the closed public schema. */
export function assertCiTimingsSummary(summary: unknown): asserts summary is CiTimingsSummary {
  assertMatches(CI_TIMINGS_SPEC, summary, "ci-timings");
  if ((summary as CiTimingsSummary).schemaVersion !== CI_TIMINGS_SCHEMA_VERSION) throw new Error("ci-timings.schemaVersion must be 1.");
}
