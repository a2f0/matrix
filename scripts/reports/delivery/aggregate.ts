import { median, percentile } from "../reviews/stats";
import { groupSorted, weekStart } from "../shared/publish";
import type { Traffic } from "../traffic/history";
import type { MergedPr } from "./prs";
import {
  COMMIT_TYPES,
  type CommitType,
  DELIVERY_SCHEMA_VERSION,
  type DeliveryStats,
  type DeliverySummary,
  type DeliveryTraffic,
  SIZE_BUCKETS,
  type SizeBucket,
  type TrafficDay,
} from "./schema";

const COUNTED_TYPES: ReadonlySet<string> = new Set(COMMIT_TYPES.filter(type => type !== "other"));
/** `type`, `type(scope)`, either with `!`, then a colon. */
const CONVENTIONAL = /^\s*([A-Za-z]+)(?:\([^)]*\))?!?:/;

/** A title's Conventional Commit type, or `other` for any type not tracked on its own and any title without one. */
export function commitType(title: string): CommitType {
  const type = CONVENTIONAL.exec(title)?.[1]?.toLowerCase();
  return type && COUNTED_TYPES.has(type) ? (type as CommitType) : "other";
}

export function sizeBucket(linesChanged: number): SizeBucket {
  return SIZE_BUCKETS.find(item => item.maxLines === null || linesChanged <= item.maxLines)!.bucket;
}

const leadTimeMs = (pr: MergedPr): number => Math.max(0, Date.parse(pr.mergedAt) - Date.parse(pr.createdAt));
const linesChanged = (pr: MergedPr): number => pr.additions + pr.deletions;
const mergedDate = (pr: MergedPr): string => pr.mergedAt.slice(0, 10);
const roundOrNull = (value: number | null): number | null => (value === null ? null : Math.round(value));

function counts<K extends string>(keys: readonly K[], values: readonly K[]): Record<K, number> {
  const out = Object.fromEntries(keys.map(key => [key, 0])) as Record<K, number>;
  for (const value of values) out[value] += 1;
  return out;
}

export function deliveryStats(prs: readonly MergedPr[]): DeliveryStats {
  const leads = prs.map(leadTimeMs).sort((a, b) => a - b);
  return {
    mergedPrs: prs.length,
    medianLeadTimeMs: roundOrNull(median(leads)),
    p90LeadTimeMs: percentile(leads, 0.9),
    medianLinesChanged: roundOrNull(median(prs.map(linesChanged))),
    sizes: counts(
      SIZE_BUCKETS.map(item => item.bucket),
      prs.map(pr => sizeBucket(linesChanged(pr))),
    ),
    types: counts(
      COMMIT_TYPES,
      prs.map(pr => commitType(pr.title)),
    ),
  };
}

/**
 * One repository's days from the profile repository's traffic history. A day
 * the history fetched without the repository had no views; days it never
 * fetched are left out rather than counted as zero.
 */
export function trafficTrend(traffic: Traffic | null, repo: string): DeliveryTraffic | null {
  if (!traffic) return null;
  const daily: TrafficDay[] = Object.keys(traffic.days)
    .sort()
    .map(date => ({ date, ...(traffic.days[date]![repo] ?? { views: 0, uniques: 0 }) }));
  const weekly = groupSorted(daily, day => weekStart(day.date)).map(([week, days]) => ({
    week,
    days: days.length,
    views: days.reduce((sum, day) => sum + day.views, 0),
    uniques: days.reduce((sum, day) => sum + day.uniques, 0),
  }));
  return { asOf: traffic.asOf, firstDate: daily[0]?.date ?? null, lastDate: daily.at(-1)?.date ?? null, daily, weekly };
}

/** Build the public delivery summary from merged pull requests and the repository's traffic history. */
export function buildDeliverySummary(input: {
  repo: string;
  since: string | null;
  prs: readonly MergedPr[];
  traffic: Traffic | null;
  now: Date;
}): DeliverySummary {
  const dates = input.prs.map(mergedDate).sort();
  return {
    schemaVersion: DELIVERY_SCHEMA_VERSION,
    generatedAt: input.now.toISOString(),
    repo: input.repo,
    since: input.since,
    firstMergedDate: dates[0] ?? null,
    lastMergedDate: dates.at(-1) ?? null,
    sizeBuckets: SIZE_BUCKETS.map(item => ({ ...item })),
    totals: deliveryStats(input.prs),
    daily: groupSorted(input.prs, mergedDate).map(([date, prs]) => ({ date, ...deliveryStats(prs) })),
    weekly: groupSorted(input.prs, pr => weekStart(mergedDate(pr))).map(([week, prs]) => ({ week, ...deliveryStats(prs) })),
    traffic: trafficTrend(input.traffic, input.repo),
  };
}
