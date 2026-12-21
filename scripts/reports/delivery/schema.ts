import { arr, assertMatches, DATE, INSTANT, int, nullableInt, nullableObj, nullableStr, obj, REPOSITORY, type Spec, str } from "../shared/closedSchema";

export const DELIVERY_SCHEMA_VERSION = 1 as const;

/** Conventional Commit types counted on their own; every other title counts as `other`. */
export const COMMIT_TYPES = ["feat", "fix", "perf", "refactor", "test", "chore", "other"] as const;
export type CommitType = (typeof COMMIT_TYPES)[number];

/** PR size buckets by lines changed (additions + deletions); `maxLines` is inclusive, null for the open top bucket. */
export const SIZE_BUCKETS = [
  { bucket: "xs", minLines: 0, maxLines: 9 },
  { bucket: "s", minLines: 10, maxLines: 49 },
  { bucket: "m", minLines: 50, maxLines: 249 },
  { bucket: "l", minLines: 250, maxLines: 999 },
  { bucket: "xl", minLines: 1000, maxLines: null },
] as const;
export type SizeBucket = (typeof SIZE_BUCKETS)[number]["bucket"];

type TypeCounts = Readonly<Record<CommitType, number>>;
type SizeCounts = Readonly<Record<SizeBucket, number>>;

export interface DeliveryStats {
  readonly mergedPrs: number;
  readonly medianLeadTimeMs: number | null;
  readonly p90LeadTimeMs: number | null;
  readonly medianLinesChanged: number | null;
  readonly sizes: SizeCounts;
  readonly types: TypeCounts;
}

interface DeliveryDay extends DeliveryStats {
  readonly date: string;
}

interface DeliveryWeek extends DeliveryStats {
  readonly week: string;
}

export interface TrafficDay {
  readonly date: string;
  readonly views: number;
  readonly uniques: number;
}

interface TrafficWeek {
  readonly week: string;
  readonly days: number;
  readonly views: number;
  readonly uniques: number;
}

export interface DeliveryTraffic {
  readonly asOf: string;
  readonly firstDate: string | null;
  readonly lastDate: string | null;
  readonly daily: readonly TrafficDay[];
  readonly weekly: readonly TrafficWeek[];
}

export interface DeliverySummary {
  readonly schemaVersion: typeof DELIVERY_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly repo: string;
  readonly since: string | null;
  readonly firstMergedDate: string | null;
  readonly lastMergedDate: string | null;
  readonly sizeBuckets: ReadonlyArray<{ readonly bucket: SizeBucket; readonly minLines: number; readonly maxLines: number | null }>;
  readonly totals: DeliveryStats;
  readonly daily: readonly DeliveryDay[];
  readonly weekly: readonly DeliveryWeek[];
  readonly traffic: DeliveryTraffic | null;
}

const countsOf = (names: readonly string[]): Spec => obj(Object.fromEntries(names.map(name => [name, int])));
const STATS_KEYS: Record<string, Spec> = {
  mergedPrs: int,
  medianLeadTimeMs: nullableInt,
  p90LeadTimeMs: nullableInt,
  medianLinesChanged: nullableInt,
  sizes: countsOf(SIZE_BUCKETS.map(item => item.bucket)),
  types: countsOf(COMMIT_TYPES),
};

/** The exact public shape of `delivery.json`; every key and type, at every depth. */
const DELIVERY_SPEC: Spec = obj({
  schemaVersion: int,
  generatedAt: str(INSTANT),
  repo: str(REPOSITORY),
  since: nullableStr(DATE),
  firstMergedDate: nullableStr(DATE),
  lastMergedDate: nullableStr(DATE),
  sizeBuckets: arr(obj({ bucket: str(/^(xs|s|m|l|xl)$/), minLines: int, maxLines: nullableInt })),
  totals: obj(STATS_KEYS),
  daily: arr(obj({ date: str(DATE), ...STATS_KEYS })),
  weekly: arr(obj({ week: str(DATE), ...STATS_KEYS })),
  traffic: nullableObj({
    asOf: str(INSTANT),
    firstDate: nullableStr(DATE),
    lastDate: nullableStr(DATE),
    daily: arr(obj({ date: str(DATE), views: int, uniques: int })),
    weekly: arr(obj({ week: str(DATE), days: int, views: int, uniques: int })),
  }),
});

/** Refuse a summary that is not exactly the closed public schema. */
export function assertDeliverySummary(summary: unknown): asserts summary is DeliverySummary {
  assertMatches(DELIVERY_SPEC, summary, "delivery");
  if ((summary as DeliverySummary).schemaVersion !== DELIVERY_SCHEMA_VERSION) throw new Error("delivery.schemaVersion must be 1.");
}
