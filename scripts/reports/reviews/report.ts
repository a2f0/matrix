import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { includingWorkspace, matrixScope } from "../../../skills/merged-commits/scripts/github";
import { reviewLedgerDir } from "../../../src/reviewSync";
import { buildPublicReviewsSummary } from "./aggregate";
import { type FetchRepoPrs, fetchRepoPrsViaGh, type GitHubPrRecord } from "./githubPrs";
import { loadReviewLedgers, type PairedReviewRun } from "./ledger";
import { defaultReviewsCacheDir, mirrorSummaryToR2, pullReviewsFromR2, type R2PullResult, resolveR2PullTarget } from "./r2Pull";

const ROOT = path.resolve(import.meta.dir, "../../..");
const DEFAULT_OUT = path.resolve(ROOT, "..", "matrix-artifacts", "reviews", "summary.json");
const LOOKBACK_SLACK_MS = 7 * 24 * 3_600_000;

const USAGE = `Usage: bun run reviews:report [options]

Aggregate immutable v1 agent-tool review ledger events (from private R2 cache
and/or local XDG ledger), filter strictly to the matrix public-repo allowlist,
join GitHub PR metadata, and write summary.json outside Git for static bundling.

Options:
  --out <file>          Output summary.json path (default: ../matrix-artifacts/reviews/summary.json)
  --local-only          Skip R2 pull and aggregate from the local review ledger only
  --r2-only             Aggregate from the R2 cache directory only (requires R2 config)
  --skip-github         Skip GitHub PR lookups via gh (recentPrs and round buckets stay empty)
  --mirror-r2           Also upload summary.json to <prefix>/v1/summary.json in private R2
  --cache-dir <dir>     Local cache directory for pulled R2 events
  --ledger-dir <dir>    Local agent-tool review ledger directory
  --r2-env-file <file>  Plain KEY=VALUE file holding R2 reader credentials
  --recent-limit <n>    Max recent PR rows to emit (default: 100)
  --help                Show this help
`;

export interface GenerateReportOptions {
  readonly outPath: string;
  readonly allowedRepos: readonly string[];
  readonly localOnly?: boolean;
  readonly r2Only?: boolean;
  readonly skipGithub?: boolean;
  readonly mirrorR2?: boolean;
  readonly cacheDir?: string;
  readonly ledgerDir?: string;
  readonly r2EnvFile?: string;
  readonly recentLimit?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchRepoPrs?: FetchRepoPrs;
  readonly now?: Date;
}

export interface GenerateReportReceipt {
  readonly outPath: string;
  readonly generatedAt: string;
  readonly newestEventAt: string | null;
  readonly repositories: readonly string[];
  readonly totals: {
    readonly runs: number;
    readonly liveRuns: number;
    readonly backfillRuns: number;
    readonly reviewed: number;
    readonly blocking: number;
    readonly failed: number;
    readonly abandoned: number;
    readonly matchedPrs: number;
  };
  readonly droppedRuns: number;
  readonly droppedCarried: number;
  readonly skippedFiles: number;
  readonly eventFilesRead: number;
  readonly r2Pull: R2PullResult | null;
  readonly mirroredR2Key: string | null;
}

function writeFileAtomic(targetPath: string, content: string): void {
  mkdirSync(path.dirname(targetPath), { recursive: true });
  const temp = `${targetPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, content, "utf8");
    renameSync(temp, targetPath);
  } finally {
    try {
      rmSync(temp, { force: true });
    } catch {}
  }
}

function earliestEventByRepo(runs: readonly PairedReviewRun[], allowed: ReadonlySet<string>): Map<string, string> {
  const canonical = new Map<string, string>();
  for (const repo of allowed) canonical.set(repo.toLowerCase(), repo);
  const earliest = new Map<string, number>();
  for (const run of runs) {
    const repo = run.repo ? canonical.get(run.repo.toLowerCase()) : undefined;
    if (!repo) continue;
    const ms = Date.parse(run.startedAt);
    const prev = earliest.get(repo);
    if (prev === undefined || ms < prev) earliest.set(repo, ms);
  }
  const out = new Map<string, string>();
  for (const [repo, ms] of earliest) out.set(repo, new Date(ms - LOOKBACK_SLACK_MS).toISOString());
  return out;
}

function collectGitHubPrs(
  runs: readonly PairedReviewRun[],
  allowedRepos: readonly string[],
  fetchRepoPrs: FetchRepoPrs,
  skipGithub: boolean,
): GitHubPrRecord[] {
  if (skipGithub) return [];
  const sinceByRepo = earliestEventByRepo(runs, new Set(allowedRepos));
  const prs: GitHubPrRecord[] = [];
  for (const [repo, sinceIso] of [...sinceByRepo.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    prs.push(...fetchRepoPrs(repo, sinceIso));
  }
  return prs;
}

function resolveReportDirs(
  options: GenerateReportOptions,
  env: NodeJS.ProcessEnv,
): { cacheDir: string; ledgerDir: string; target: ReturnType<typeof resolveR2PullTarget> } {
  const cacheDir = options.cacheDir ?? defaultReviewsCacheDir(env);
  const ledgerDir = options.ledgerDir ?? reviewLedgerDir(env);
  const target = options.localOnly ? null : resolveR2PullTarget({ env, envFile: options.r2EnvFile });
  if (options.r2Only && !target) {
    throw new Error("R2 configuration is required with --r2-only (set AGENT_TOOL_REVIEWS_R2_* or telemetry.json).");
  }
  if (options.mirrorR2 && !target) {
    throw new Error("R2 configuration is required with --mirror-r2.");
  }
  return { cacheDir, ledgerDir, target };
}

/** Generate and atomically write the public `summary.json` artifact. */
export async function generateReviewsReport(options: GenerateReportOptions): Promise<GenerateReportReceipt> {
  const env = options.env ?? process.env;
  const { cacheDir, ledgerDir, target } = resolveReportDirs(options, env);
  const r2Pull = target ? await pullReviewsFromR2(target, cacheDir) : null;
  const dirs = [...(r2Pull ? [cacheDir] : []), ...(options.r2Only ? [] : [ledgerDir])];

  const now = options.now ?? new Date();
  const loaded = loadReviewLedgers(dirs, now.getTime());
  const prs = collectGitHubPrs(loaded.runs, options.allowedRepos, options.fetchRepoPrs ?? fetchRepoPrsViaGh, options.skipGithub ?? false);
  const built = buildPublicReviewsSummary({
    runs: loaded.runs,
    carried: loaded.carried,
    allowedRepos: options.allowedRepos,
    prs,
    generatedAt: now.toISOString(),
    recentLimit: options.recentLimit,
  });

  const serialized = `${JSON.stringify(built.summary, null, 2)}\n`;
  writeFileAtomic(options.outPath, serialized);
  const mirroredR2Key = options.mirrorR2 && target ? await mirrorSummaryToR2(target, serialized) : null;

  return {
    outPath: options.outPath,
    generatedAt: built.summary.generatedAt,
    newestEventAt: built.summary.newestEventAt,
    repositories: built.summary.repositories,
    totals: {
      runs: built.summary.totals.runs,
      liveRuns: built.summary.totals.liveRuns,
      backfillRuns: built.summary.totals.backfillRuns,
      reviewed: built.summary.totals.reviewed,
      blocking: built.summary.totals.blocking,
      failed: built.summary.totals.failed,
      abandoned: built.summary.totals.abandoned,
      matchedPrs: built.summary.totals.matchedPrs,
    },
    droppedRuns: built.droppedRuns,
    droppedCarried: built.droppedCarried,
    skippedFiles: loaded.skippedFiles,
    eventFilesRead: loaded.eventFilesRead,
    r2Pull,
    mirroredR2Key,
  };
}

function parsePositiveInt(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) throw new Error(`Invalid ${flag} value '${raw}'; expected a positive integer.`);
  return Number(raw);
}

export async function run(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      out: { type: "string" },
      "local-only": { type: "boolean", default: false },
      "r2-only": { type: "boolean", default: false },
      "skip-github": { type: "boolean", default: false },
      "mirror-r2": { type: "boolean", default: false },
      "cache-dir": { type: "string" },
      "ledger-dir": { type: "string" },
      "r2-env-file": { type: "string" },
      "recent-limit": { type: "string" },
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
  if (values["local-only"] && values["r2-only"]) throw new Error("Choose either --local-only or --r2-only, not both.");

  const { repos, workspace } = matrixScope(ROOT);
  const allowedRepos = includingWorkspace(repos, workspace);
  const receipt = await generateReviewsReport({
    outPath: values.out ? path.resolve(values.out) : DEFAULT_OUT,
    allowedRepos,
    localOnly: values["local-only"],
    r2Only: values["r2-only"],
    skipGithub: values["skip-github"],
    mirrorR2: values["mirror-r2"],
    cacheDir: values["cache-dir"] ? path.resolve(values["cache-dir"]) : undefined,
    ledgerDir: values["ledger-dir"] ? path.resolve(values["ledger-dir"]) : undefined,
    r2EnvFile: values["r2-env-file"] ? path.resolve(values["r2-env-file"]) : undefined,
    recentLimit: parsePositiveInt(values["recent-limit"], "--recent-limit"),
  });
  process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
  return 0;
}
