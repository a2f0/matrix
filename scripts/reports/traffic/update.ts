import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { includingWorkspace, matrixScope } from "../../../skills/merged-commits/scripts/github";
import { runGh } from "../../../src/gh";
import { plural } from "../../../src/text";
import { profileCheckout } from "../contributions/update";
import { type DayTraffic, fillWindow, parseTraffic, parseViews, recordTraffic, serializeTraffic, TRAFFIC_FILE } from "./history";

const USAGE = `Usage: bun run traffic [--profile DIR]
       scripts/reports/updateTraffic.ts [same options]

Record each matrix.json repository's and this workspace's daily page views and
unique visitors from GitHub's traffic API into the profile repository's
${TRAFFIC_FILE}, which that repository's web page charts. GitHub keeps only the
last 14 days, so each run replaces those days and keeps every older day; run
it at least every two weeks or days are lost. Days are UTC, as GitHub buckets
them, and reading traffic needs push access to each repository.
It writes into the checkout of <owner>/<owner> from matrix.json only when that
checkout is ready, as bun run status reports it, apart from changes to the
files this and bun run contributions write; --profile writes into another
directory as it is.
Requires an authenticated gh CLI. Prints JSON; progress goes to stderr.
`;

const ROOT = path.resolve(import.meta.dir, "../../..");

function fetchViews(repo: string): Map<string, DayTraffic> {
  // GitHub's window ends the day before the UTC date it answers on; take that date before asking.
  const today = new Date().toISOString().slice(0, 10);
  return fillWindow(parseViews(repo, JSON.parse(runGh(["api", `repos/${repo}/traffic/views?per=day`]))), today);
}

function main(args: string[]) {
  const { values } = parseArgs({ args, options: { profile: { type: "string" }, help: { type: "boolean", short: "h" } } });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  const { repos, workspace } = matrixScope(ROOT);
  const profile = values.profile ? path.resolve(values.profile) : profileCheckout(ROOT, repos, workspace);
  const file = path.join(profile, TRAFFIC_FILE);
  const stored = existsSync(file) ? parseTraffic(readFileSync(file, "utf8"), file) : null;
  if (stored && Date.parse(stored.asOf) > Date.now())
    throw new Error(`${TRAFFIC_FILE} was fetched at ${stored.asOf}, after now (${new Date().toISOString()}); check this machine's clock.`);
  const fetched = new Map<string, Map<string, DayTraffic>>();
  for (const repo of includingWorkspace(repos, workspace)) {
    const days = fetchViews(repo);
    const uniques = [...days.values()].reduce((total, day) => total + day.uniques, 0);
    console.error(`${repo}: ${plural(uniques, "daily unique visitor")} over ${plural(days.size, "day")}`);
    fetched.set(repo, days);
  }
  // Taken after every fetch, so a run that crosses UTC midnight still covers the newest day GitHub reported.
  const asOf = new Date().toISOString();
  const traffic = recordTraffic(stored, asOf, fetched);
  mkdirSync(path.dirname(file), { recursive: true });
  // Replace the file whole, so an interrupted run leaves the previous history.
  writeFileSync(`${file}.tmp`, serializeTraffic(traffic));
  renameSync(`${file}.tmp`, file);
  const dates = [...new Set([...fetched.values()].flatMap(days => [...days.keys()]))].sort();
  const totals = [...fetched.values()]
    .flatMap(days => [...days.values()])
    .reduce((total, day) => ({ views: total.views + day.views, uniques: total.uniques + day.uniques }), { views: 0, uniques: 0 });
  console.log(
    JSON.stringify({ profile, asOf, repositories: fetched.size, fetched: { first: dates[0], last: dates.at(-1), days: dates.length, ...totals } }, null, 2),
  );
}

/** Update the profile's traffic history for `args`, returning the exit status. */
export function run(args: string[]): number {
  try {
    main(args);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
