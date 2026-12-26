import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { object } from "./packageJson";
import {
  EVENT_KINDS,
  type EventKind,
  listSweeps,
  PHASE,
  type RepoEntry,
  readJson,
  type SweepEvent,
  type SweepStatus,
  sweepsDirectory,
  type Verdict,
  writeJson,
} from "./sweepLedger";
import { normalizeReviewer, oneOf, PULL_REQUEST, parseEvent, sweepReport, text } from "./sweeps";

/** Resolutions sit beside the ledgers, since one can close a cause seen across many sweeps. */
function resolutionsDirectory(root: string): string {
  return path.join(path.dirname(sweepsDirectory(root)), "resolutions");
}

function isResolution(value: unknown): value is Resolution {
  const resolution = object(value);
  return ["kind", "cause", "resolution", "at"].every(field => typeof resolution?.[field] === "string");
}

/** How a recurring cause was resolved: a fix, guidance, or a recorded decision. */
export interface Resolution {
  readonly kind: EventKind;
  readonly cause: string;
  readonly resolution: string;
  readonly pr?: string;
  readonly at: string;
}

/** Record that a cause was resolved; retro stops listing it as recurring until it happens again. */
export function recordResolution(root: string, kind: string, cause: string, resolution: string, pr?: string, now = new Date()): Resolution {
  const event = parseEvent(oneOf(EVENT_KINDS, kind, "kind"), cause);
  if (event.detail !== undefined) throw new Error(`Name the cause alone, such as '${event.cause}', without a detail.`);
  if (pr !== undefined && !PULL_REQUEST.test(pr)) throw new Error("--pr must be a GitHub pull request URL.");
  const value: Resolution = {
    kind: event.kind,
    cause: event.cause,
    resolution: text(resolution, "resolution"),
    ...(pr !== undefined && { pr }),
    at: now.toISOString(),
  };
  // A unique file per resolution, so concurrent writers never overwrite each other.
  writeJson(path.join(resolutionsDirectory(root), `${now.getTime()}-${randomUUID()}.json`), value);
  return value;
}

/** Every recorded resolution, oldest first. */
function listResolutions(root: string): Resolution[] {
  const directory = resolutionsDirectory(root);
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter(name => name.endsWith(".json"))
    .map(name => readJson(path.join(directory, name), isResolution))
    .sort((left, right) => left.at.localeCompare(right.at));
}

/** Synonymous provider-specific causes normalized to one shared cause in retro and warnings. */
const CAUSE_ALIASES = new Map<string, string>([
  ["codex-quota", "reviewer-quota"],
  ["agy-quota", "reviewer-quota"],
  ["claude-quota", "reviewer-quota"],
  ["opencode-quota", "reviewer-quota"],
  ["codex-unavailable", "reviewer-unavailable"],
  ["agy-unavailable", "reviewer-unavailable"],
  ["claude-unavailable", "reviewer-unavailable"],
  ["opencode-unavailable", "reviewer-unavailable"],
]);

/** Normalize synonymous provider-specific friction causes so retro groups them together. */
export function canonicalCause(cause: string): string {
  return CAUSE_ALIASES.get(cause) ?? cause;
}

/** Causes earlier ledgers used, by kind, so a new spelling of an old cause can be caught. */
export function knownCauses(root: string): Map<EventKind, Set<string>> {
  const known = new Map<EventKind, Set<string>>();
  for (const { repos } of listSweeps(root)) {
    for (const event of repos.flatMap(entry => entry.events)) {
      const causes = known.get(event.kind) ?? new Set<string>();
      causes.add(canonicalCause(event.cause));
      known.set(event.kind, causes);
    }
  }
  return known;
}

export interface RetroOptions {
  branches?: string[];
  /** Newest sweeps to read when no branches are named. */
  last?: number;
  /** A cause recurs when it reaches this many repositories... */
  minRepos?: number;
  /** ...or this many sweeps. */
  minSweeps?: number;
  /** When true, also keep unresolved recurring causes from sweeps older than `last`. */
  includeOlderUnresolved?: boolean;
}

export interface Recurrence {
  readonly kind: EventKind;
  readonly cause: string;
  readonly occurrences: number;
  readonly repos: string[];
  readonly sweeps: string[];
  readonly details: string[];
  /** When it last happened. */
  readonly lastSeen: string;
  /** The newest resolution recorded after it last happened. */
  readonly resolution?: Resolution;
}

export interface Retro {
  readonly sweeps: string[];
  /** Causes that recur across repositories or sweeps and have no resolution since: each needs a lesson, fix, or recorded decision. */
  readonly recurring: Recurrence[];
  /** Recurring causes resolved after they last happened. */
  readonly resolved: Recurrence[];
  readonly isolated: Recurrence[];
  readonly reviews: { verdicts: Partial<Record<Verdict, number>>; reviewers: Record<string, number> };
  /** Entries left pending, in progress, blocked, or with an open PR. */
  readonly unfinished: Array<{ branch: string; repo: string; status: SweepStatus; reason?: string; pr?: string }>;
}

/** One cause's occurrences while retro reads the ledgers. */
interface CauseGroup {
  readonly kind: EventKind;
  readonly cause: string;
  occurrences: number;
  readonly repos: Set<string>;
  readonly sweeps: Set<string>;
  readonly details: string[];
  lastSeen: string;
}

/** Count one friction event under its kind and canonical cause. */
function addEvent(groups: Map<string, CauseGroup>, branch: string, repo: string, event: SweepEvent): void {
  const cause = canonicalCause(event.cause);
  const key = `${event.kind}:${cause}`;
  const group = groups.get(key) ?? {
    kind: event.kind,
    cause,
    occurrences: 0,
    repos: new Set(),
    sweeps: new Set(),
    details: [],
    lastSeen: event.at,
  };
  group.occurrences++;
  if (event.at > group.lastSeen) group.lastSeen = event.at;
  group.repos.add(repo);
  group.sweeps.add(branch);
  if (event.detail) group.details.push(`${branch} ${repo}: ${event.detail}`);
  groups.set(key, group);
}

/** Count an entry's review verdict and canonical reviewer. */
function tallyReview(reviews: Retro["reviews"], entry: RepoEntry): void {
  if (entry.verdict) reviews.verdicts[entry.verdict] = (reviews.verdicts[entry.verdict] ?? 0) + 1;
  if (entry.reviewer) {
    const reviewer = normalizeReviewer(entry.reviewer);
    reviews.reviewers[reviewer] = (reviews.reviewers[reviewer] ?? 0) + 1;
  }
}

/** An entry left pending, in progress, blocked, or with an open PR; undefined once it is done. */
function unfinishedEntry(branch: string, entry: RepoEntry): Retro["unfinished"][number] | undefined {
  if (PHASE[entry.status] === "done") return undefined;
  return {
    branch,
    repo: entry.repo,
    status: entry.status,
    ...(entry.reason && { reason: entry.reason }),
    ...(entry.pr && { pr: entry.pr }),
  };
}

/** A group as reported, with the newest resolution recorded after it last happened. */
function recurrence(group: CauseGroup, resolutions: Resolution[]): Recurrence {
  const resolution = resolutions.filter(entry => entry.kind === group.kind && canonicalCause(entry.cause) === group.cause && entry.at > group.lastSeen).at(-1);
  return {
    kind: group.kind,
    cause: group.cause,
    occurrences: group.occurrences,
    repos: [...group.repos].sort(),
    sweeps: [...group.sweeps].sort(),
    details: group.details,
    lastSeen: group.lastSeen,
    ...(resolution && { resolution }),
  };
}

function sortRecurrences(items: Recurrence[]): Recurrence[] {
  return items.sort((left, right) => right.occurrences - left.occurrences || `${left.kind}:${left.cause}`.localeCompare(`${right.kind}:${right.cause}`));
}

function collectGroups(reports: readonly ReturnType<typeof listSweeps>[number][]): Map<string, CauseGroup> {
  const groups = new Map<string, CauseGroup>();
  for (const { sweep, repos } of reports) {
    for (const entry of repos) {
      for (const event of entry.events) addEvent(groups, sweep.branch, entry.repo, event);
    }
  }
  return groups;
}

/** Group friction across sweeps so recurring causes surface as lesson candidates. */
export function retro(root: string, options: RetroOptions = {}): Retro {
  const { branches = [], last = 5, minRepos = 2, minSweeps = 2, includeOlderUnresolved = false } = options;
  const allReports = branches.length > 0 ? branches.map(branch => sweepReport(root, branch)) : listSweeps(root);
  const reports = branches.length > 0 ? allReports : allReports.slice(0, last);
  const groups = collectGroups(reports);
  const reviews: Retro["reviews"] = { verdicts: {}, reviewers: {} };
  const unfinished: Retro["unfinished"] = [];
  for (const { sweep, repos } of reports) {
    for (const entry of repos) {
      tallyReview(reviews, entry);
      const remaining = unfinishedEntry(sweep.branch, entry);
      if (remaining) unfinished.push(remaining);
    }
  }
  const resolutions = listResolutions(root);
  const recurrences = sortRecurrences([...groups.values()].map(group => recurrence(group, resolutions)));
  const recurs = (group: Recurrence) => group.repos.length >= minRepos || group.sweeps.length >= minSweeps;
  const recurring = recurrences.filter(group => recurs(group) && !group.resolution);
  if (includeOlderUnresolved && branches.length === 0 && allReports.length > reports.length) {
    const seenKeys = new Set(recurring.map(group => `${group.kind}:${group.cause}`));
    const older = [...collectGroups(allReports).values()]
      .map(group => recurrence(group, resolutions))
      .filter(group => recurs(group) && !group.resolution && !seenKeys.has(`${group.kind}:${group.cause}`));
    recurring.push(...older);
    sortRecurrences(recurring);
  }
  const recurringKeys = new Set(recurring.map(group => `${group.kind}:${group.cause}`));
  return {
    sweeps: reports.map(({ sweep }) => sweep.branch),
    recurring,
    resolved: recurrences.filter(group => recurs(group) && group.resolution && !recurringKeys.has(`${group.kind}:${group.cause}`)),
    isolated: recurrences.filter(group => !recurs(group) && !recurringKeys.has(`${group.kind}:${group.cause}`)),
    reviews,
    unfinished,
  };
}
