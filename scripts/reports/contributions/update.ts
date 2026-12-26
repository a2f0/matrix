import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { localDate, onDates, selectRange } from "../../../skills/merged-commits/scripts/day";
import { countDays, type DayCount, includingWorkspace, matrixScope } from "../../../skills/merged-commits/scripts/github";
import { FLEET_CONCURRENCY, mapConcurrent } from "../../../src/async";
import { checkoutStatus, notReady } from "../../../src/checkouts";
import { gitOutput } from "../../../src/git";
import { checkoutPath, cloneUrl, loadManifest } from "../../../src/manifest";
import { runReportCli, writeFileAtomic } from "../shared/publish";
import { TRAFFIC_FILE } from "../traffic/history";
import {
  datesToCount,
  HISTORY_FILE,
  type History,
  isDate,
  parseHistory,
  type RepositoryCounts,
  recordCounts,
  serializeHistory,
  type TotalsHistory,
  upgradeHistory,
} from "./history";

const USAGE = `Usage: bun run contributions [--since YYYY-MM-DD] [--timezone IANA] [--profile DIR]
       scripts/reports/updateContributions.ts [same options]

Count the original (pre-squash) commits in PRs merged in each matrix.json
repository and this workspace for every day the profile repository's
${HISTORY_FILE} is missing or counted before the day ended, which that
repository's web page renders. The first run counts the last 53 weeks; --since
also counts every day from that date. --timezone sets the calendar of a new
history (default: this machine's).
It writes into the checkout of <owner>/<owner> from matrix.json only when that
checkout is ready, as bun run status reports it, apart from changes to the
files this and bun run traffic write; --profile writes into another directory
as it is.
Requires an authenticated gh CLI. Prints JSON; progress goes to stderr.
`;

const ROOT = path.resolve(import.meta.dir, "../../..");

/**
 * Whether `file` is one the workspace's report scripts write into the profile
 * checkout: this history or `bun run traffic`'s, so either runs after the other
 * before both ship.
 */
function isGenerated(file: string): boolean {
  return file === HISTORY_FILE || file === TRAFFIC_FILE;
}

/** The space-separated field where each kind of version 2 porcelain entry starts its path. */
const PATH_FIELD: Record<string, number> = { "1": 8, "2": 9, u: 10, "?": 1, "!": 1 };

/**
 * The checkout's changes, one entry per file, each listing its path and, for a
 * rename, its original path. Version 2 porcelain never starts an entry with a
 * space, which matters because matrix's Git helper trims output, and with -z
 * paths arrive unquoted.
 */
export function statusChanges(dir: string): string[][] {
  const fields = gitOutput(dir, ["status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignore-submodules=none"])
    .split("\0")
    .filter(field => field !== "");
  const changes: string[][] = [];
  for (let field = fields.shift(); field !== undefined; field = fields.shift()) {
    const paths = [
      field
        .split(" ")
        .slice(PATH_FIELD[field[0]!] ?? 1)
        .join(" "),
    ];
    // A rename or copy is followed by its original path.
    if (field.startsWith("2 ")) paths.push(fields.shift() ?? "");
    changes.push(paths);
  }
  return changes;
}

/**
 * Why a run must not write into a managed checkout, as `bun run status` would
 * say, ignoring changes to the files a run writes. Tracked files flagged
 * assume-unchanged or skip-worktree still count, as they do there.
 */
export function profileNotReady(root: string, repo: string, url = cloneUrl(repo, loadManifest(root).protocol)): string | undefined {
  const status = checkoutStatus(root, repo, url);
  if (status.ready || status.error || !status.present) return notReady(status);
  const dir = checkoutPath(root, repo);
  const others = statusChanges(dir).filter(paths => !paths.every(isGenerated)).length;
  const hidden = gitOutput(dir, ["ls-files", "-v"])
    .split("\n")
    .filter(line => /^[a-zS] /.test(line)).length;
  return notReady({ ...status, changes: others + hidden });
}

/**
 * The checkout of the workspace owner's profile repository, `<owner>/<owner>`,
 * which must be on its updated default branch so new counts never land in
 * other work.
 */
export function profileCheckout(root: string, repos: string[], workspace: string, notReadyReason = profileNotReady): string {
  const owner = workspace.split("/")[0]!;
  const repo = repos.find(candidate => candidate.toLowerCase() === `${owner}/${owner}`.toLowerCase());
  if (!repo) throw new Error(`matrix.json does not manage the profile repository ${owner}/${owner}; add it or pass --profile.`);
  const dir = checkoutPath(root, repo);
  if (!existsSync(dir)) throw new Error(`${dir} is missing; run bun run sync ${repo} first.`);
  const reason = notReadyReason(root, repo);
  if (reason)
    throw new Error(`${repo} is not ready for new counts (${reason}); return it to its updated default branch, or pass --profile to write into it as it is.`);
  return dir;
}

function validSince(since: string | undefined, today: string): string | undefined {
  if (since !== undefined && (!isDate(since) || since > today)) throw new Error(`--since must be a YYYY-MM-DD date no later than today (${today}).`);
  return since;
}

function resolveTimeZone(timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone }).resolvedOptions().timeZone;
}

function historyTimeZone(history: History | TotalsHistory | null, requested: string | undefined): string {
  if (!history) return resolveTimeZone(requested ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  // Compare resolved names, so a hand-written utc matches UTC.
  if (requested && resolveTimeZone(requested) !== resolveTimeZone(history.timeZone)) {
    throw new Error(`${HISTORY_FILE} records ${history.timeZone} days; it cannot mix in ${requested}.`);
  }
  return history.timeZone;
}

/** Record one repository's counts beside the others' on each day it merged anything. */
function addCounts(counts: Map<string, RepositoryCounts>, repo: string, days: Map<string, DayCount>) {
  for (const [date, day] of days) counts.set(date, { ...counts.get(date), [repo]: day });
}

function sum(days: Iterable<DayCount>): DayCount {
  let commits = 0;
  let pullRequests = 0;
  for (const day of days) {
    commits += day.commits;
    pullRequests += day.pullRequests;
  }
  return { commits, pullRequests };
}

async function main(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { since: { type: "string" }, timezone: { type: "string" }, profile: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const { repos, workspace } = matrixScope(ROOT);
  const profile = values.profile ? path.resolve(values.profile) : profileCheckout(ROOT, repos, workspace);
  const file = path.join(profile, HISTORY_FILE);
  const stored = existsSync(file) ? parseHistory(readFileSync(file, "utf8"), file) : null;
  const timeZone = historyTimeZone(stored, values.timezone);
  const now = new Date();
  const today = localDate(now, timeZone);
  // A history counted on a later date than today came from a clock that has
  // since moved back; recording an earlier asOf would strand its later days.
  if (stored && localDate(new Date(stored.asOf), timeZone) > today)
    throw new Error(`${HISTORY_FILE} was counted at ${stored.asOf}, after today (${today} in ${timeZone}); check this machine's clock.`);
  const { existing, since } = upgradeHistory(stored, validSince(values.since, today));
  const dates = datesToCount(existing, today, since);
  // Dates before today that are already final are skipped, not recounted.
  const window = onDates(selectRange(dates[0]!, today, timeZone, now), dates);
  const scope = includingWorkspace(repos, workspace);
  const fetched = await mapConcurrent(scope, FLEET_CONCURRENCY, async repo => {
    try {
      const days = await countDays(repo, window);
      const total = sum(days.values());
      console.error(`${repo}: ${total.pullRequests} merged PRs, ${total.commits} original commits from ${dates[0]} through ${today}`);
      return { repo, days };
    } catch (error) {
      throw new Error(`${repo}: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  const counts = new Map<string, RepositoryCounts>();
  for (const { repo, days } of fetched) addCounts(counts, repo, days);
  const history = recordCounts(existing, timeZone, window.asOf, dates, counts);
  writeFileAtomic(file, serializeHistory(history));
  const counted = sum(dates.flatMap(date => Object.values(history.days[date]!)));
  console.log(
    JSON.stringify(
      { profile, timeZone, asOf: window.asOf, repositories: scope.length, counted: { first: dates[0], last: today, days: dates.length, ...counted } },
      null,
      2,
    ),
  );
  return 0;
}

/** Update the profile's contributions history for `args`, returning the exit status. */
export function run(args: string[]): Promise<number> {
  return runReportCli(() => main(args));
}
