import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { S3Client } from "bun";
import { runGh } from "../../../src/gh";
import { checkoutPath } from "../../../src/manifest";
import { isDate } from "../contributions/history";
import { resolveR2PullTarget } from "../reviews/r2Pull";
import { artifactsRoot, writeFileAtomic } from "../shared/publish";
import { buildCiTimingsSummary, type CiWorkflowConfig } from "./aggregate";
import { assertCiTimingsSummary } from "./schema";
import {
  earlierDay,
  livePending,
  mergeRuns,
  nextSince,
  parseRunStore,
  parseTimingsExport,
  pendingAfter,
  type RunStore,
  readRunStore,
  serializeRunStore,
  type TimingsExport,
} from "./store";

const ROOT = path.resolve(import.meta.dir, "../../..");
const CI_REPO = "a2f0/tearleads";
/** GitHub keeps Actions runs for 90 days; the first run reads all of them. */
const RETENTION_DAYS = 90;
/** Later runs read again from a week before the newest stored run, for re-runs and runs that were in progress. */
const LOOKBACK_DAYS = 7;
const RECENT_DAYS = 28;

/**
 * The tearleads workflows the report covers. `core.yml` and
 * `protocol-models.yml` are reusable workflows that `ci.yml` calls (their
 * jobs appear there as `core / ...` lanes), so their own runs are only manual
 * dispatches.
 */
export const CI_WORKFLOWS: readonly CiWorkflowConfig[] = [
  { workflow: "ci.yml", gate: "CI gate", streakJobs: [] },
  { workflow: "core.yml", gate: null, streakJobs: [] },
  { workflow: "protocol-models.yml", gate: null, streakJobs: [] },
  { workflow: "kani-and-fuzz.yml", gate: null, streakJobs: ["Kani proofs", "Nightly libFuzzer"] },
];

const USAGE = `Usage: bun run ci:report [options]

Merge \`agent-tool ci timings --json\` exports of ${CI_REPO}'s workflows
(${CI_WORKFLOWS.map(config => config.workflow).join(", ")}) into a private run store, keyed by run id and
attempt, so history outlives GitHub's ${RETENTION_DAYS}-day retention, and write the
closed-schema aggregate summary ci-timings.json outside Git. The first run
reads the whole retention window (about an hour of GitHub reads); later runs
read from a week before the newest stored run.

Options:
  --out <file>          Summary path (default: $MATRIX_ARTIFACTS_DIR/tearleads/ci-timings.json or ../matrix-artifacts/tearleads/ci-timings.json)
  --repo-dir <dir>      A ${CI_REPO} clone agent-tool reads GitHub from (default: its matrix checkout)
  --cache-dir <dir>     Private run store directory (default: $XDG_STATE_HOME/matrix/ci-timings or ~/.local/state/matrix/ci-timings)
  --since <YYYY-MM-DD>  Read runs created on or after this UTC day instead of the incremental default
  --import <file>       Merge a saved export instead of exporting from GitHub (repeatable; the public check still asks GitHub)
  --turbo-cache         Also read every job log for Turbo cache counts (one GitHub read per job; slow)
  --mirror-r2           Merge with and upload the run stores and summary to private R2 (needs writer credentials)
  --r2-env-file <file>  Plain KEY=VALUE file holding R2 credentials (AGENT_TOOL_REVIEWS_R2_*)
  --help                Show this help
`;

/** Read and write whole objects in a private remote mirror. */
export interface RemoteStore {
  read(key: string): Promise<string | null>;
  write(key: string, text: string): Promise<void>;
}

export interface ExportRequest {
  readonly workflow: string;
  readonly gate: string | null;
  readonly since: string;
  readonly turboCache: boolean;
  readonly repoDir: string;
}

export interface CiReportOptions {
  readonly outPath: string;
  readonly cacheDir: string;
  readonly repoDir: string;
  readonly since?: string;
  readonly imports?: readonly string[];
  readonly turboCache?: boolean;
  readonly remote?: { readonly store: RemoteStore; readonly prefix: string } | null;
  readonly now?: Date;
  readonly runExport?: (request: ExportRequest) => string;
  readonly isPublic?: (repo: string) => boolean;
}

interface CiWorkflowReceipt {
  readonly workflow: string;
  readonly since: string | null;
  readonly fetchedRuns: number;
  readonly complete: boolean;
  readonly storedRuns: number;
}

export interface CiReportReceipt {
  readonly outPath: string;
  readonly generatedAt: string;
  readonly workflows: readonly CiWorkflowReceipt[];
  readonly mirroredKeys: readonly string[];
}

export function defaultCiTimingsPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(artifactsRoot(env), "tearleads", "ci-timings.json");
}

function defaultCiCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_STATE_HOME;
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(env.HOME || homedir(), ".local", "state");
  return path.join(base, "matrix", "ci-timings");
}

const storeFile = (cacheDir: string, workflow: string): string => path.join(cacheDir, CI_REPO, `${workflow}.json`);
const remoteKey = (prefix: string, name: string): string => `${prefix ? `${prefix}/` : ""}ci-timings/v1/${CI_REPO}/${name}`;

/** Run the pinned agent-tool's export in a clone of the repository, since it reads GitHub through that clone's `gh` context. */
function runAgentToolExport(request: ExportRequest): string {
  const args = ["ci", "timings", "--json", "--workflow", request.workflow, "--since", request.since];
  if (request.gate) args.push("--gate", request.gate);
  if (request.turboCache) args.push("--turbo-cache");
  const result = spawnSync(path.join(ROOT, "node_modules", ".bin", "agent-tool"), args, {
    cwd: request.repoDir,
    encoding: "utf8",
    maxBuffer: 1 << 30,
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (result.error) throw new Error(`Could not run agent-tool: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`agent-tool ci timings --workflow ${request.workflow} exited ${result.status}.`);
  return result.stdout;
}

function repositoryIsPublic(repo: string): boolean {
  const view = JSON.parse(runGh(["repo", "view", repo, "--json", "isPrivate"])) as { isPrivate?: unknown };
  return view.isPrivate === false;
}

function readImports(files: readonly string[]): TimingsExport[] {
  return files.map(file => parseTimingsExport(readFileSync(file, "utf8"), CI_REPO, file));
}

async function withRemote(store: RunStore, options: CiReportOptions): Promise<RunStore> {
  if (!options.remote) return store;
  const text = await options.remote.store.read(remoteKey(options.remote.prefix, `${store.workflow}.json`));
  if (text === null) return store;
  const remote = parseRunStore(text, CI_REPO, store.workflow, `R2 ${store.workflow}.json`);
  return { ...store, pendingSince: earlierDay(remote.pendingSince, store.pendingSince), runs: mergeRuns(remote.runs, store.runs) };
}

function fetchExports(config: CiWorkflowConfig, store: RunStore, options: CiReportOptions, now: Date): { since: string; exports: TimingsExport[] } {
  const since = options.since ?? nextSince(store, now, RETENTION_DAYS, LOOKBACK_DAYS);
  const runExport = options.runExport ?? runAgentToolExport;
  const text = runExport({ workflow: config.workflow, gate: config.gate, since, turboCache: options.turboCache ?? false, repoDir: options.repoDir });
  return { since, exports: [parseTimingsExport(text, CI_REPO, `agent-tool export of ${config.workflow}`)] };
}

async function updateStore(
  config: CiWorkflowConfig,
  imports: readonly TimingsExport[] | null,
  options: CiReportOptions,
  now: Date,
): Promise<{ store: RunStore; receipt: CiWorkflowReceipt }> {
  const local = readRunStore(storeFile(options.cacheDir, config.workflow), CI_REPO, config.workflow);
  const stored = await withRemote(local, options);
  const fetched = imports ? { since: null, exports: imports.filter(item => item.workflow === config.workflow) } : fetchExports(config, stored, options, now);
  const incoming = fetched.exports.flatMap(item => item.runs);
  const pendingSince = fetched.exports.reduce(
    (pending, item) => pendingAfter(pending, item.since, item.complete),
    livePending(stored.pendingSince, now, RETENTION_DAYS),
  );
  const store: RunStore = { ...stored, pendingSince, runs: mergeRuns(stored.runs, incoming) };
  writeFileAtomic(storeFile(options.cacheDir, config.workflow), serializeRunStore(store), 0o600);
  const complete = fetched.exports.every(item => item.complete);
  if (!complete) process.stderr.write(`${config.workflow}: the export stopped before its oldest run; the next run reads from ${pendingSince} again.\n`);
  return { store, receipt: { workflow: config.workflow, since: fetched.since, fetchedRuns: incoming.length, complete, storedRuns: store.runs.length } };
}

function checkImports(imports: readonly TimingsExport[]): void {
  const known = new Set(CI_WORKFLOWS.map(config => config.workflow));
  const unknown = imports.find(item => !known.has(item.workflow));
  if (unknown) throw new Error(`An imported export covers ${unknown.workflow}, which ci:report does not track.`);
}

async function mirror(options: CiReportOptions, stores: readonly RunStore[], summaryText: string): Promise<string[]> {
  if (!options.remote) return [];
  const keys: string[] = [];
  for (const store of stores) {
    const key = remoteKey(options.remote.prefix, `${store.workflow}.json`);
    await options.remote.store.write(key, serializeRunStore(store));
    keys.push(key);
  }
  const summaryKey = remoteKey(options.remote.prefix, "ci-timings.json");
  await options.remote.store.write(summaryKey, summaryText);
  return [...keys, summaryKey];
}

/** Merge new runs into each workflow's store and write the public summary. */
export async function generateCiReport(options: CiReportOptions): Promise<CiReportReceipt> {
  if (options.imports?.length && (options.since || options.turboCache)) {
    throw new Error("--import merges saved exports as they are; it cannot take --since or --turbo-cache.");
  }
  if (!(options.isPublic ?? repositoryIsPublic)(CI_REPO)) throw new Error(`Refusing to publish CI timings: GitHub does not report ${CI_REPO} as public.`);
  const now = options.now ?? new Date();
  const imports = options.imports?.length ? readImports(options.imports) : null;
  if (imports) checkImports(imports);
  const updated = [];
  for (const config of CI_WORKFLOWS) updated.push({ config, ...(await updateStore(config, imports, options, now)) });
  const summary = buildCiTimingsSummary(CI_REPO, updated, now, RECENT_DAYS);
  assertCiTimingsSummary(summary);
  const text = `${JSON.stringify(summary, null, 2)}\n`;
  writeFileAtomic(options.outPath, text);
  const mirroredKeys = await mirror(
    options,
    updated.map(item => item.store),
    text,
  );
  return { outPath: options.outPath, generatedAt: summary.generatedAt, workflows: updated.map(item => item.receipt), mirroredKeys };
}

function s3RemoteStore(target: NonNullable<ReturnType<typeof resolveR2PullTarget>>): RemoteStore {
  const { bucket, endpoint, region, accessKeyId, secretAccessKey } = target;
  const client = new S3Client({ bucket, endpoint, region, accessKeyId, secretAccessKey });
  return {
    async read(key) {
      const file = client.file(key);
      return (await file.exists()) ? await file.text() : null;
    },
    async write(key, text) {
      await client.write(key, text, { type: "application/json" });
    },
  };
}

function resolveRemote(mirrorR2: boolean, envFile: string | undefined): CiReportOptions["remote"] {
  if (!mirrorR2) return null;
  const target = resolveR2PullTarget({ envFile });
  if (!target) throw new Error("R2 configuration is required with --mirror-r2.");
  return { store: s3RemoteStore(target), prefix: target.prefix };
}

function validSince(since: string | undefined): string | undefined {
  if (since !== undefined && !isDate(since)) {
    throw new Error(`--since must be a YYYY-MM-DD date, not '${since}'.`);
  }
  return since;
}

const resolved = (value: string | undefined): string | undefined => (value ? path.resolve(value) : undefined);

async function runInner(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      out: { type: "string" },
      "repo-dir": { type: "string" },
      "cache-dir": { type: "string" },
      since: { type: "string" },
      import: { type: "string", multiple: true },
      "turbo-cache": { type: "boolean", default: false },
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
  if (values.import?.length && (values.since || values["turbo-cache"]))
    throw new Error("--import merges saved exports as they are; it cannot take --since or --turbo-cache.");
  const missing = values.import?.find(file => !existsSync(file));
  if (missing) throw new Error(`--import file not found: '${missing}'.`);
  const receipt = await generateCiReport({
    outPath: resolved(values.out) ?? defaultCiTimingsPath(),
    repoDir: resolved(values["repo-dir"]) ?? checkoutPath(ROOT, CI_REPO),
    cacheDir: resolved(values["cache-dir"]) ?? defaultCiCacheDir(),
    since: validSince(values.since),
    imports: (values.import ?? []).map(file => path.resolve(file)),
    turboCache: values["turbo-cache"],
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
