import { existsSync, lstatSync, readdirSync, readFileSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** Unsynced events older than this many hours surface in `matrix health`. */
const STALE_UNSYNCED_HOURS = 24;
/** Unsynced event counts at or above this threshold also surface in `matrix health`. */
const STALE_UNSYNCED_COUNT = 20;

const DATE_DIR_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MS_PER_HOUR = 3_600_000;

export interface ReviewSyncHealth {
  readonly bucket: string;
  readonly pending: number;
  readonly oldestAgeHours: number | null;
  readonly stale: boolean;
  readonly lastSyncedAt: string | null;
  readonly error?: string;
}

interface TelemetryReviewsTarget {
  readonly bucket: string;
  readonly endpoint: string;
  readonly prefix: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function homeDir(env: NodeJS.ProcessEnv): string {
  return env.HOME || homedir();
}

export function telemetryConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AGENT_TOOL_TELEMETRY_CONFIG?.trim();
  if (override) return path.resolve(override);
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(homeDir(env), ".config");
  return path.join(base, "agent-tool", "telemetry.json");
}

export function reviewLedgerDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AGENT_TOOL_REVIEWS_DIR?.trim();
  if (override) return path.resolve(override);
  const xdg = env.XDG_STATE_HOME;
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(homeDir(env), ".local", "state");
  return path.join(base, "agent-tool", "reviews");
}

function trimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

type ParsedTargetResult =
  | { readonly status: "disabled" }
  | { readonly status: "error"; readonly message: string }
  | { readonly status: "enabled"; readonly target: TelemetryReviewsTarget };

function parseEnabledTarget(raw: unknown): ParsedTargetResult {
  if (!isRecord(raw) || raw.schemaVersion !== 1) return { status: "error", message: "malformed telemetry.json schemaVersion" };
  if (raw.reviews === undefined) return { status: "disabled" };
  if (!isRecord(raw.reviews)) return { status: "error", message: "telemetry.json reviews section is not an object" };
  if (raw.reviews.enabled !== true) return { status: "disabled" };
  const bucket = trimmedString(raw.reviews.bucket);
  const endpoint = trimmedString(raw.reviews.endpoint).replace(/\/+$/, "");
  if (!bucket || !endpoint) return { status: "error", message: "telemetry.json enables reviews without bucket and endpoint" };
  const prefix = typeof raw.reviews.prefix === "string" ? raw.reviews.prefix.trim().replace(/^\/+|\/+$/g, "") : "reviews";
  return { status: "enabled", target: { bucket, endpoint, prefix } };
}

function readEnabledTarget(configPath: string): ParsedTargetResult {
  if (!existsSync(configPath)) return { status: "disabled" };
  try {
    if (!lstatSync(configPath).isFile()) return { status: "error", message: "telemetry.json is not a regular file" };
    return parseEnabledTarget(JSON.parse(readFileSync(configPath, "utf8")));
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : String(error) };
  }
}

function readSyncedKeys(ledgerDir: string, target: TelemetryReviewsTarget): { keys: Set<string>; lastSyncedAt: string | null } {
  const indexPath = path.join(ledgerDir, "synced.json");
  if (!existsSync(indexPath)) return { keys: new Set(), lastSyncedAt: null };
  try {
    if (!lstatSync(indexPath).isFile()) return { keys: new Set(), lastSyncedAt: null };
    const raw = JSON.parse(readFileSync(indexPath, "utf8"));
    if (!isRecord(raw) || raw.schemaVersion !== 1 || !isRecord(raw.keys)) return { keys: new Set(), lastSyncedAt: null };
    if (raw.bucket !== target.bucket || raw.endpoint !== target.endpoint || raw.prefix !== target.prefix) {
      return { keys: new Set(), lastSyncedAt: null };
    }
    return {
      keys: new Set(Object.keys(raw.keys)),
      lastSyncedAt: typeof raw.lastSyncedAt === "string" ? raw.lastSyncedAt : null,
    };
  } catch {
    return { keys: new Set(), lastSyncedAt: null };
  }
}

function safeLstat(target: string): Stats | null {
  try {
    return lstatSync(target);
  } catch {
    return null;
  }
}

function collectDayUnsyncedMtimes(dateDir: string, dateName: string, syncedKeys: ReadonlySet<string>): number[] {
  const dirStat = safeLstat(dateDir);
  if (!dirStat?.isDirectory()) return [];
  const mtimes: number[] = [];
  for (const fileName of readdirSync(dateDir)) {
    if (!fileName.endsWith(".json")) continue;
    if (syncedKeys.has(path.join("v1", dateName, fileName))) continue;
    const stat = safeLstat(path.join(dateDir, fileName));
    if (stat?.isFile()) mtimes.push(stat.mtimeMs);
  }
  return mtimes;
}

function listUnsyncedEventMtimes(ledgerDir: string, syncedKeys: ReadonlySet<string>): number[] {
  const v1 = path.join(ledgerDir, "v1");
  if (!existsSync(v1)) return [];
  const mtimes: number[] = [];
  for (const dateName of readdirSync(v1)) {
    if (!DATE_DIR_PATTERN.test(dateName)) continue;
    mtimes.push(...collectDayUnsyncedMtimes(path.join(v1, dateName), dateName, syncedKeys));
  }
  return mtimes;
}

/**
 * Inspect whether telemetry review sync is enabled and has stale unsynced events locally.
 * Returns undefined when telemetry sync is not configured or disabled.
 */
export function inspectReviewSync(env: NodeJS.ProcessEnv = process.env, nowMs: number = Date.now()): ReviewSyncHealth | undefined {
  const parsed = readEnabledTarget(telemetryConfigPath(env));
  if (parsed.status === "disabled") return undefined;
  if (parsed.status === "error") {
    return { bucket: "telemetry.json", pending: 0, oldestAgeHours: null, stale: false, lastSyncedAt: null, error: parsed.message };
  }
  const target = parsed.target;
  const ledgerDir = reviewLedgerDir(env);
  try {
    const { keys, lastSyncedAt } = readSyncedKeys(ledgerDir, target);
    const mtimes = listUnsyncedEventMtimes(ledgerDir, keys);
    const oldestMs = mtimes.length > 0 ? Math.min(...mtimes) : null;
    const oldestAgeHours = oldestMs === null ? null : Math.max(0, Math.round(((nowMs - oldestMs) / MS_PER_HOUR) * 10) / 10);
    const stale = mtimes.length > 0 && ((oldestAgeHours ?? 0) >= STALE_UNSYNCED_HOURS || mtimes.length >= STALE_UNSYNCED_COUNT);
    return { bucket: target.bucket, pending: mtimes.length, oldestAgeHours, stale, lastSyncedAt };
  } catch (error) {
    return {
      bucket: target.bucket,
      pending: 0,
      oldestAgeHours: null,
      stale: false,
      lastSyncedAt: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
