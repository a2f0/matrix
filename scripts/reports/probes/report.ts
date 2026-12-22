import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { checkoutPath } from "../../../src/manifest";
import { createR2ObjectStore, type RemoteStore, resolveR2PullTarget } from "../reviews/r2Pull";
import { artifactsRoot, writeFileAtomic } from "../shared/publish";
import { mergeNightlyProbesHistories } from "./merge";
import {
  assertNightlyProbesHistory,
  NIGHTLY_PROBE_NAMES,
  NIGHTLY_PROBES_REPO,
  type NightlyProbeName,
  type NightlyProbesHistory,
  type NightlyRunStatus,
} from "./schema";

const ROOT = path.resolve(import.meta.dir, "../../..");
const DEFAULT_COLLECTOR_WALL_TIMEOUT_MS = 40 * 60_000;
const GIT_ENV_VARS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"] as const;

const USAGE = `Usage: bun run tearleads:probes [options]

Run ${NIGHTLY_PROBES_REPO}'s fixed-hardware nightly performance and drift probes
(using the clone's pinned .mise.toml tools, never running \`mise trust\`),
validate the append-only nightly-probes.json history against the closed v1
schema, and optionally merge with and upload to private R2.

Options:
  --out <file>          History path (default: $MATRIX_ARTIFACTS_DIR/tearleads/nightly-probes.json or ../matrix-artifacts/tearleads/nightly-probes.json)
  --repo-dir <dir>      A ${NIGHTLY_PROBES_REPO} clone to run metrics:nightly-probes in (default: checkouts/tearleads)
  --force               Forwarded to metrics:nightly-probes --force
  --probes <csv>        Forwarded subset of ${NIGHTLY_PROBE_NAMES.join(",")}
  --timeout-ms <ms>     Forwarded per-command subprocess timeout in milliseconds
  --mirror-only         Skip the Tearleads collector; validate, optionally merge with R2, and mirror --out
  --mirror-r2           Pull <prefix>/nightly-probes/v1/${NIGHTLY_PROBES_REPO}/nightly-probes.json before collecting and upload after (needs writer credentials)
  --r2-env-file <file>  Plain KEY=VALUE file holding R2 credentials (AGENT_TOOL_REVIEWS_R2_*)
  -h, --help            Show this help
`;

export type { RemoteStore } from "../reviews/r2Pull";

export interface CollectorRequest {
  readonly repoDir: string;
  readonly outPath: string;
  readonly force: boolean;
  readonly probes?: readonly NightlyProbeName[];
  readonly timeoutMs?: number;
}

interface CollectorResult {
  readonly skipped: boolean;
}

export interface ProbesReportOptions {
  readonly outPath: string;
  readonly repoDir: string;
  readonly force?: boolean;
  readonly probes?: readonly NightlyProbeName[];
  readonly timeoutMs?: number;
  readonly mirrorOnly?: boolean;
  readonly remote?: { readonly store: RemoteStore; readonly prefix: string } | null;
  readonly runCollector?: (request: CollectorRequest) => CollectorResult;
}

export interface ProbesReportReceipt {
  readonly outPath: string;
  readonly repo: string;
  readonly runCount: number;
  readonly latestDate: string | null;
  readonly latestRevision: string | null;
  readonly latestStatus: NightlyRunStatus | null;
  readonly skipped: boolean;
  readonly mirroredR2: boolean;
  readonly mirroredR2Key: string | null;
  readonly generatedAt: string;
}

export function defaultNightlyProbesPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(artifactsRoot(env), "tearleads", "nightly-probes.json");
}

export function probesRemoteKey(prefix: string): string {
  return `${prefix ? `${prefix}/` : ""}nightly-probes/v1/${NIGHTLY_PROBES_REPO}/nightly-probes.json`;
}

function miseInstallsDir(env: NodeJS.ProcessEnv): string {
  const miseData = env.MISE_DATA_DIR?.trim();
  if (miseData) return path.join(path.resolve(miseData), "installs");
  const xdg = env.XDG_DATA_HOME?.trim();
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(env.HOME || homedir(), ".local", "share");
  return path.join(base, "mise", "installs");
}

function miseToolSlug(toolName: string): string {
  return toolName
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
}

function extractToolVersion(raw: unknown): string | null {
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (typeof raw === "object" && raw !== null && "version" in raw && typeof raw.version === "string" && raw.version.trim()) {
    return raw.version.trim();
  }
  return null;
}

function isDir(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function toolBinDirs(installRoot: string): string[] {
  if (!isDir(installRoot)) return [];
  const directBin = path.join(installRoot, "bin");
  if (isDir(directBin)) return [directBin];
  const nestedBins: string[] = [];
  for (const entry of readdirSync(installRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const nested = path.join(installRoot, entry.name, "bin");
    if (isDir(nested)) nestedBins.push(nested);
  }
  return nestedBins.length > 0 ? nestedBins : [installRoot];
}

function parseMiseTools(repoDir: string): Array<[string, string]> {
  const tomlPath = path.join(repoDir, ".mise.toml");
  if (!existsSync(tomlPath)) return [];
  const parsed = Bun.TOML.parse(readFileSync(tomlPath, "utf8")) as { tools?: unknown };
  if (typeof parsed.tools !== "object" || parsed.tools === null) return [];
  const out: Array<[string, string]> = [];
  for (const [name, spec] of Object.entries(parsed.tools)) {
    const version = extractToolVersion(spec);
    if (version) out.push([name, version]);
  }
  return out;
}

function findBunExecutable(bunDirs: readonly string[], pinnedBun: string | null, repoDir: string, installs: string): string {
  for (const dir of bunDirs) {
    const candidate = path.join(dir, "bun");
    if (existsSync(candidate)) return candidate;
  }
  if (pinnedBun) {
    const expected = path.join(installs, "bun", pinnedBun, "bin", "bun");
    throw new Error(`Pinned bun ${pinnedBun} from ${path.join(repoDir, ".mise.toml")} is not installed at '${expected}'.`);
  }
  return "bun";
}

function sanitizeChildEnv(baseEnv: NodeJS.ProcessEnv, pathValue: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv, PATH: pathValue };
  for (const key of GIT_ENV_VARS) delete env[key];
  // Never expose R2 telemetry credentials to the Tearleads browser/live-site probe subprocess.
  for (const key of Object.keys(env)) {
    if (key.startsWith("AGENT_TOOL_REVIEWS_R2_")) delete env[key];
  }
  return env;
}

/**
 * Resolve the pinned Bun executable, `PATH`, and `RUSTUP_TOOLCHAIN` from
 * `<repoDir>/.mise.toml` directly on disk without ever running `mise trust`.
 */
export function resolveMiseToolEnv(repoDir: string, baseEnv: NodeJS.ProcessEnv = process.env): { bunBin: string; env: NodeJS.ProcessEnv } {
  const installs = miseInstallsDir(baseEnv);
  const bunDirs: string[] = [];
  const otherDirs: string[] = [];
  let pinnedBun: string | null = null;
  let pinnedRust: string | null = null;

  for (const [name, version] of parseMiseTools(repoDir)) {
    const dirs = toolBinDirs(path.join(installs, miseToolSlug(name), version));
    if (name === "bun") {
      pinnedBun = version;
      bunDirs.push(...dirs);
    } else {
      if (name === "rust") pinnedRust = version;
      otherDirs.push(...dirs);
    }
  }

  const existingPath = (baseEnv.PATH ?? "").split(path.delimiter).filter(Boolean);
  const env = sanitizeChildEnv(baseEnv, [...new Set([...bunDirs, ...otherDirs, ...existingPath])].join(path.delimiter));
  if (pinnedRust) env.RUSTUP_TOOLCHAIN = pinnedRust;
  return { bunBin: findBunExecutable(bunDirs, pinnedBun, repoDir, installs), env };
}

export function parseCollectorReceipt(stdout: string): CollectorResult {
  const lines = stdout.trim().split(/\r?\n/).reverse();
  for (const rawLine of [...lines, stdout.trim()]) {
    const line = rawLine.trim();
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && "skipped" in parsed && typeof parsed.skipped === "boolean") {
        return { skipped: parsed.skipped };
      }
    } catch {
      // Keep scanning for the JSON receipt line.
    }
  }
  throw new Error("Tearleads metrics:nightly-probes did not emit a JSON receipt with a boolean 'skipped' field.");
}

export function runTearleadsCollector(request: CollectorRequest, baseEnv: NodeJS.ProcessEnv = process.env): CollectorResult {
  if (!existsSync(request.repoDir)) throw new Error(`Tearleads checkout not found: '${request.repoDir}'.`);
  const { bunBin, env } = resolveMiseToolEnv(request.repoDir, baseEnv);
  const args = ["run", "--silent", "metrics:nightly-probes", "--out", request.outPath, "--json"];
  if (request.force) args.push("--force");
  if (request.probes?.length) args.push("--probes", request.probes.join(","));
  if (request.timeoutMs !== undefined) args.push("--timeout-ms", String(request.timeoutMs));
  const wallTimeoutMs = Math.max(DEFAULT_COLLECTOR_WALL_TIMEOUT_MS, (request.timeoutMs ?? 300_000) * 8);
  const result = spawnSync(bunBin, args, {
    cwd: request.repoDir,
    env,
    encoding: "utf8",
    maxBuffer: 1 << 24,
    timeout: wallTimeoutMs,
    killSignal: "SIGTERM",
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (result.error) throw new Error(`Could not run Tearleads metrics:nightly-probes: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`Tearleads metrics:nightly-probes exited ${result.status ?? result.signal ?? "unknown"}.`);
  return parseCollectorReceipt(result.stdout);
}

function parseHistoryJson(text: string, source: string): NightlyProbesHistory {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid JSON in ${source}: ${error instanceof Error ? error.message : String(error)}`);
  }
  assertNightlyProbesHistory(raw);
  return raw;
}

const serializeHistory = (history: NightlyProbesHistory): string => `${JSON.stringify(history, null, 2)}\n`;

function readLocalHistory(outPath: string): NightlyProbesHistory {
  return parseHistoryJson(readFileSync(outPath, "utf8"), outPath);
}

async function pullAndMergeRemote(options: ProbesReportOptions): Promise<void> {
  if (!options.remote) return;
  const key = probesRemoteKey(options.remote.prefix);
  const remoteText = await options.remote.store.read(key);
  if (remoteText === null) {
    if (existsSync(options.outPath)) readLocalHistory(options.outPath);
    return;
  }
  const remoteHistory = parseHistoryJson(remoteText, `R2 ${key}`);
  if (!existsSync(options.outPath)) {
    writeFileAtomic(options.outPath, serializeHistory(remoteHistory));
    return;
  }
  const localHistory = readLocalHistory(options.outPath);
  const merged = mergeNightlyProbesHistories(remoteHistory, localHistory);
  const mergedText = serializeHistory(merged);
  if (mergedText !== serializeHistory(localHistory)) writeFileAtomic(options.outPath, mergedText);
}

function assertValidOptions(options: ProbesReportOptions): void {
  if (options.mirrorOnly && (options.force || options.probes?.length || options.timeoutMs !== undefined)) {
    throw new Error("--mirror-only skips the Tearleads collector and cannot be combined with --force, --probes, or --timeout-ms.");
  }
}

async function uploadMergedRemote(
  options: ProbesReportOptions,
  localHistory: NightlyProbesHistory,
): Promise<{ history: NightlyProbesHistory; mirroredR2Key: string | null }> {
  if (!options.remote) return { history: localHistory, mirroredR2Key: null };
  const key = probesRemoteKey(options.remote.prefix);
  let history = localHistory;
  if (!options.mirrorOnly) {
    const latestRemote = await options.remote.store.read(key);
    if (latestRemote !== null) {
      history = mergeNightlyProbesHistories(parseHistoryJson(latestRemote, `R2 ${key}`), history);
      const mergedText = serializeHistory(history);
      if (mergedText !== serializeHistory(localHistory)) writeFileAtomic(options.outPath, mergedText);
    }
  }
  // Bun's S3Client.write has no conditional If-Match/ETag put; re-merging above narrows
  // the race window, and docs/artifacts.md specifies one R2 writer at a time.
  await options.remote.store.write(key, serializeHistory(history));
  return { history, mirroredR2Key: key };
}

/** Pull optional R2 history, optionally run Tearleads' probes collector, validate, and mirror to R2. */
export async function runProbesReport(options: ProbesReportOptions): Promise<ProbesReportReceipt> {
  assertValidOptions(options);
  await pullAndMergeRemote(options);

  let skipped = true;
  if (!options.mirrorOnly) {
    const collector = options.runCollector ?? runTearleadsCollector;
    const result = collector({
      repoDir: options.repoDir,
      outPath: options.outPath,
      force: options.force ?? false,
      probes: options.probes,
      timeoutMs: options.timeoutMs,
    });
    skipped = result.skipped;
  }

  if (!existsSync(options.outPath)) throw new Error(`Nightly probes history not found: '${options.outPath}'.`);
  const { history, mirroredR2Key } = await uploadMergedRemote(options, readLocalHistory(options.outPath));

  const latest = history.runs.at(-1) ?? null;
  return {
    outPath: options.outPath,
    repo: history.repo,
    runCount: history.runs.length,
    latestDate: latest?.date ?? null,
    latestRevision: latest?.revision ?? null,
    latestStatus: latest?.status ?? null,
    skipped,
    mirroredR2: mirroredR2Key !== null,
    mirroredR2Key,
    generatedAt: history.generatedAt,
  };
}

function parseProbeList(raw: string | undefined): NightlyProbeName[] | undefined {
  if (raw === undefined) return undefined;
  const parts = raw
    .split(",")
    .map(part => part.trim())
    .filter(Boolean);
  if (parts.length === 0) throw new Error("--probes must specify at least one probe.");
  const out: NightlyProbeName[] = [];
  const seen = new Set<NightlyProbeName>();
  for (const part of parts) {
    const match = NIGHTLY_PROBE_NAMES.find(name => name === part);
    if (!match) throw new Error(`Unknown probe '${part}'. Expected one of: ${NIGHTLY_PROBE_NAMES.join(", ")}.`);
    if (!seen.has(match)) {
      seen.add(match);
      out.push(match);
    }
  }
  return out;
}

function parsePositiveInt(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) throw new Error(`${flag} must be a positive integer, not '${raw}'.`);
  return Number(raw);
}

function resolveRemote(mirrorR2: boolean, envFile: string | undefined): ProbesReportOptions["remote"] {
  if (envFile && !mirrorR2) throw new Error("--r2-env-file requires --mirror-r2.");
  if (!mirrorR2) return null;
  const target = resolveR2PullTarget({ envFile });
  if (!target) throw new Error("R2 configuration is required with --mirror-r2.");
  return { store: createR2ObjectStore(target), prefix: target.prefix };
}

const resolved = (value: string | undefined): string | undefined => (value ? path.resolve(value) : undefined);

async function runInner(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      out: { type: "string" },
      "repo-dir": { type: "string" },
      force: { type: "boolean", default: false },
      probes: { type: "string" },
      "timeout-ms": { type: "string" },
      "mirror-only": { type: "boolean", default: false },
      "mirror-r2": { type: "boolean", default: false },
      "r2-env-file": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: true,
    strict: true,
  });
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (positionals.length > 0) throw new Error(`Unexpected positional argument '${positionals[0]}'.`);

  const receipt = await runProbesReport({
    outPath: resolved(values.out) ?? defaultNightlyProbesPath(),
    repoDir: resolved(values["repo-dir"]) ?? checkoutPath(ROOT, NIGHTLY_PROBES_REPO),
    force: values.force,
    probes: parseProbeList(values.probes),
    timeoutMs: parsePositiveInt(values["timeout-ms"], "--timeout-ms"),
    mirrorOnly: values["mirror-only"],
    remote: resolveRemote(values["mirror-r2"], resolved(values["r2-env-file"])),
  });
  process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
  return 0;
}

export async function run(argv: string[]): Promise<number> {
  try {
    return await runInner(argv);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
