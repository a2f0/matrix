import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { runGh } from "../../../src/gh";
import { checkoutPath } from "../../../src/manifest";
import { isDate } from "../contributions/history";
import { defaultRepoArtifactPath, parseRepoArg, runReportCli, writeFileAtomic } from "../shared/publish";
import { type RemoteStore, resolveMirrorRemote } from "../shared/r2";
import { buildCiTimingsSummary, type CiWorkflowConfig } from "./aggregate";
import { assertCiTimingsSummary } from "./schema";
import {
  earlierDay,
  livePending,
  mergeRuns,
  nextSince,
  parseRunStore,
  parseTimingsExport,
  parseTimingsJsonlLine,
  pendingAfter,
  type RunStore,
  readRunStore,
  type StoredRun,
  serializeKnownRuns,
  serializeRunStore,
  type TimingsExport,
} from "./store";

const ROOT = path.resolve(import.meta.dir, "../../..");
const DEFAULT_CI_REPO = "a2f0/tearleads";
const WORKFLOW_FILE = /^[A-Za-z0-9_.-]{1,100}\.ya?ml$/;
/** GitHub keeps Actions runs for 90 days; the first run reads all of them. */
const RETENTION_DAYS = 90;
/** Later runs read again from two days before the newest stored run, for re-runs and runs that were in progress. */
export const LOOKBACK_DAYS = 2;
const RECENT_DAYS = 28;
const CHECKPOINT_EVERY_RUNS = 25;
const CHECKPOINT_EVERY_MS = 15_000;

/**
 * The default Tearleads workflows the report covers. `core.yml` and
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

Merge \`agent-tool ci timings --json\` exports of a public repository's workflows
(default: ${DEFAULT_CI_REPO}'s ${CI_WORKFLOWS.map(config => config.workflow).join(", ")}) into a private run store, keyed by run id and
attempt, so history outlives GitHub's ${RETENTION_DAYS}-day retention, and write the
closed-schema aggregate summary ci-timings.json outside Git. The first run
reads the whole retention window (about an hour of GitHub reads); later runs
read from two days before the newest stored run, skipping per-run jobs reads
for finished runs already in the store and checkpointing progress to disk.

Options:
  --repo <owner/name>   Target GitHub repository (default: ${DEFAULT_CI_REPO})
  --workflow <file>     Workflow filename to include, repeatable (default: tearleads presets, or .github/workflows/*.yml in --repo-dir)
  --out <file>          Summary path (default: $MATRIX_ARTIFACTS_DIR/<name>/ci-timings.json or ../matrix-artifacts/<name>/ci-timings.json)
  --repo-dir <dir>      A local clone agent-tool reads GitHub from (default: its matrix checkout for a2f0/*; required outside a2f0/)
  --cache-dir <dir>     Private run store directory (default: $XDG_STATE_HOME/matrix/ci-timings or ~/.local/state/matrix/ci-timings)
  --since <YYYY-MM-DD>  Read runs created on or after this UTC day instead of the incremental default (also refreshes already-stored runs)
  --import <file>       Merge a saved export instead of exporting from GitHub (repeatable; the public check still asks GitHub)
  --turbo-cache         Also read every job log for Turbo cache counts (one GitHub read per job; slow)
  --mirror-r2           Merge with and upload the run stores and summary to private R2 (needs writer credentials)
  --r2-env-file <file>  Plain KEY=VALUE file holding R2 credentials (AGENT_TOOL_REVIEWS_R2_*)
  --help                Show this help
`;

export type { RemoteStore } from "../shared/r2";

export interface ExportRequest {
  readonly workflow: string;
  readonly gate: string | null;
  readonly since: string;
  readonly turboCache: boolean;
  readonly repoDir: string;
  readonly knownFile: string | null;
  readonly onRun?: (run: StoredRun) => void;
}

export interface CiReportOptions {
  readonly repo?: string;
  readonly workflows?: readonly CiWorkflowConfig[];
  readonly outPath: string;
  readonly cacheDir: string;
  readonly repoDir: string;
  readonly since?: string;
  readonly imports?: readonly string[];
  readonly turboCache?: boolean;
  readonly remote?: { readonly store: RemoteStore; readonly prefix: string } | null;
  readonly now?: Date;
  readonly runExport?: (request: ExportRequest) => string | Promise<string>;
  readonly isPublic?: (repo: string) => boolean;
}

interface CiWorkflowReceipt {
  readonly workflow: string;
  readonly since: string | null;
  readonly fetchedRuns: number;
  readonly skippedRuns: number;
  readonly complete: boolean;
  readonly storedRuns: number;
}

export interface CiReportReceipt {
  readonly outPath: string;
  readonly generatedAt: string;
  readonly workflows: readonly CiWorkflowReceipt[];
  readonly mirroredKeys: readonly string[];
}

export function defaultCiTimingsPath(env: NodeJS.ProcessEnv = process.env, repo: string = DEFAULT_CI_REPO): string {
  return defaultRepoArtifactPath(env, repo, "ci-timings.json");
}

function defaultCiCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_STATE_HOME;
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(env.HOME || homedir(), ".local", "state");
  return path.join(base, "matrix", "ci-timings");
}

const storeFile = (cacheDir: string, repo: string, workflow: string): string => path.join(cacheDir, repo, `${workflow}.json`);
const remoteKey = (prefix: string, repo: string, name: string): string => `${prefix ? `${prefix}/` : ""}ci-timings/v1/${repo}/${name}`;

function listLocalWorkflowFiles(repoDir: string): string[] | null {
  const dir = path.join(repoDir, ".github", "workflows");
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir)
    .filter(name => WORKFLOW_FILE.test(name))
    .sort();
  return files.length > 0 ? files : null;
}

function discoverWorkflows(repoDir: string, repo: string): readonly CiWorkflowConfig[] {
  const files = listLocalWorkflowFiles(repoDir);
  if (!files) throw new Error(`No workflows found in ${path.join(repoDir, ".github", "workflows")}; pass --workflow <file> for ${repo}.`);
  return files.map(workflow => ({ workflow, gate: null, streakJobs: [] }));
}

function resolveWorkflowConfigs(repo: string, repoDir: string, explicit: readonly CiWorkflowConfig[] | undefined): readonly CiWorkflowConfig[] {
  if (explicit && explicit.length > 0) return explicit;
  if (repo === DEFAULT_CI_REPO) return CI_WORKFLOWS;
  return discoverWorkflows(repoDir, repo);
}

/** Parse repeated `--workflow` flags, applying Tearleads gate/streak presets only for `DEFAULT_CI_REPO`. */
export function parseWorkflowFlags(names: readonly string[] | undefined, repo: string = DEFAULT_CI_REPO): CiWorkflowConfig[] | undefined {
  if (!names || names.length === 0) return undefined;
  const unique = [...new Set(names)];
  for (const name of unique) {
    if (!WORKFLOW_FILE.test(name)) throw new Error(`--workflow must be a workflow filename such as 'ci.yml', not '${name}'.`);
  }
  const presets = repo === DEFAULT_CI_REPO ? CI_WORKFLOWS : [];
  return unique.map(workflow => presets.find(config => config.workflow === workflow) ?? { workflow, gate: null, streakJobs: [] });
}

function assertSafeWorkflowSubset(
  repo: string,
  repoDir: string,
  selected: readonly CiWorkflowConfig[] | undefined,
  hasExplicitOut: boolean,
  mirrorR2: boolean,
): void {
  if (!selected || selected.length === 0) return;
  const full = repo === DEFAULT_CI_REPO ? CI_WORKFLOWS.map(config => config.workflow) : listLocalWorkflowFiles(repoDir);
  const selectedSet = new Set(selected.map(config => config.workflow));
  const verifiedFull = full !== null && !full.some(workflow => !selectedSet.has(workflow));
  if (verifiedFull) return;
  if (mirrorR2) throw new Error(`--mirror-r2 cannot be combined with a partial or unverified --workflow set for ${repo}.`);
  if (!hasExplicitOut) {
    throw new Error(`--workflow selects a subset (or unverified set) of ${repo}'s workflows; pass --out so the default ci-timings.json is not overwritten.`);
  }
}

type StreamSummary = { since: string | null; complete: boolean; skipped: number };

function buildExportArgs(request: ExportRequest): string[] {
  const args = ["ci", "timings", "--json", "--jsonl", "--workflow", request.workflow, "--since", request.since];
  if (request.gate) args.push("--gate", request.gate);
  if (request.turboCache) args.push("--turbo-cache");
  if (request.knownFile) args.push("--known", request.knownFile);
  return args;
}

function exportCloseError(
  workflow: string,
  parseError: Error | null,
  code: number | null,
  signal: NodeJS.Signals | null,
  summary: StreamSummary | null,
): Error | null {
  if (parseError) return parseError;
  if (signal) return new Error(`agent-tool ci timings --workflow ${workflow} killed by ${signal}.`);
  if (code !== 0) return new Error(`agent-tool ci timings --workflow ${workflow} exited ${code}.`);
  if (!summary) return new Error(`agent-tool ci timings --workflow ${workflow} exited without a summary record.`);
  return null;
}

interface JsonlStreamCollector {
  readonly runs: StoredRun[];
  readonly getSummary: () => StreamSummary | null;
  readonly getParseError: () => Error | null;
  readonly pushChunk: (chunk: string) => void;
  readonly flush: () => void;
}

function createJsonlCollector(
  repo: string,
  workflow: string,
  source: string,
  onRun: ((run: StoredRun) => void) | undefined,
  onError: () => void,
): JsonlStreamCollector {
  const runs: StoredRun[] = [];
  let summary: StreamSummary | null = null;
  let parseError: Error | null = null;
  let buffer = "";

  const processLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line || parseError) return;
    try {
      const record = parseTimingsJsonlLine(line, repo, workflow, source);
      if (record.type === "run") {
        runs.push(record.run);
        onRun?.(record.run);
      } else {
        summary = { since: record.since, complete: record.complete, skipped: record.skipped };
      }
    } catch (error) {
      parseError = error instanceof Error ? error : new Error(String(error));
      onError();
    }
  };

  return {
    runs,
    getSummary: () => summary,
    getParseError: () => parseError,
    pushChunk(chunk: string) {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        processLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
    },
    flush() {
      if (buffer.trim()) processLine(buffer);
      buffer = "";
    },
  };
}

function killChildGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Child already exited.
    }
  }
}

/**
 * Run the pinned agent-tool's streaming `--jsonl` export in a clone of the
 * repository, forwarding each incoming run to `request.onRun` so the caller can
 * checkpoint progress incrementally to disk.
 */
function runAgentToolExport(request: ExportRequest, repo: string, onInterrupt: () => void): Promise<TimingsExport> {
  const args = buildExportArgs(request);
  const source = `agent-tool export of ${request.workflow}`;
  return new Promise((resolve, reject) => {
    const child = spawn(path.join(ROOT, "node_modules", ".bin", "agent-tool"), args, {
      cwd: request.repoDir,
      detached: true,
      stdio: ["ignore", "pipe", "inherit"],
    });
    const collector = createJsonlCollector(repo, request.workflow, source, request.onRun, () => killChildGroup(child.pid, "SIGTERM"));
    let settled = false;

    const handleSignal = (signal: NodeJS.Signals) => {
      detachSignals();
      try {
        onInterrupt();
      } catch {
        // Best-effort checkpoint before terminating on signal.
      }
      killChildGroup(child.pid, signal);
      process.kill(process.pid, signal);
    };
    const onSigTerm = () => handleSignal("SIGTERM");
    const onSigInt = () => handleSignal("SIGINT");
    const detachSignals = () => {
      process.off("SIGTERM", onSigTerm);
      process.off("SIGINT", onSigInt);
    };
    process.on("SIGTERM", onSigTerm);
    process.on("SIGINT", onSigInt);

    const finish = (error: Error | null, value?: TimingsExport) => {
      if (settled) return;
      settled = true;
      detachSignals();
      if (error) reject(error);
      else resolve(value!);
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => collector.pushChunk(chunk));
    child.on("error", error => finish(new Error(`Could not run agent-tool: ${error.message}`)));
    child.on("close", (code, signal) => {
      collector.flush();
      const summary = collector.getSummary();
      const error = exportCloseError(request.workflow, collector.getParseError(), code, signal, summary);
      if (error) finish(error);
      else
        finish(null, { repo, workflow: request.workflow, since: summary!.since, complete: summary!.complete, skipped: summary!.skipped, runs: collector.runs });
    });
  });
}

function repositoryIsPublic(repo: string): boolean {
  const view = JSON.parse(runGh(["repo", "view", repo, "--json", "isPrivate"])) as { isPrivate?: unknown };
  return view.isPrivate === false;
}

function readImports(files: readonly string[], repo: string): TimingsExport[] {
  return files.map(file => parseTimingsExport(readFileSync(file, "utf8"), repo, file));
}

function mergedStoreGate(remote: RunStore, local: RunStore): string | null | undefined {
  if (remote.runs.length === 0) return local.gate;
  if (local.runs.length === 0) return remote.gate;
  return remote.gate === local.gate ? local.gate : undefined;
}

async function withRemote(store: RunStore, repo: string, options: CiReportOptions): Promise<RunStore> {
  if (!options.remote) return store;
  const text = await options.remote.store.read(remoteKey(options.remote.prefix, repo, `${store.workflow}.json`));
  if (text === null) return store;
  const remote = parseRunStore(text, repo, store.workflow, `R2 ${store.workflow}.json`);
  const gate = mergedStoreGate(remote, store);
  return {
    schemaVersion: 1,
    repo: store.repo,
    workflow: store.workflow,
    ...(gate !== undefined ? { gate } : {}),
    pendingSince: earlierDay(remote.pendingSince, store.pendingSince),
    runs: mergeRuns(remote.runs, store.runs),
  };
}

function writeKnownTempFile(store: RunStore, gate: string | null, forceRefresh: boolean): { dir: string; file: string } | null {
  if (forceRefresh) return null;
  const payload = serializeKnownRuns(store, gate);
  if (payload === null) return null;
  const dir = mkdtempSync(path.join(tmpdir(), "ci-report-known-"));
  const file = path.join(dir, "known.json");
  writeFileSync(file, payload, { mode: 0o600 });
  return { dir, file };
}

async function fetchExport(
  config: CiWorkflowConfig,
  repo: string,
  store: RunStore,
  options: CiReportOptions,
  since: string,
  onRun: (run: StoredRun) => void,
  onInterrupt: () => void,
): Promise<TimingsExport> {
  // Explicit --since bypasses --known so callers can re-fetch and repair stored timings over a window.
  const known = writeKnownTempFile(store, config.gate, options.since !== undefined);
  const cleanupKnown = () => {
    if (known) rmSync(known.dir, { recursive: true, force: true });
  };
  const request: ExportRequest = {
    workflow: config.workflow,
    gate: config.gate,
    since,
    turboCache: options.turboCache ?? false,
    repoDir: options.repoDir,
    knownFile: known?.file ?? null,
    onRun,
  };
  try {
    if (options.runExport) {
      const text = await options.runExport(request);
      return parseTimingsExport(text, repo, `agent-tool export of ${config.workflow}`);
    }
    return await runAgentToolExport(request, repo, () => {
      onInterrupt();
      cleanupKnown();
    });
  } finally {
    cleanupKnown();
  }
}

function importGate(stored: RunStore, matched: readonly TimingsExport[]): string | null | undefined {
  if (matched.length === 0) return stored.gate;
  const importedGates = new Set(matched.map(item => item.gate));
  const single = importedGates.size === 1 ? [...importedGates][0] : undefined;
  if (stored.runs.length === 0) return single;
  return stored.gate === single ? stored.gate : undefined;
}

function updateStoreFromImports(
  file: string,
  config: CiWorkflowConfig,
  stored: RunStore,
  imports: readonly TimingsExport[],
  basePending: string | null,
): { store: RunStore; receipt: CiWorkflowReceipt } {
  const matched = imports.filter(item => item.workflow === config.workflow);
  const incoming = matched.flatMap(item => item.runs);
  const pendingSince = matched.reduce((pending, item) => pendingAfter(pending, item.since, item.complete), basePending);
  const gate = importGate(stored, matched);
  const store: RunStore = {
    schemaVersion: 1,
    repo: stored.repo,
    workflow: stored.workflow,
    ...(gate !== undefined ? { gate } : {}),
    pendingSince,
    runs: mergeRuns(stored.runs, incoming),
  };
  writeFileAtomic(file, serializeRunStore(store), 0o600);
  const complete = matched.every(item => item.complete);
  if (!complete) process.stderr.write(`${config.workflow}: the export stopped before its oldest run; the next run reads from ${pendingSince} again.\n`);
  return {
    store,
    receipt: { workflow: config.workflow, since: null, fetchedRuns: incoming.length, skippedRuns: 0, complete, storedRuns: store.runs.length },
  };
}

interface CheckpointWriter {
  readonly onRun: (run: StoredRun) => void;
  readonly flush: () => void;
  readonly finalize: (incoming: readonly StoredRun[]) => readonly StoredRun[];
}

function createCheckpointWriter(file: string, stored: RunStore, gate: string | null, pendingSince: string | null): CheckpointWriter {
  const checkpointGate = stored.runs.length === 0 || stored.gate === gate ? gate : stored.gate;
  let mergedRuns = stored.runs;
  const pendingIncoming: StoredRun[] = [];
  let lastFlushMs = Date.now();

  const flush = (): void => {
    if (pendingIncoming.length === 0) return;
    const nextRuns = mergeRuns(mergedRuns, pendingIncoming);
    const snapshot: RunStore = {
      schemaVersion: 1,
      repo: stored.repo,
      workflow: stored.workflow,
      ...(checkpointGate !== undefined ? { gate: checkpointGate } : {}),
      pendingSince,
      runs: nextRuns,
    };
    writeFileAtomic(file, serializeRunStore(snapshot), 0o600);
    mergedRuns = nextRuns;
    pendingIncoming.length = 0;
    lastFlushMs = Date.now();
  };

  return {
    flush,
    onRun(run: StoredRun) {
      pendingIncoming.push(run);
      if (pendingIncoming.length >= CHECKPOINT_EVERY_RUNS || Date.now() - lastFlushMs >= CHECKPOINT_EVERY_MS) flush();
    },
    finalize(incoming: readonly StoredRun[]) {
      const drained = pendingIncoming.length > 0 ? mergeRuns(mergedRuns, pendingIncoming) : mergedRuns;
      pendingIncoming.length = 0;
      mergedRuns = mergeRuns(drained, incoming);
      return mergedRuns;
    },
  };
}

function flushSafely(writer: CheckpointWriter): void {
  try {
    writer.flush();
  } catch {
    // Preserve the original export failure if the best-effort checkpoint write also fails.
  }
}

async function updateStore(
  config: CiWorkflowConfig,
  repo: string,
  imports: readonly TimingsExport[] | null,
  options: CiReportOptions,
  now: Date,
): Promise<{ store: RunStore; receipt: CiWorkflowReceipt }> {
  const file = storeFile(options.cacheDir, repo, config.workflow);
  const stored = await withRemote(readRunStore(file, repo, config.workflow), repo, options);
  const basePending = livePending(stored.pendingSince, now, RETENTION_DAYS);
  if (imports) return updateStoreFromImports(file, config, stored, imports, basePending);

  const since = options.since ?? nextSince(stored, now, RETENTION_DAYS, LOOKBACK_DAYS);
  const writer = createCheckpointWriter(file, stored, config.gate, earlierDay(basePending, since));
  let fetched: TimingsExport;
  try {
    fetched = await fetchExport(config, repo, stored, options, since, writer.onRun, writer.flush);
  } catch (error) {
    flushSafely(writer);
    throw error;
  }

  const pendingSince = pendingAfter(basePending, fetched.since, fetched.complete);
  const store: RunStore = {
    schemaVersion: 1,
    repo: stored.repo,
    workflow: stored.workflow,
    gate: config.gate,
    pendingSince,
    runs: writer.finalize(fetched.runs),
  };
  writeFileAtomic(file, serializeRunStore(store), 0o600);
  if (!fetched.complete) process.stderr.write(`${config.workflow}: the export stopped before its oldest run; the next run reads from ${pendingSince} again.\n`);
  return {
    store,
    receipt: {
      workflow: config.workflow,
      since,
      fetchedRuns: fetched.runs.length,
      skippedRuns: fetched.skipped,
      complete: fetched.complete,
      storedRuns: store.runs.length,
    },
  };
}

function checkImports(imports: readonly TimingsExport[], workflows: readonly CiWorkflowConfig[]): void {
  const known = new Set(workflows.map(config => config.workflow));
  const unknown = imports.find(item => !known.has(item.workflow));
  if (unknown) throw new Error(`An imported export covers ${unknown.workflow}, which ci:report does not track.`);
}

async function mirror(options: CiReportOptions, repo: string, stores: readonly RunStore[], summaryText: string): Promise<string[]> {
  if (!options.remote) return [];
  const keys: string[] = [];
  for (const store of stores) {
    const key = remoteKey(options.remote.prefix, repo, `${store.workflow}.json`);
    await options.remote.store.write(key, serializeRunStore(store));
    keys.push(key);
  }
  const summaryKey = remoteKey(options.remote.prefix, repo, "ci-timings.json");
  await options.remote.store.write(summaryKey, summaryText);
  return [...keys, summaryKey];
}

/** Merge new runs into each workflow's store and write the public summary. */
export async function generateCiReport(options: CiReportOptions): Promise<CiReportReceipt> {
  if (options.imports?.length && (options.since || options.turboCache)) {
    throw new Error("--import merges saved exports as they are; it cannot take --since or --turbo-cache.");
  }
  const repo = parseRepoArg(options.repo, DEFAULT_CI_REPO);
  const workflows = resolveWorkflowConfigs(repo, options.repoDir, options.workflows);
  if (!(options.isPublic ?? repositoryIsPublic)(repo)) throw new Error(`Refusing to publish CI timings: GitHub does not report ${repo} as public.`);
  const now = options.now ?? new Date();
  const imports = options.imports?.length ? readImports(options.imports, repo) : null;
  if (imports) checkImports(imports, workflows);
  const updated = [];
  for (const config of workflows) updated.push({ config, ...(await updateStore(config, repo, imports, options, now)) });
  const summary = buildCiTimingsSummary(repo, updated, now, RECENT_DAYS);
  assertCiTimingsSummary(summary);
  const text = `${JSON.stringify(summary, null, 2)}\n`;
  writeFileAtomic(options.outPath, text);
  const mirroredKeys = await mirror(
    options,
    repo,
    updated.map(item => item.store),
    text,
  );
  return { outPath: options.outPath, generatedAt: summary.generatedAt, workflows: updated.map(item => item.receipt), mirroredKeys };
}

function validSince(since: string | undefined): string | undefined {
  if (since !== undefined && !isDate(since)) {
    throw new Error(`--since must be a YYYY-MM-DD date, not '${since}'.`);
  }
  return since;
}

const resolved = (value: string | undefined): string | undefined => (value ? path.resolve(value) : undefined);

function defaultRepoDir(repo: string, explicit: string | undefined): string {
  if (explicit) return path.resolve(explicit);
  const owner = repo.slice(0, repo.indexOf("/"));
  if (owner !== "a2f0") throw new Error(`--repo-dir is required for repositories outside 'a2f0/' (got '${repo}').`);
  return checkoutPath(ROOT, repo);
}

async function runInner(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      repo: { type: "string" },
      workflow: { type: "string", multiple: true },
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
  const repo = parseRepoArg(values.repo, DEFAULT_CI_REPO);
  const repoDir = defaultRepoDir(repo, values["repo-dir"]);
  const workflows = parseWorkflowFlags(values.workflow, repo);
  assertSafeWorkflowSubset(repo, repoDir, workflows, Boolean(values.out), values["mirror-r2"]);
  const receipt = await generateCiReport({
    repo,
    workflows,
    outPath: resolved(values.out) ?? defaultCiTimingsPath(process.env, repo),
    repoDir,
    cacheDir: resolved(values["cache-dir"]) ?? defaultCiCacheDir(),
    since: validSince(values.since),
    imports: (values.import ?? []).map(file => path.resolve(file)),
    turboCache: values["turbo-cache"],
    remote: resolveMirrorRemote(values["mirror-r2"], resolved(values["r2-env-file"])),
  });
  process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
  return 0;
}

export function run(argv: string[]): Promise<number> {
  return runReportCli(() => runInner(argv));
}
