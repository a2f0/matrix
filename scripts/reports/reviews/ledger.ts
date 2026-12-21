import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  EFFORTS,
  KNOWN_FAILURE_REASONS,
  LEDGER_CALLERS,
  MODEL_PATTERN,
  REVIEWERS,
  type ReviewCaller,
  type ReviewEffort,
  type ReviewerName,
  type ReviewVerdict,
  VERDICTS,
  VERSION_PATTERN,
} from "./schema";

const ABANDONED_GRACE_MS = 60_000;
const DATE_DIR_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_EVENT_BYTES = 1024 * 1024;
const OID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

interface RawStartedEvent {
  readonly event: "started";
  readonly id: string;
  readonly at: string;
  readonly source: "live" | "backfill";
  readonly repo: string | null;
  readonly branch: string | null;
  readonly prNumber: number | null;
  readonly reviewer: ReviewerName;
  readonly requestedModel: string | null;
  readonly effort: ReviewEffort;
  readonly baseCommit: string | null;
  readonly headCommit: string;
  readonly timeoutMs: number;
  readonly maxAttempts: number;
  readonly agentToolVersion: string | null;
  readonly requestedBy: ReviewCaller;
  readonly diffBytes: number | null;
}

interface RawFinishedEvent {
  readonly event: "finished";
  readonly id: string;
  readonly at: string;
  readonly source: "live" | "backfill";
  readonly durationMs: number | null;
  readonly actualModel: string | null;
  readonly outcome: { readonly status: "reviewed"; readonly verdict: ReviewVerdict } | { readonly status: "failed"; readonly reason: string };
  readonly costUsd?: number | null;
  readonly attemptCount: number | null;
  readonly usage: RunUsage | null;
}

/** Token counts from a finished event's `usage`; missing sub-fields count as 0. */
export interface RunUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
}

export interface RawCarriedEvent {
  readonly event: "carried";
  readonly id: string;
  readonly at: string;
  readonly source: "live" | "backfill";
  readonly repo: string | null;
  readonly branch: string | null;
  readonly reviewedHead: string;
  readonly head: string;
}

export type PairedReviewRun = {
  readonly id: string;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly source: "live" | "backfill";
  readonly repo: string | null;
  readonly branch: string | null;
  readonly prNumber: number | null;
  readonly reviewer: ReviewerName;
  readonly actualModel: string | null;
  readonly effort: ReviewEffort;
  readonly headCommit: string;
  readonly durationMs: number | null;
  readonly costUsd: number | null;
  readonly agentToolVersion: string | null;
  readonly requestedBy: ReviewCaller;
  readonly diffBytes: number | null;
  readonly attemptCount: number | null;
  readonly usage: RunUsage | null;
} & (
  | { readonly status: "reviewed"; readonly verdict: ReviewVerdict }
  | { readonly status: "failed"; readonly reason: string }
  | { readonly status: "abandoned" | "in-progress" }
);

export interface LoadedLedger {
  readonly runs: readonly PairedReviewRun[];
  readonly carried: readonly RawCarriedEvent[];
  readonly skippedFiles: number;
  readonly eventFilesRead: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function finiteNonNegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function validIso(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function sanitizeSafeToken(value: unknown, pattern: RegExp): string | null {
  const text = nullableString(value);
  return text && pattern.test(text) ? text : null;
}

function validOid(value: unknown): string | null {
  return typeof value === "string" && OID_PATTERN.test(value) ? value.toLowerCase() : null;
}

function parseSource(value: unknown): "live" | "backfill" | null {
  return value === "live" || value === "backfill" ? value : null;
}

function parseStarted(raw: Record<string, unknown>): RawStartedEvent | null {
  const id = nullableString(raw.id);
  const at = validIso(raw.at);
  const source = parseSource(raw.source);
  const headCommit = validOid(raw.headCommit);
  if (!id || !at || !source || !headCommit) return null;
  if (typeof raw.reviewer !== "string" || !REVIEWERS.has(raw.reviewer)) return null;
  if (typeof raw.effort !== "string" || !EFFORTS.has(raw.effort)) return null;
  return {
    event: "started",
    id,
    at,
    source,
    repo: nullableString(raw.repo),
    branch: nullableString(raw.branch),
    prNumber: typeof raw.prNumber === "number" && Number.isInteger(raw.prNumber) && raw.prNumber > 0 ? raw.prNumber : null,
    reviewer: raw.reviewer as ReviewerName,
    requestedModel: nullableString(raw.requestedModel),
    effort: raw.effort as ReviewEffort,
    baseCommit: validOid(raw.baseCommit),
    headCommit,
    timeoutMs: finiteNonNegative(raw.timeoutMs) ?? 600_000,
    maxAttempts: Math.max(1, Math.trunc(finiteNonNegative(raw.maxAttempts) ?? 2)),
    agentToolVersion: sanitizeSafeToken(raw.agentToolVersion, VERSION_PATTERN),
    requestedBy: parseCaller(raw.requestedBy),
    diffBytes: nonNegativeInteger(raw.diffBytes),
  };
}

function parseCaller(value: unknown): ReviewCaller {
  return typeof value === "string" && LEDGER_CALLERS.has(value) ? (value as ReviewCaller) : "unknown";
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function parseUsage(raw: unknown): RunUsage | null {
  if (!isRecord(raw)) return null;
  return {
    inputTokens: nonNegativeInteger(raw.inputTokens) ?? 0,
    outputTokens: nonNegativeInteger(raw.outputTokens) ?? 0,
    cacheReadTokens: nonNegativeInteger(raw.cacheReadTokens) ?? 0,
    cacheCreationTokens: nonNegativeInteger(raw.cacheCreationTokens) ?? 0,
  };
}

function parseOutcome(raw: unknown): RawFinishedEvent["outcome"] | null {
  if (!isRecord(raw)) return null;
  if (raw.status === "reviewed" && typeof raw.verdict === "string" && VERDICTS.has(raw.verdict)) {
    return { status: "reviewed", verdict: raw.verdict as ReviewVerdict };
  }
  if (raw.status === "failed" && typeof raw.reason === "string" && raw.reason.trim().length > 0) {
    const trimmed = raw.reason.trim();
    return { status: "failed", reason: KNOWN_FAILURE_REASONS.has(trimmed) ? trimmed : "internal" };
  }
  return null;
}

function parseFinished(raw: Record<string, unknown>): RawFinishedEvent | null {
  const id = nullableString(raw.id);
  const at = validIso(raw.at);
  const source = parseSource(raw.source);
  const outcome = parseOutcome(raw.outcome);
  if (!id || !at || !source || !outcome) return null;
  return {
    event: "finished",
    id,
    at,
    source,
    durationMs: finiteNonNegative(raw.durationMs),
    actualModel: sanitizeSafeToken(raw.actualModel, MODEL_PATTERN),
    outcome,
    costUsd: finiteNonNegative(raw.costUsd),
    attemptCount: Array.isArray(raw.attempts) && raw.attempts.length > 0 ? raw.attempts.length : null,
    usage: parseUsage(raw.usage),
  };
}

function parseCarried(raw: Record<string, unknown>): RawCarriedEvent | null {
  const id = nullableString(raw.id);
  const at = validIso(raw.at);
  const source = parseSource(raw.source);
  const reviewedHead = validOid(raw.reviewedHead);
  const head = validOid(raw.head);
  if (!id || !at || !source || !reviewedHead || !head) return null;
  return {
    event: "carried",
    id,
    at,
    source,
    repo: nullableString(raw.repo),
    branch: nullableString(raw.branch),
    reviewedHead,
    head,
  };
}

function parseEventText(text: string): RawStartedEvent | RawFinishedEvent | RawCarriedEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.schemaVersion !== 1) return null;
  if (parsed.event === "started") return parseStarted(parsed);
  if (parsed.event === "finished") return parseFinished(parsed);
  if (parsed.event === "carried") return parseCarried(parsed);
  return null;
}

function collectDateJsonFiles(dateDir: string): string[] {
  if (!lstatSync(dateDir).isDirectory()) return [];
  return readdirSync(dateDir)
    .sort()
    .filter(fileName => fileName.endsWith(".json"))
    .map(fileName => path.join(dateDir, fileName));
}

function collectEventFilePaths(dir: string): string[] {
  const v1 = path.join(dir, "v1");
  if (!existsSync(v1) || !lstatSync(v1).isDirectory()) return [];
  const files: string[] = [];
  for (const dateName of readdirSync(v1).sort()) {
    if (DATE_DIR_PATTERN.test(dateName)) files.push(...collectDateJsonFiles(path.join(v1, dateName)));
  }
  return files;
}

function preferLive<T extends { readonly source: "live" | "backfill" }>(existing: T | undefined, incoming: T): T {
  if (!existing) return incoming;
  return existing.source === "backfill" && incoming.source === "live" ? incoming : existing;
}

function pairStarted(started: RawStartedEvent, finished: RawFinishedEvent | undefined, nowMs: number): PairedReviewRun {
  const base = {
    id: started.id,
    startedAt: started.at,
    finishedAt: finished?.at ?? null,
    source: started.source,
    repo: started.repo,
    branch: started.branch,
    prNumber: started.prNumber,
    reviewer: started.reviewer,
    actualModel: finished?.actualModel ?? null,
    effort: started.effort,
    headCommit: started.headCommit,
    durationMs: finished?.durationMs ?? null,
    costUsd: finished?.costUsd ?? null,
    agentToolVersion: started.agentToolVersion,
    requestedBy: started.requestedBy,
    diffBytes: started.diffBytes,
    attemptCount: finished?.attemptCount ?? null,
    usage: finished?.usage ?? null,
  };
  if (finished) {
    return finished.outcome.status === "reviewed"
      ? { ...base, status: "reviewed", verdict: finished.outcome.verdict }
      : { ...base, status: "failed", reason: finished.outcome.reason };
  }
  const deadline = Date.parse(started.at) + started.timeoutMs * started.maxAttempts + ABANDONED_GRACE_MS;
  return { ...base, status: nowMs >= deadline ? "abandoned" : "in-progress" };
}

interface EventAccumulator {
  readonly started: Map<string, RawStartedEvent>;
  readonly finished: Map<string, RawFinishedEvent>;
  readonly carried: Map<string, RawCarriedEvent>;
  skippedFiles: number;
  eventFilesRead: number;
}

function ingestEventFile(file: string, acc: EventAccumulator): void {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > MAX_EVENT_BYTES) {
    acc.skippedFiles += 1;
    return;
  }
  const parsed = parseEventText(readFileSync(file, "utf8"));
  if (!parsed) {
    acc.skippedFiles += 1;
    return;
  }
  acc.eventFilesRead += 1;
  if (parsed.event === "started") acc.started.set(parsed.id, preferLive(acc.started.get(parsed.id), parsed));
  else if (parsed.event === "finished") acc.finished.set(parsed.id, preferLive(acc.finished.get(parsed.id), parsed));
  else acc.carried.set(parsed.id, preferLive(acc.carried.get(parsed.id), parsed));
}

/** Read and deduplicate immutable v1 ledger events across one or more directories. */
export function loadReviewLedgers(directories: readonly string[], nowMs: number = Date.now()): LoadedLedger {
  const acc: EventAccumulator = {
    started: new Map(),
    finished: new Map(),
    carried: new Map(),
    skippedFiles: 0,
    eventFilesRead: 0,
  };
  for (const dir of directories) {
    for (const file of collectEventFilePaths(dir)) ingestEventFile(file, acc);
  }
  const runs = [...acc.started.values()]
    .map(item => pairStarted(item, acc.finished.get(item.id), nowMs))
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt) || a.id.localeCompare(b.id));
  const carriedList = [...acc.carried.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id));
  return { runs, carried: carriedList, skippedFiles: acc.skippedFiles, eventFilesRead: acc.eventFilesRead };
}
