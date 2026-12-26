import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { runGh } from "../../../src/gh";
import { checkoutPath } from "../../../src/manifest";
import { isDate } from "../contributions/history";
import { defaultRepoArtifactPath, parseRepoArg, writeFileAtomic } from "../shared/publish";
import { type DayTraffic, fillWindow, parseTraffic, parseViews, recordTraffic, TRAFFIC_FILE, type Traffic } from "../traffic/history";
import { buildDeliverySummary } from "./aggregate";
import { fetchMergedPrs, type MergedPrFetch } from "./prs";
import { assertDeliverySummary } from "./schema";

const ROOT = path.resolve(import.meta.dir, "../../..");
const DEFAULT_DELIVERY_REPO = "a2f0/tearleads";
/** The owner's profile repository, whose matrix checkout holds the traffic history `bun run traffic` keeps. */
const PROFILE_REPO = "a2f0/a2f0";

const USAGE = `Usage: bun run delivery:report [options]

Aggregate a public repository's merged pull requests (default: ${DEFAULT_DELIVERY_REPO};
daily and weekly counts, open-to-merge lead time, size distribution,
Conventional Commit type mix) and its page-view trend from the profile
repository's ${TRAFFIC_FILE} (bun run traffic), refreshed with GitHub's current
14-day window, into the closed-schema delivery.json outside Git. Writes nothing else.

Options:
  --repo <owner/name>    Target GitHub repository (default: ${DEFAULT_DELIVERY_REPO})
  --out <file>           Summary path (default: $MATRIX_ARTIFACTS_DIR/<name>/delivery.json or ../matrix-artifacts/<name>/delivery.json)
  --since <YYYY-MM-DD>   Count pull requests created on or after this UTC day (default: all)
  --traffic-file <file>  Traffic history to read (default: ${TRAFFIC_FILE} in the ${PROFILE_REPO} checkout; skipped when missing)
  --skip-live-traffic    Do not read GitHub's current traffic window (it needs push access; without it the stored history is used)
  --help                 Show this help
`;

export interface DeliveryReportOptions {
  readonly repo?: string;
  readonly outPath: string;
  readonly since?: string | null;
  readonly trafficFile?: string | null;
  readonly liveTraffic?: boolean;
  readonly now?: Date;
  readonly fetchPrs?: (repo: string, since: string | null) => MergedPrFetch;
  readonly fetchViews?: (repo: string) => unknown;
}

export interface DeliveryReportReceipt {
  readonly outPath: string;
  readonly generatedAt: string;
  readonly mergedPrs: number;
  readonly firstMergedDate: string | null;
  readonly lastMergedDate: string | null;
  readonly trafficDays: number;
  readonly liveTrafficDays: number;
}

export function defaultDeliveryPath(env: NodeJS.ProcessEnv = process.env, repo: string = DEFAULT_DELIVERY_REPO): string {
  return defaultRepoArtifactPath(env, repo, "delivery.json");
}

const ghViews = (repo: string): unknown => JSON.parse(runGh(["api", `repos/${repo}/traffic/views?per=day`]));

/**
 * Slice stored traffic history from the first day that recorded `repo` onward,
 * or return null when `repo` never appears, so neither untracked repositories
 * nor ones added to the matrix later inherit fabricated zero-view days.
 */
function storedTrafficForRepo(stored: Traffic, repo: string): Traffic | null {
  const dates = Object.keys(stored.days).sort();
  const firstIndex = dates.findIndex(date => Object.hasOwn(stored.days[date]!, repo));
  if (firstIndex === -1) return null;
  const days = Object.fromEntries(dates.slice(firstIndex).map(date => [date, stored.days[date]!]));
  return { ...stored, days };
}

/** The stored history (from the first day it tracked `repo`), with the repository's current GitHub window merged in when asked, the way `bun run traffic` merges it. */
function loadTraffic(repo: string, options: DeliveryReportOptions, now: Date): { traffic: Traffic | null; liveDays: number } {
  const file = options.trafficFile;
  const parsed = file && existsSync(file) ? parseTraffic(readFileSync(file, "utf8"), file) : null;
  const stored = parsed ? storedTrafficForRepo(parsed, repo) : null;
  if (!options.liveTraffic) return { traffic: stored, liveDays: 0 };
  let days: Map<string, DayTraffic>;
  try {
    days = fillWindow(parseViews(repo, (options.fetchViews ?? ghViews)(repo)));
  } catch (error) {
    // Reading traffic needs push access; the stored history still gives the trend when present.
    process.stderr.write(`Using the stored traffic history only: ${error instanceof Error ? error.message : String(error)}\n`);
    return { traffic: stored, liveDays: 0 };
  }
  return { traffic: recordTraffic(stored, now.toISOString(), new Map([[repo, days]])), liveDays: days.size };
}

/** Fetch, aggregate, check, and write `delivery.json`. */
export function generateDeliveryReport(options: DeliveryReportOptions): DeliveryReportReceipt {
  const repo = parseRepoArg(options.repo, DEFAULT_DELIVERY_REPO);
  const now = options.now ?? new Date();
  const since = options.since ?? null;
  const fetched = (options.fetchPrs ?? fetchMergedPrs)(repo, since);
  if (fetched.isPrivate) throw new Error(`Refusing to publish delivery metrics: GitHub does not report ${repo} as public.`);
  const { traffic, liveDays } = loadTraffic(repo, options, now);
  const summary = buildDeliverySummary({ repo, since, prs: fetched.prs, traffic, now });
  assertDeliverySummary(summary);
  writeFileAtomic(options.outPath, `${JSON.stringify(summary, null, 2)}\n`);
  return {
    outPath: options.outPath,
    generatedAt: summary.generatedAt,
    mergedPrs: summary.totals.mergedPrs,
    firstMergedDate: summary.firstMergedDate,
    lastMergedDate: summary.lastMergedDate,
    trafficDays: summary.traffic?.daily.length ?? 0,
    liveTrafficDays: liveDays,
  };
}

function validSince(since: string | undefined): string | null {
  if (since === undefined) return null;
  if (!isDate(since)) throw new Error(`--since must be a YYYY-MM-DD date, not '${since}'.`);
  return since;
}

function runInner(argv: string[]): number {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      repo: { type: "string" },
      out: { type: "string" },
      since: { type: "string" },
      "traffic-file": { type: "string" },
      "skip-live-traffic": { type: "boolean", default: false },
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
  const repo = parseRepoArg(values.repo, DEFAULT_DELIVERY_REPO);
  const receipt = generateDeliveryReport({
    repo,
    outPath: values.out ? path.resolve(values.out) : defaultDeliveryPath(process.env, repo),
    since: validSince(values.since),
    trafficFile: values["traffic-file"] ? path.resolve(values["traffic-file"]) : path.join(checkoutPath(ROOT, PROFILE_REPO), TRAFFIC_FILE),
    liveTraffic: !values["skip-live-traffic"],
  });
  process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
  return 0;
}

export function run(argv: string[]): number {
  try {
    return runInner(argv);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
