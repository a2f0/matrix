import { existsSync, readFileSync } from "node:fs";

/**
 * The private, merged run history behind the public CI summary. GitHub keeps
 * Actions runs for about 90 days, so each run of `ci:report` merges
 * `agent-tool ci timings --json` exports into this store, keyed by run id and
 * attempt, and the summary is built from the store rather than from one
 * export. It holds no branch names, actors, or commits, only what the
 * aggregates need.
 */
interface TurboCounts {
  readonly hit: number;
  readonly miss: number;
  readonly bypass: number;
}

interface StoredJob {
  readonly name: string;
  readonly lane: string;
  readonly conclusion: string | null;
  readonly durationMs: number | null;
}

export interface StoredRun {
  readonly id: number;
  readonly attempt: number;
  readonly event: string;
  readonly conclusion: string | null;
  readonly createdAt: string;
  /** When GitHub last changed the run, so the newer of two copies of one attempt wins a merge. */
  readonly updatedAt: string | null;
  /** The `--gate` job name these timings were measured against (`undefined` for legacy stored runs). */
  readonly gate?: string | null;
  readonly wallMs: number | null;
  readonly startLagMs: number | null;
  readonly lastToFinish: string | null;
  readonly turbo: TurboCounts | null;
  readonly jobs: readonly StoredJob[];
}

export interface RunStore {
  readonly schemaVersion: 1;
  readonly repo: string;
  readonly workflow: string;
  /**
   * The first day of an export that stopped before its oldest run (its limit,
   * or GitHub's listing cap), so the next run reads from there again instead
   * of only the last two days; null once an export covered its whole window.
   */
  readonly pendingSince: string | null;
  readonly runs: readonly StoredRun[];
}

/** The fields of one `agent-tool ci timings --json` export (schemaVersion 1) that the store keeps. */
export interface TimingsExport {
  readonly repo: string;
  readonly workflow: string;
  /** The first UTC day the export read, or null when it read the latest runs instead. */
  readonly since: string | null;
  readonly complete: boolean;
  readonly skipped: number;
  readonly runs: readonly StoredRun[];
}

/** One parsed line of `agent-tool ci timings --json --jsonl` output. */
export type TimingsJsonlRecord =
  | { readonly type: "run"; readonly run: StoredRun }
  | { readonly type: "summary"; readonly since: string | null; readonly complete: boolean; readonly skipped: number };

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const nullableString = (value: unknown): string | null => (typeof value === "string" ? value : null);
const nullableCount = (value: unknown): number | null => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : null);

function parseTurbo(value: unknown): TurboCounts | null {
  if (!isRecord(value)) return null;
  const [hit, miss, bypass] = [nullableCount(value.hit), nullableCount(value.miss), nullableCount(value.bypass)];
  return hit === null || miss === null || bypass === null ? null : { hit, miss, bypass };
}

function parseJob(value: unknown): StoredJob {
  if (!isRecord(value) || typeof value.name !== "string") throw new Error("a job without a name");
  return {
    name: value.name,
    lane: typeof value.lane === "string" ? value.lane : value.name,
    conclusion: nullableString(value.conclusion),
    durationMs: nullableCount(value.durationMs),
  };
}

function requireRunIdentity(value: Record<string, unknown>): void {
  if (!Number.isSafeInteger(value.id) || !Number.isSafeInteger(value.attempt) || (value.attempt as number) < 1) {
    throw new Error("a run without a numeric id and attempt");
  }
  if (typeof value.createdAt !== "string" || Number.isNaN(Date.parse(value.createdAt))) throw new Error(`run ${value.id} has no createdAt`);
}

function parseGateField(value: Record<string, unknown>, context: string): string | null | undefined {
  if (!("gate" in value) || value.gate === undefined) return undefined;
  if (value.gate !== null && typeof value.gate !== "string") throw new Error(`${context} has an invalid gate`);
  return value.gate;
}

function parseRun(value: unknown, inheritedGate?: string | null): StoredRun {
  if (!isRecord(value)) throw new Error("a run that is not an object");
  requireRunIdentity(value);
  const ownGate = parseGateField(value, `run ${value.id}`);
  const gate = ownGate === undefined ? inheritedGate : ownGate;
  return {
    id: value.id as number,
    attempt: value.attempt as number,
    event: typeof value.event === "string" ? value.event : "unknown",
    conclusion: nullableString(value.conclusion),
    createdAt: value.createdAt as string,
    updatedAt: typeof value.updatedAt === "string" && !Number.isNaN(Date.parse(value.updatedAt)) ? value.updatedAt : null,
    ...(gate !== undefined ? { gate } : {}),
    wallMs: nullableCount(value.wallMs),
    startLagMs: nullableCount(value.startLagMs),
    lastToFinish: nullableString(value.lastToFinish),
    turbo: parseTurbo(value.turbo),
    jobs: Array.isArray(value.jobs) ? value.jobs.map(parseJob) : [],
  };
}

const dayOrNull = (value: unknown): string | null => (typeof value === "string" && DAY.test(value) ? value : null);

function exportHeader(value: unknown, expectedRepo: string, source: string): Omit<TimingsExport, "runs"> & { gate?: string | null; runs: unknown[] } {
  if (!isRecord(value) || value.schemaVersion !== 1) throw new Error(`${source} is not an agent-tool ci timings export (schemaVersion 1).`);
  if (value.repo !== expectedRepo) throw new Error(`${source} describes ${String(value.repo)}, not ${expectedRepo}.`);
  if (typeof value.workflow !== "string" || !Array.isArray(value.runs)) throw new Error(`${source} has no workflow or runs.`);
  const gate = parseGateField(value, source);
  return {
    repo: expectedRepo,
    workflow: value.workflow,
    ...(gate !== undefined ? { gate } : {}),
    since: dayOrNull(value.since),
    complete: value.complete === true,
    skipped: nullableCount(value.skipped) ?? 0,
    runs: value.runs,
  };
}

function parseJsonlRun(value: Record<string, unknown>, expectedRepo: string, expectedWorkflow: string, source: string): TimingsJsonlRecord {
  if (value.repo !== undefined && value.repo !== expectedRepo) throw new Error(`${source} describes ${String(value.repo)}, not ${expectedRepo}.`);
  if (value.workflow !== undefined && value.workflow !== expectedWorkflow) {
    throw new Error(`${source} describes workflow ${String(value.workflow)}, not ${expectedWorkflow}.`);
  }
  const gate = parseGateField(value, source);
  try {
    return { type: "run", run: parseRun(value.run, gate) };
  } catch (error) {
    throw new Error(`${source} has ${error instanceof Error ? error.message : String(error)}.`);
  }
}

function parseJsonlSummary(value: Record<string, unknown>, expectedRepo: string, expectedWorkflow: string, source: string): TimingsJsonlRecord {
  if (value.schemaVersion !== 1) throw new Error(`${source} is not an agent-tool ci timings export (schemaVersion 1).`);
  if (value.repo !== expectedRepo) throw new Error(`${source} describes ${String(value.repo)}, not ${expectedRepo}.`);
  if (value.workflow !== expectedWorkflow) throw new Error(`${source} describes workflow ${String(value.workflow)}, not ${expectedWorkflow}.`);
  return { type: "summary", since: dayOrNull(value.since), complete: value.complete === true, skipped: nullableCount(value.skipped) ?? 0 };
}

/** Parse one line from `agent-tool ci timings --json --jsonl`, refusing mismatched repositories or workflows. */
export function parseTimingsJsonlLine(line: string, expectedRepo: string, expectedWorkflow: string, source: string): TimingsJsonlRecord {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new Error(`${source} contains non-JSON output.`);
  }
  if (!isRecord(value)) throw new Error(`${source} contains a non-object JSONL record.`);
  if (value.type === "run") return parseJsonlRun(value, expectedRepo, expectedWorkflow, source);
  if (value.type === "summary") return parseJsonlSummary(value, expectedRepo, expectedWorkflow, source);
  throw new Error(`${source} contains an unexpected JSONL record type '${String(value.type)}'.`);
}

/**
 * Serialize finished runs from `store` that were measured against `gate` into a
 * compact `--known` file for `agent-tool ci timings --json`, keeping only
 * identity, conclusion, and non-null Turbo counts (omitting `turbo` when null
 * so `--turbo-cache` still populates runs that have not had their logs read
 * yet). Legacy runs without a recorded `gate` and runs timed against another
 * gate are excluded so they get refreshed.
 */
export function serializeKnownRuns(store: RunStore, gate: string | null): string | null {
  const known = store.runs
    .filter(run => run.conclusion !== null && run.conclusion !== "" && run.gate === gate)
    .map(run => ({
      id: run.id,
      attempt: run.attempt,
      conclusion: run.conclusion,
      ...(run.turbo ? { turbo: run.turbo } : {}),
    }));
  if (known.length === 0) return null;
  return `${JSON.stringify({ repo: store.repo, workflow: store.workflow, gate, runs: known })}\n`;
}

/** Read an `agent-tool ci timings --json` export, refusing any other schema or repository. */
export function parseTimingsExport(text: string, expectedRepo: string, source: string): TimingsExport {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${source} is not JSON.`);
  }
  const { gate, runs, ...header } = exportHeader(value, expectedRepo, source);
  try {
    return { ...header, runs: runs.map(item => parseRun(item, gate)) };
  } catch (error) {
    throw new Error(`${source} has ${error instanceof Error ? error.message : String(error)}.`);
  }
}

const runKey = (run: StoredRun): string => `${run.id}:${run.attempt}`;
const presenceDiff = (a: boolean, b: boolean): number => Number(a) - Number(b);

/**
 * Whether `previous` is a newer copy of the same attempt than `run`: GitHub
 * changed it later, or, without both times, it has a conclusion `run` lacks.
 * When both represent the same finished state, a copy carrying gate provenance
 * beats a legacy ungated copy; otherwise the incoming copy wins so gate updates
 * replace stale timings.
 */
function isNewer(previous: StoredRun, run: StoredRun): boolean {
  if (previous.updatedAt && run.updatedAt) {
    const diff = Date.parse(previous.updatedAt) - Date.parse(run.updatedAt);
    if (diff !== 0) return diff > 0;
  }
  const byConclusion = presenceDiff(previous.conclusion !== null, run.conclusion !== null);
  if (byConclusion !== 0) return byConclusion > 0;
  const byUpdated = presenceDiff(previous.updatedAt !== null, run.updatedAt !== null);
  if (byUpdated !== 0) return byUpdated > 0;
  return previous.gate !== undefined && run.gate === undefined;
}

function mergeOne(previous: StoredRun | undefined, run: StoredRun): StoredRun {
  if (!previous) return run;
  const [newer, older] = isNewer(previous, run) ? [previous, run] : [run, previous];
  // Only `--turbo-cache` exports carry Turbo counts, so keep them when the newer copy lacks them.
  return newer.turbo === null && older.turbo ? { ...newer, turbo: older.turbo } : newer;
}

/**
 * Merge runs into stored ones by run id and attempt. Of two copies of one
 * attempt the newer wins (a run may have been listed while in progress), and
 * on a tie the incoming copy.
 */
export function mergeRuns(stored: readonly StoredRun[], incoming: readonly StoredRun[]): StoredRun[] {
  const merged = new Map(stored.map(run => [runKey(run), run]));
  for (const run of incoming) merged.set(runKey(run), mergeOne(merged.get(runKey(run)), run));
  return [...merged.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id || b.attempt - a.attempt);
}

/** The earlier of two optional days. */
export const earlierDay = (a: string | null, b: string | null): string | null => (a === null ? b : b === null || a < b ? a : b);

/**
 * The store's `pendingSince` after an export of the window starting `since`:
 * an incomplete export leaves its window pending, and a complete one clears
 * any pending window it covered.
 */
export function pendingAfter(pending: string | null, since: string | null, complete: boolean): string | null {
  if (!complete) return earlierDay(pending, since);
  // An export of the latest runs (no since) covers no particular window.
  return since !== null && pending !== null && since <= pending ? null : pending;
}

/** Each run's latest attempt the store has seen. */
export function latestAttempts(runs: readonly StoredRun[]): StoredRun[] {
  const latest = new Map<number, StoredRun>();
  for (const run of runs) {
    const previous = latest.get(run.id);
    if (!previous || run.attempt > previous.attempt) latest.set(run.id, run);
  }
  return [...latest.values()];
}

/** Parse a stored history; a store from another repository or workflow is refused rather than mixed in. */
export function parseRunStore(text: string, repo: string, workflow: string, source: string): RunStore {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${source} is not JSON.`);
  }
  if (!isRecord(value) || value.schemaVersion !== 1 || !Array.isArray(value.runs)) throw new Error(`${source} is not a ci:report run store.`);
  if (value.repo !== repo || value.workflow !== workflow)
    throw new Error(`${source} holds ${String(value.repo)} ${String(value.workflow)}, not ${repo} ${workflow}.`);
  return {
    schemaVersion: 1,
    repo,
    workflow,
    pendingSince: dayOrNull(value.pendingSince),
    runs: value.runs.map(item => parseRun(item)),
  };
}

export function readRunStore(file: string, repo: string, workflow: string): RunStore {
  if (!existsSync(file)) return { schemaVersion: 1, repo, workflow, pendingSince: null, runs: [] };
  return parseRunStore(readFileSync(file, "utf8"), repo, workflow, file);
}

export function serializeRunStore(store: RunStore): string {
  return `${JSON.stringify(store)}\n`;
}

/** The oldest UTC day GitHub still keeps runs for. */
function retentionFloor(now: Date, retentionDays: number): string {
  return new Date(now.getTime() - retentionDays * 86_400_000).toISOString().slice(0, 10);
}

/**
 * A pending window clipped to what GitHub still keeps, so a window that aged
 * out of retention cannot stay pending forever.
 */
export function livePending(pending: string | null, now: Date, retentionDays: number): string | null {
  const floor = retentionFloor(now, retentionDays);
  return pending !== null && pending < floor ? floor : pending;
}

/**
 * The first UTC day the next export must read: the retention window on a
 * first run, otherwise `lookbackDays` before the newest stored run, so re-runs
 * of recent runs and runs that were still in progress are read again. An
 * earlier export that stopped short (`pendingSince`) is read again from its
 * own start, as far back as GitHub still keeps runs.
 */
export function nextSince(store: Pick<RunStore, "runs" | "pendingSince">, now: Date, retentionDays: number, lookbackDays: number): string {
  const floor = retentionFloor(now, retentionDays);
  if (store.runs.length === 0) return floor;
  const newest = store.runs.reduce((latest, run) => Math.max(latest, Date.parse(run.createdAt)), 0);
  const recent = new Date(newest - lookbackDays * 86_400_000).toISOString().slice(0, 10);
  return livePending(earlierDay(store.pendingSince, recent), now, retentionDays)!;
}
