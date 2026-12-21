import {
  arr,
  assertMatches,
  DATE,
  int,
  nullableBool,
  nullableInt,
  nullableNum,
  nullableObj,
  nullableStr,
  obj,
  REPOSITORY,
  type Spec,
  str,
} from "../shared/closedSchema";

export const NIGHTLY_PROBES_SCHEMA_VERSION = 1 as const;
export const NIGHTLY_PROBES_REPO = "a2f0/tearleads";

const ALLOWED_PROBES_REPOS: ReadonlySet<string> = new Set([NIGHTLY_PROBES_REPO]);
const MAX_TOP_CRATES = 8;

export const NIGHTLY_PROBE_NAMES = ["wasmSize", "engineWorker", "liveSites", "inventory", "canaries"] as const;
export type NightlyProbeName = (typeof NIGHTLY_PROBE_NAMES)[number];

export type NightlyRunStatus = "ok" | "partial" | "failed";
type NightlyProbeStatus = "ok" | "failed" | "skipped";
type NightlyBrowserName = "chromium" | "firefox" | "webkit";
type NightlyLiveSiteUrl = "https://tearleads.com" | "https://app.tearleads.com";

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const REVISION = /^[0-9a-f]{40}$/;
const TOKEN = /^[a-z0-9_-]{1,32}$/;
const CRATE = /^[A-Za-z0-9_.:()-]{1,80}$/;
/**
 * Safe sanitized CPU model: bounded length, no file paths (`/` or `\`),
 * no email addresses (`user@host`), and no 12+ hex character machine IDs.
 */
const CPU_MODEL = /^(?!.*\S+@\S+)(?!.*[0-9a-f]{12})[A-Za-z0-9 _.,+()@-]{1,80}$/i;
const RUN_STATUS = /^(ok|partial|failed)$/;
const PROBE_STATUS = /^(ok|failed|skipped)$/;
const BROWSER = /^(chromium|firefox|webkit)$/;
const LIVE_SITE_URL = /^https:\/\/(tearleads\.com|app\.tearleads\.com)$/;

export interface NightlyHardwareInfo {
  readonly platform: string;
  readonly arch: string;
  readonly cpuModel: string | null;
}

interface NightlyWasmCrateSize {
  readonly crate: string;
  readonly bytes: number;
}

interface NightlyWasmArtifactSize {
  readonly rawBytes: number;
  readonly gzipBytes: number;
  readonly topCrates: readonly NightlyWasmCrateSize[];
}

interface NightlyWasmSizeProbe {
  readonly status: NightlyProbeStatus;
  readonly crypto: NightlyWasmArtifactSize | null;
  readonly engine: NightlyWasmArtifactSize | null;
}

interface NightlyEngineWorkerBrowser {
  readonly browser: NightlyBrowserName;
  readonly coldOpenMigrateMs: number | null;
  readonly warmFtsMs: number | null;
  readonly warmCrdtMs: number | null;
  readonly warmPkMs: number | null;
  readonly writeTxMs: number | null;
  readonly wasmMemoryBytes: number | null;
  readonly jsHeapBytes: number | null;
}

interface NightlyEngineWorkerProbe {
  readonly status: NightlyProbeStatus;
  readonly bundleGzipBytes: number | null;
  readonly browsers: readonly NightlyEngineWorkerBrowser[];
}

interface NightlyLiveSiteResult {
  readonly url: NightlyLiveSiteUrl;
  readonly readyMedianMs: number | null;
  readonly readyMinMs: number | null;
  readonly readyMaxMs: number | null;
  readonly requests: number | null;
  readonly transferredBytes: number | null;
  readonly networkDoneMs: number | null;
  readonly runs: number | null;
}

interface NightlyLiveSitesProbe {
  readonly status: NightlyProbeStatus;
  readonly sites: readonly NightlyLiveSiteResult[];
}

interface NightlyInventoryProbe {
  readonly status: NightlyProbeStatus;
  readonly postgresTables: number | null;
  readonly postgresIndexes: number | null;
  readonly sqliteTables: number | null;
  readonly openApiOperations: number | null;
  readonly canaryBudgetsPassing: boolean | null;
  readonly canaryBudgetViolations: number | null;
}

interface NightlyCanariesProbe {
  readonly status: NightlyProbeStatus;
  readonly passedPhases: number | null;
  readonly failedPhases: number | null;
  readonly totalRequests: number | null;
  readonly totalRequestBytes: number | null;
  readonly totalResponseBytes: number | null;
  readonly totalStatements: number | null;
  readonly totalWallMs: number | null;
}

export interface NightlyProbeRun {
  readonly date: string;
  readonly recordedAt: string;
  readonly revision: string;
  readonly status: NightlyRunStatus;
  readonly wasmSize: NightlyWasmSizeProbe;
  readonly engineWorker: NightlyEngineWorkerProbe;
  readonly liveSites: NightlyLiveSitesProbe;
  readonly inventory: NightlyInventoryProbe;
  readonly canaries: NightlyCanariesProbe;
}

export interface NightlyProbesHistory {
  readonly schemaVersion: typeof NIGHTLY_PROBES_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly repo: string;
  readonly hardware: NightlyHardwareInfo;
  readonly runs: readonly NightlyProbeRun[];
}

const WASM_CRATE_SPEC = obj({ crate: str(CRATE), bytes: int });
const WASM_ARTIFACT_SPEC = nullableObj({ rawBytes: int, gzipBytes: int, topCrates: arr(WASM_CRATE_SPEC) });
const WASM_SIZE_SPEC = obj({ status: str(PROBE_STATUS), crypto: WASM_ARTIFACT_SPEC, engine: WASM_ARTIFACT_SPEC });

const ENGINE_WORKER_BROWSER_SPEC = obj({
  browser: str(BROWSER),
  coldOpenMigrateMs: nullableNum,
  warmFtsMs: nullableNum,
  warmCrdtMs: nullableNum,
  warmPkMs: nullableNum,
  writeTxMs: nullableNum,
  wasmMemoryBytes: nullableInt,
  jsHeapBytes: nullableInt,
});
const ENGINE_WORKER_SPEC = obj({ status: str(PROBE_STATUS), bundleGzipBytes: nullableInt, browsers: arr(ENGINE_WORKER_BROWSER_SPEC) });

const LIVE_SITE_SPEC = obj({
  url: str(LIVE_SITE_URL),
  readyMedianMs: nullableNum,
  readyMinMs: nullableNum,
  readyMaxMs: nullableNum,
  requests: nullableInt,
  transferredBytes: nullableInt,
  networkDoneMs: nullableNum,
  runs: nullableInt,
});
const LIVE_SITES_SPEC = obj({ status: str(PROBE_STATUS), sites: arr(LIVE_SITE_SPEC) });

const INVENTORY_SPEC = obj({
  status: str(PROBE_STATUS),
  postgresTables: nullableInt,
  postgresIndexes: nullableInt,
  sqliteTables: nullableInt,
  openApiOperations: nullableInt,
  canaryBudgetsPassing: nullableBool,
  canaryBudgetViolations: nullableInt,
});

const CANARIES_SPEC = obj({
  status: str(PROBE_STATUS),
  passedPhases: nullableInt,
  failedPhases: nullableInt,
  totalRequests: nullableInt,
  totalRequestBytes: nullableInt,
  totalResponseBytes: nullableInt,
  totalStatements: nullableInt,
  totalWallMs: nullableInt,
});

const HARDWARE_SPEC = obj({ platform: str(TOKEN), arch: str(TOKEN), cpuModel: nullableStr(CPU_MODEL) });

const RUN_SPEC = obj({
  date: str(DATE),
  recordedAt: str(ISO_UTC),
  revision: str(REVISION),
  status: str(RUN_STATUS),
  wasmSize: WASM_SIZE_SPEC,
  engineWorker: ENGINE_WORKER_SPEC,
  liveSites: LIVE_SITES_SPEC,
  inventory: INVENTORY_SPEC,
  canaries: CANARIES_SPEC,
});

/** Closed v1 public schema for `nightly-probes.json` across all 12 object shapes. */
const NIGHTLY_PROBES_SPEC: Spec = obj({
  schemaVersion: int,
  generatedAt: str(ISO_UTC),
  repo: str(REPOSITORY),
  hardware: HARDWARE_SPEC,
  runs: arr(RUN_SPEC),
});

function isRealCalendarDate(date: string): boolean {
  const parsed = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

function assertValidIso(iso: string, label: string): number {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || !isRealCalendarDate(iso.slice(0, 10)) || new Date(ms).toISOString().slice(0, 19) !== iso.slice(0, 19)) {
    throw new Error(`${label} must be a valid UTC ISO-8601 timestamp.`);
  }
  return ms;
}

function assertNonNeg(value: number | null, label: string): void {
  if (value !== null && value < 0) throw new Error(`${label} must be non-negative.`);
}

function assertUnique<T>(items: readonly T[], keyOf: (item: T) => string, kind: string, label: string): void {
  const seen = new Set<string>();
  for (const item of items) {
    const key = keyOf(item);
    if (seen.has(key)) throw new Error(`Duplicate ${kind} '${key}' in ${label}.`);
    seen.add(key);
  }
}

function assertWasmArtifact(artifact: NightlyWasmArtifactSize | null, label: string): void {
  if (artifact === null) return;
  assertNonNeg(artifact.rawBytes, `${label}.rawBytes`);
  assertNonNeg(artifact.gzipBytes, `${label}.gzipBytes`);
  if (artifact.gzipBytes > artifact.rawBytes) throw new Error(`${label}.gzipBytes exceeds rawBytes.`);
  if (artifact.topCrates.length > MAX_TOP_CRATES) throw new Error(`${label}.topCrates exceeds maximum of ${MAX_TOP_CRATES} entries.`);
  assertUnique(artifact.topCrates, item => item.crate, "crate", `${label}.topCrates`);
  for (const [idx, entry] of artifact.topCrates.entries()) assertNonNeg(entry.bytes, `${label}.topCrates[${idx}].bytes`);
}

function assertEngineWorker(probe: NightlyEngineWorkerProbe, label: string): void {
  assertNonNeg(probe.bundleGzipBytes, `${label}.bundleGzipBytes`);
  assertUnique(probe.browsers, item => item.browser, "browser", `${label}.browsers`);
  for (const [idx, item] of probe.browsers.entries()) {
    const itemLabel = `${label}.browsers[${idx}]`;
    for (const key of ["coldOpenMigrateMs", "warmFtsMs", "warmCrdtMs", "warmPkMs", "writeTxMs", "wasmMemoryBytes", "jsHeapBytes"] as const) {
      assertNonNeg(item[key], `${itemLabel}.${key}`);
    }
  }
}

function assertReadyRange(site: NightlyLiveSiteResult, label: string): void {
  const { readyMinMs, readyMedianMs, readyMaxMs } = site;
  if (readyMinMs !== null && readyMedianMs !== null && readyMinMs > readyMedianMs) throw new Error(`readyMinMs exceeds readyMedianMs in ${label}.`);
  if (readyMedianMs !== null && readyMaxMs !== null && readyMedianMs > readyMaxMs) throw new Error(`readyMedianMs exceeds readyMaxMs in ${label}.`);
  if (readyMinMs !== null && readyMaxMs !== null && readyMinMs > readyMaxMs) throw new Error(`readyMinMs exceeds readyMaxMs in ${label}.`);
}

function assertLiveSites(probe: NightlyLiveSitesProbe, label: string): void {
  assertUnique(probe.sites, item => item.url, "site url", `${label}.sites`);
  for (const [idx, site] of probe.sites.entries()) {
    const itemLabel = `${label}.sites[${idx}]`;
    for (const key of ["readyMedianMs", "readyMinMs", "readyMaxMs", "requests", "transferredBytes", "networkDoneMs", "runs"] as const) {
      assertNonNeg(site[key], `${itemLabel}.${key}`);
    }
    assertReadyRange(site, itemLabel);
  }
}

function assertInventory(probe: NightlyInventoryProbe, label: string): void {
  for (const key of ["postgresTables", "postgresIndexes", "sqliteTables", "openApiOperations", "canaryBudgetViolations"] as const) {
    assertNonNeg(probe[key], `${label}.${key}`);
  }
}

function assertCanaries(probe: NightlyCanariesProbe, label: string): void {
  for (const key of ["passedPhases", "failedPhases", "totalRequests", "totalRequestBytes", "totalResponseBytes", "totalStatements", "totalWallMs"] as const) {
    assertNonNeg(probe[key], `${label}.${key}`);
  }
}

function assertRun(run: NightlyProbeRun, index: number): number {
  const label = `nightly-probes.runs[${index}]`;
  if (!isRealCalendarDate(run.date)) throw new Error(`Invalid YYYY-MM-DD date in ${label}.date.`);
  const recordedMs = assertValidIso(run.recordedAt, `${label}.recordedAt`);
  if (run.recordedAt.slice(0, 10) !== run.date) {
    throw new Error(`${label}.date (${run.date}) does not match recordedAt UTC date (${run.recordedAt.slice(0, 10)}).`);
  }
  assertWasmArtifact(run.wasmSize.crypto, `${label}.wasmSize.crypto`);
  assertWasmArtifact(run.wasmSize.engine, `${label}.wasmSize.engine`);
  assertEngineWorker(run.engineWorker, `${label}.engineWorker`);
  assertLiveSites(run.liveSites, `${label}.liveSites`);
  assertInventory(run.inventory, `${label}.inventory`);
  assertCanaries(run.canaries, `${label}.canaries`);
  return recordedMs;
}

/** Refuse any payload that is not an exact, privacy-safe v1 `NightlyProbesHistory`. */
export function assertNightlyProbesHistory(value: unknown): asserts value is NightlyProbesHistory {
  assertMatches(NIGHTLY_PROBES_SPEC, value, "nightly-probes");
  const history = value as NightlyProbesHistory;
  if (history.schemaVersion !== NIGHTLY_PROBES_SCHEMA_VERSION) {
    throw new Error(`nightly-probes.schemaVersion must be ${NIGHTLY_PROBES_SCHEMA_VERSION}.`);
  }
  if (!ALLOWED_PROBES_REPOS.has(history.repo)) {
    throw new Error(`Repo '${history.repo}' in nightly-probes.repo is not an allowed public repo.`);
  }
  assertValidIso(history.generatedAt, "nightly-probes.generatedAt");
  let prevMs: number | null = null;
  let prevDate: string | null = null;
  for (const [index, run] of history.runs.entries()) {
    const recordedMs = assertRun(run, index);
    if (prevMs !== null && recordedMs <= prevMs) {
      throw new Error(`nightly-probes.runs must be strictly ascending by recordedAt (${history.runs[index - 1]!.recordedAt} -> ${run.recordedAt}).`);
    }
    if (prevDate !== null && run.date < prevDate) {
      throw new Error(`nightly-probes.runs dates must be non-decreasing (${prevDate} -> ${run.date}).`);
    }
    prevMs = recordedMs;
    prevDate = run.date;
  }
}
