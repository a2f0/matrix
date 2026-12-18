import { addDays } from "../../../skills/merged-commits/scripts/day";
import { isDate } from "../contributions/history";

/**
 * The profile repository's record of each repository's daily page views and
 * unique visitors, which its web page charts. GitHub keeps only the last 14
 * days of traffic, so every run merges that window into the days already
 * recorded. The profile repository's `src/traffic.ts` validates the same
 * shape, and its tests and site build fail on a file it cannot read, so a
 * change here ships there too.
 */
export const TRAFFIC_FILE = "traffic/views.json";

export interface DayTraffic {
  /** Page views that day. */
  views: number;
  /** Distinct visitors that day, as GitHub counts them for the one repository. */
  uniques: number;
}

/** One day's traffic by repository, `owner/name`, listing only the repositories with any views. */
type RepositoryTraffic = Record<string, DayTraffic>;

export interface Traffic {
  schemaVersion: 1;
  /** When the latest run finished fetching; no day is after its UTC date. */
  asOf: string;
  /** UTC calendar days, as GitHub buckets traffic. */
  days: Record<string, RepositoryTraffic>;
}

/** A GitHub repository's `owner/name`, neither part only dots. */
const REPOSITORY = /^(?!\.+\/)[A-Za-z0-9_.-]+\/(?!\.+$)[A-Za-z0-9_.-]+$/;

/** A UTC instant as `Date.toISOString` writes it, with optional fractional seconds. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

function isCount(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isTraffic(value: unknown): value is DayTraffic {
  if (typeof value !== "object" || value === null) return false;
  const { views, uniques } = value as Record<string, unknown>;
  return isCount(views) && isCount(uniques);
}

function invalidRepositories(date: string, repositories: unknown): string | undefined {
  if (typeof repositories !== "object" || repositories === null || Array.isArray(repositories)) return `days.${date} must be an object of repositories`;
  for (const [repo, traffic] of Object.entries(repositories)) {
    if (!REPOSITORY.test(repo)) return `days.${date} has an invalid repository '${repo}'; use owner/name`;
    if (!isTraffic(traffic)) return `days.${date}["${repo}"] needs non-negative integer views and uniques`;
  }
  return undefined;
}

function isInstant(asOf: unknown): asOf is string {
  return typeof asOf === "string" && ISO_INSTANT.test(asOf) && isDate(asOf.slice(0, 10)) && !Number.isNaN(Date.parse(asOf));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidTraffic(value: unknown): string | undefined {
  if (!isRecord(value)) return "it must be a JSON object";
  const { schemaVersion, asOf, days } = value;
  if (schemaVersion !== 1) return "schemaVersion must be 1";
  if (!isInstant(asOf)) return "asOf must be an ISO 8601 instant";
  if (!isRecord(days)) return "days must be an object";
  return invalidDay(days, asOf.slice(0, 10));
}

function invalidDay(days: Record<string, unknown>, last: string): string | undefined {
  for (const [date, repositories] of Object.entries(days)) {
    if (!isDate(date)) return `days has an invalid date '${date}'`;
    if (date > last) return `days.${date} is after the UTC date of asOf (${last})`;
    const problem = invalidRepositories(date, repositories);
    if (problem) return problem;
  }
  return undefined;
}

export function parseTraffic(text: string, file: string): Traffic {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} is not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const problem = invalidTraffic(value);
  if (problem) throw new Error(`${file}: ${problem}.`);
  return value as Traffic;
}

/** One day of GitHub's `traffic/views` response: a UTC midnight and that day's counts. */
interface ViewsDay {
  timestamp: string;
  count: number;
  uniques: number;
}

/** GitHub's daily traffic for one repository, by UTC date, checked so a changed response fails rather than records nonsense. */
export function parseViews(repo: string, response: unknown): Map<string, DayTraffic> {
  const views = (response as { views?: unknown } | null)?.views;
  if (!Array.isArray(views)) throw new Error(`GitHub returned no daily views for ${repo}.`);
  const days = new Map<string, DayTraffic>();
  for (const day of views as ViewsDay[]) {
    const date = typeof day?.timestamp === "string" && /^\d{4}-\d{2}-\d{2}T00:00:00Z$/.test(day.timestamp) ? day.timestamp.slice(0, 10) : "";
    if (!isDate(date) || !isCount(day.count) || !isCount(day.uniques))
      throw new Error(`GitHub returned an unexpected day of views for ${repo}: ${JSON.stringify(day)}`);
    days.set(date, { views: day.count, uniques: day.uniques });
  }
  return days;
}

/**
 * GitHub's days with every day between the first and last it reported that it
 * left out counted as no views, so a quiet day inside its window is recorded
 * as one and replaces an earlier count. Days beyond what it reported are never
 * touched, so a stored day at the window's edge survives whatever date
 * GitHub's window ends on.
 */
export function fillWindow(days: Map<string, DayTraffic>): Map<string, DayTraffic> {
  const dates = [...days.keys()].sort();
  const filled = new Map<string, DayTraffic>();
  if (dates.length === 0) return filled;
  for (let date = dates[0]!; date <= dates.at(-1)!; date = addDays(date, 1)) filled.set(date, days.get(date) ?? { views: 0, uniques: 0 });
  return filled;
}

function sortedKeys<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map(key => [key, record[key]!]),
  );
}

/** Set one repository's traffic on one day, dropping it from a day without views. */
function recordDay(days: Record<string, RepositoryTraffic>, asOf: string, repo: string, date: string, traffic: DayTraffic) {
  const last = asOf.slice(0, 10);
  // A day GitHub reports after the fetch's own UTC date would make the file invalid; it cannot happen with a correct clock.
  if (date > last) throw new Error(`GitHub reported ${repo} traffic on ${date}, after the fetch's UTC date (${last}); check this machine's clock.`);
  const repositories = days[date] ?? {};
  days[date] = repositories;
  if (traffic.views > 0 || traffic.uniques > 0) repositories[repo] = traffic;
  else delete repositories[repo];
}

/**
 * The history with each repository's fetched days replacing what it held for
 * those days, keeping every other day and repository. A fetched day without
 * views drops the repository from that day, and every fetched day is kept,
 * empty or not, so the history shows which days were looked at.
 */
export function recordTraffic(history: Traffic | null, asOf: string, fetched: Map<string, Map<string, DayTraffic>>): Traffic {
  const days: Record<string, RepositoryTraffic> = Object.fromEntries(
    Object.entries(history?.days ?? {}).map(([date, repositories]) => [date, { ...repositories }]),
  );
  for (const [repo, repoDays] of fetched) {
    for (const [date, traffic] of repoDays) recordDay(days, asOf, repo, date, traffic);
  }
  return { schemaVersion: 1, asOf, days: sortedKeys(Object.fromEntries(Object.entries(days).map(([date, repositories]) => [date, sortedKeys(repositories)]))) };
}

/** Two-space JSON with one line per day, so a run's diff shows only the days it changed. */
export function serializeTraffic(traffic: Traffic): string {
  const days = Object.entries(traffic.days).map(([date, repositories]) => {
    const counts = Object.entries(repositories).map(([repo, day]) => `${JSON.stringify(repo)}: { "views": ${day.views}, "uniques": ${day.uniques} }`);
    return `    ${JSON.stringify(date)}: ${counts.length === 0 ? "{}" : `{ ${counts.join(", ")} }`}`;
  });
  const body = days.length === 0 ? "{}" : `{\n${days.join(",\n")}\n  }`;
  return `{\n  "schemaVersion": 1,\n  "asOf": ${JSON.stringify(traffic.asOf)},\n  "days": ${body}\n}\n`;
}
