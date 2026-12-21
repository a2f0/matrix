import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { runGh } from "../../../src/gh";
import { checkoutPath } from "../../../src/manifest";
import { isDate } from "../contributions/history";
import { artifactsRoot, writeFileAtomic } from "../shared/publish";
import { type DayTraffic, fillWindow, parseTraffic, parseViews, recordTraffic, TRAFFIC_FILE, type Traffic } from "../traffic/history";
import { buildDeliverySummary } from "./aggregate";
import { fetchMergedPrs, type MergedPrFetch } from "./prs";
import { assertDeliverySummary } from "./schema";

const ROOT = path.resolve(import.meta.dir, "../../..");
const DELIVERY_REPO = "a2f0/tearleads";
/** The owner's profile repository, whose matrix checkout holds the traffic history `bun run traffic` keeps. */
const PROFILE_REPO = "a2f0/a2f0";

const USAGE = `Usage: bun run delivery:report [options]

Aggregate ${DELIVERY_REPO}'s merged pull requests (daily and weekly counts,
open-to-merge lead time, size distribution, Conventional Commit type mix) and
its page-view trend from the profile repository's ${TRAFFIC_FILE} (bun run
traffic), refreshed with GitHub's current 14-day window, into the
closed-schema delivery.json outside Git. Writes nothing else.

Options:
  --out <file>           Summary path (default: $MATRIX_ARTIFACTS_DIR/tearleads/delivery.json or ../matrix-artifacts/tearleads/delivery.json)
  --since <YYYY-MM-DD>   Count pull requests created on or after this UTC day (default: all)
  --traffic-file <file>  Traffic history to read (default: ${TRAFFIC_FILE} in the ${PROFILE_REPO} checkout; skipped when missing)
  --skip-live-traffic    Do not read GitHub's current traffic window (it needs push access; without it the stored history is used)
  --help                 Show this help
`;

export interface DeliveryReportOptions {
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

export function defaultDeliveryPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(artifactsRoot(env), "tearleads", "delivery.json");
}

const ghViews = (repo: string): unknown => JSON.parse(runGh(["api", `repos/${repo}/traffic/views?per=day`]));

/** The stored history, with the repository's current GitHub window merged in when asked, the way `bun run traffic` merges it. */
function loadTraffic(options: DeliveryReportOptions, now: Date): { traffic: Traffic | null; liveDays: number } {
  const file = options.trafficFile;
  const stored = file && existsSync(file) ? parseTraffic(readFileSync(file, "utf8"), file) : null;
  if (!options.liveTraffic) return { traffic: stored, liveDays: 0 };
  let days: Map<string, DayTraffic>;
  try {
    days = fillWindow(parseViews(DELIVERY_REPO, (options.fetchViews ?? ghViews)(DELIVERY_REPO)));
  } catch (error) {
    // Reading traffic needs push access; the stored history still gives the trend.
    process.stderr.write(`Using the stored traffic history only: ${error instanceof Error ? error.message : String(error)}\n`);
    return { traffic: stored, liveDays: 0 };
  }
  return { traffic: recordTraffic(stored, now.toISOString(), new Map([[DELIVERY_REPO, days]])), liveDays: days.size };
}

/** Fetch, aggregate, check, and write `delivery.json`. */
export function generateDeliveryReport(options: DeliveryReportOptions): DeliveryReportReceipt {
  const now = options.now ?? new Date();
  const since = options.since ?? null;
  const fetched = (options.fetchPrs ?? fetchMergedPrs)(DELIVERY_REPO, since);
  if (fetched.isPrivate) throw new Error(`Refusing to publish delivery metrics: GitHub does not report ${DELIVERY_REPO} as public.`);
  const { traffic, liveDays } = loadTraffic(options, now);
  const summary = buildDeliverySummary({ repo: DELIVERY_REPO, since, prs: fetched.prs, traffic, now });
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
  const receipt = generateDeliveryReport({
    outPath: values.out ? path.resolve(values.out) : defaultDeliveryPath(),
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
