import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { includingWorkspace, matrixScope } from "../../../skills/merged-commits/scripts/github";
import { FLEET_CONCURRENCY, mapConcurrent } from "../../../src/async";
import { runGhAsync } from "../../../src/gh";
import { plural } from "../../../src/text";
import { profileCheckout } from "../contributions/update";
import { runReportCli, writeFileAtomic } from "../shared/publish";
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

async function fetchViews(repo: string): Promise<Map<string, DayTraffic>> {
  return fillWindow(parseViews(repo, JSON.parse(await runGhAsync(["api", `repos/${repo}/traffic/views?per=day`]))));
}

async function main(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { profile: { type: "string" }, help: { type: "boolean", short: "h" } } });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const { repos, workspace } = matrixScope(ROOT);
  const profile = values.profile ? path.resolve(values.profile) : profileCheckout(ROOT, repos, workspace);
  const file = path.join(profile, TRAFFIC_FILE);
  const stored = existsSync(file) ? parseTraffic(readFileSync(file, "utf8"), file) : null;
  if (stored && Date.parse(stored.asOf) > Date.now())
    throw new Error(`${TRAFFIC_FILE} was fetched at ${stored.asOf}, after now (${new Date().toISOString()}); check this machine's clock.`);
  const scope = includingWorkspace(repos, workspace);
  const results = await mapConcurrent(scope, FLEET_CONCURRENCY, async repo => {
    try {
      const days = await fetchViews(repo);
      const uniques = [...days.values()].reduce((total, day) => total + day.uniques, 0);
      console.error(`${repo}: ${plural(uniques, "daily unique visitor")} over ${plural(days.size, "day")}`);
      return { repo, days };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(message.includes(repo) ? message : `${repo}: ${message}`);
    }
  });
  const fetched = new Map<string, Map<string, DayTraffic>>();
  for (const { repo, days } of results) fetched.set(repo, days);
  // Taken after every fetch, so a run that crosses UTC midnight still covers the newest day GitHub reported.
  const asOf = new Date().toISOString();
  const traffic = recordTraffic(stored, asOf, fetched);
  writeFileAtomic(file, serializeTraffic(traffic));
  const dates = [...new Set([...fetched.values()].flatMap(days => [...days.keys()]))].sort();
  const totals = [...fetched.values()]
    .flatMap(days => [...days.values()])
    .reduce((total, day) => ({ views: total.views + day.views, uniques: total.uniques + day.uniques }), { views: 0, uniques: 0 });
  console.log(
    JSON.stringify({ profile, asOf, repositories: fetched.size, fetched: { first: dates[0], last: dates.at(-1), days: dates.length, ...totals } }, null, 2),
  );
  return 0;
}

/** Update the profile's traffic history for `args`, returning the exit status. */
export function run(args: string[]): Promise<number> {
  return runReportCli(() => main(args));
}
