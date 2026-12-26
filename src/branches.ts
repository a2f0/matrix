import { parseObject, records } from "./packageJson";
import { list, plural } from "./text";

/**
 * A branch holding commits on no PR is left for its owner this long: a fresh
 * push is usually a session about to open its PR.
 */
const STALE_BRANCH_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * What agent-tool's `branch prune` preview says about one repository's
 * branches on GitHub: the `orphaned` ones its --apply deletes, how many of
 * those a merged PR left (`merged`; the rest a closed one), `stale` ones
 * with commits on no PR for at least STALE_BRANCH_DAYS, which their owner must
 * judge, and whether GitHub deletes a merged PR's branch itself. `unknown`
 * says why the preview could not be read.
 */
export type RemoteBranches =
  | {
      readonly repo: string;
      readonly status: "read";
      readonly orphaned: string[];
      readonly merged: number;
      readonly stale: Array<{ readonly name: string; readonly days: number }>;
      readonly autoDelete: boolean;
      /** Where its clone is, relative to the workspace, for commands health suggests. */
      readonly checkout?: string;
    }
  | { readonly repo: string; readonly status: "unknown"; readonly detail: string };

type PruneReport = Record<string, unknown> & { prune: unknown[]; keep: unknown[]; deleteBranchOnMerge: boolean };

/** Whether `branch prune` printed its report, which always has these fields; otherwise why not, with any error it gave. */
function pruneReport(report: Record<string, unknown>): PruneReport | string {
  if (Array.isArray(report.prune) && Array.isArray(report.keep) && typeof report.deleteBranchOnMerge === "boolean") return report as PruneReport;
  return `branch prune printed no report${typeof report.error === "string" ? `: ${report.error}` : ""}`;
}

/**
 * `branch prune`'s preview (agent-tool 0.1.98), reduced to what health acts on; `repo` names it when
 * the report does not, and `checkout` is where its clone is.
 */
export function parsePruneReport(
  repo: string,
  raw: Record<string, unknown>,
  { now = new Date(), checkout }: { now?: Date; checkout?: string } = {},
): RemoteBranches {
  const named = typeof raw.repo === "string" ? raw.repo : repo;
  const report = pruneReport(raw);
  if (typeof report === "string") return { repo: named, status: "unknown", detail: report };
  const orphaned = records(report.prune).flatMap(branch => (typeof branch.name === "string" ? [branch.name] : []));
  const stale = records(report.keep).flatMap(branch => {
    if (branch.reason !== "unmerged" || typeof branch.name !== "string" || typeof branch.committedDate !== "string") return [];
    const days = Math.floor((now.getTime() - Date.parse(branch.committedDate)) / DAY_MS);
    return Number.isFinite(days) && days >= STALE_BRANCH_DAYS ? [{ name: branch.name, days }] : [];
  });
  const merged = records(report.prune).filter(branch => branch.reason === "merged").length;
  return { repo: named, status: "read", orphaned, merged, stale, autoDelete: report.deleteBranchOnMerge, ...(checkout && { checkout }) };
}

/**
 * Suggestions for branches that lead nowhere: delete what merged or closed PRs
 * left, let GitHub delete merged branches itself, settle stale work no PR
 * holds, and read what could not be read.
 */
export function branchSuggestions(branches: RemoteBranches[]): string[] {
  const read = branches.flatMap(branch => (branch.status === "read" ? [branch] : []));
  const suggestions: string[] = [];
  const orphaned = read.filter(branch => branch.orphaned.length > 0);
  const total = orphaned.reduce((sum, branch) => sum + branch.orphaned.length, 0);
  if (total > 0)
    suggestions.push(
      `Delete ${plural(total, "orphaned branch", "orphaned branches")} on GitHub in ${list(orphaned.map(branch => branch.repo))}: ${pruneCommand(orphaned)}; see docs/health.md#orphaned-branches.`,
    );
  // Only where merged PRs' branches have built up: the setting does nothing for a closed PR's branch,
  // and a repository that keeps it off and stays tidy is left alone.
  const manual = read.filter(branch => !branch.autoDelete && branch.merged > 0).map(branch => branch.repo);
  if (manual.length > 0)
    suggestions.push(
      `Let GitHub delete merged branches: ${manual.map(repo => `\`gh repo edit ${repo} --delete-branch-on-merge\``).join(", ")}; see docs/health.md#orphaned-branches.`,
    );
  for (const branch of read.filter(entry => entry.stale.length > 0))
    suggestions.push(
      `Settle ${plural(branch.stale.length, "branch", "branches")} in ${branch.repo} holding commits on no PR (${list(
        branch.stale.map(stale => `${stale.name}, tip ${stale.days} days old`),
        3,
      )}): abandon superseded work with \`node_modules/.bin/agent-tool --repo ${branch.checkout ?? "<checkout>"} branch abandon <branch> <head> --body-file <file>\`, then again with \`--apply\`; see docs/health.md#orphaned-branches.`,
    );
  for (const branch of branches) if (branch.status === "unknown") suggestions.push(`Check ${branch.repo}'s branches by hand: ${branch.detail}.`);
  return suggestions;
}

/**
 * The `branches --apply` run that prunes these repositories: named checkouts, or, when the workspace's
 * own repository is among them, the run without names, which prunes every repository.
 */
function pruneCommand(branches: ReadonlyArray<{ readonly checkout?: string }>): string {
  const names = branches.map(branch => (branch.checkout?.startsWith("checkouts/") ? branch.checkout.slice("checkouts/".length) : undefined));
  if (names.every(name => name !== undefined)) return `\`bun run branches ${names.join(" ")} --apply\``;
  return "`bun run branches --apply`, which prunes every repository, the workspace's included";
}

/** One line for the health report. */
export function branchesLine(branches: RemoteBranches[] | undefined): string {
  if (!branches) return "- Branches: not checked; run with --remote.";
  const read = branches.flatMap(branch => (branch.status === "read" ? [branch] : []));
  const orphaned = read.reduce((sum, branch) => sum + branch.orphaned.length, 0);
  const stale = read.reduce((sum, branch) => sum + branch.stale.length, 0);
  const unknown = branches.filter(branch => branch.status === "unknown").map(branch => branch.repo);
  const parts = [
    // With nothing read there is nothing to call clean.
    ...(read.length === 0 ? [] : [orphaned === 0 ? "no orphaned branches" : plural(orphaned, "orphaned branch", "orphaned branches")]),
    ...(stale > 0 ? [`${stale} stale without a PR`] : []),
    ...(unknown.length > 0 ? [`unread in ${list(unknown)}`] : []),
  ];
  return `- Branches: ${parts.length > 0 ? parts.join(", ") : "no repositories checked"}.`;
}

/**
 * One repository's `branch prune` report for `matrix branches`: what it deletes, the branches with
 * commits on no PR that only their owner can judge, each deletion's outcome after --apply, and the
 * branches whose deletion failed.
 */
export interface PruneSummary {
  readonly repo: string;
  readonly deleteBranchOnMerge: boolean;
  readonly prune: Record<string, unknown>[];
  readonly unmerged: Record<string, unknown>[];
  readonly results?: Record<string, unknown>[];
  readonly failed: string[];
}

/**
 * Summarize one repository's `branch prune` run. A report without its preview fields is an error, not
 * an empty repository, and so is an --apply run that reports no results. A branch the --apply run
 * listed but gave no outcome for counts as failed.
 */
export function summarizePrune(repo: string, raw: Record<string, unknown>, apply = false): PruneSummary {
  const report = pruneReport(raw);
  if (typeof report === "string") throw new Error(report);
  if (apply && (report.applied !== true || !Array.isArray(report.results)))
    throw new Error("branch prune --apply printed no results; check the repository, since some branches may be gone");
  const results = Array.isArray(report.results) ? records(report.results) : undefined;
  return {
    repo: typeof report.repo === "string" ? report.repo : repo,
    deleteBranchOnMerge: report.deleteBranchOnMerge,
    prune: records(report.prune),
    unmerged: records(report.keep).filter(branch => branch.reason === "unmerged"),
    ...(results && { results }),
    failed: [
      // `moved` and `absent` are deliberate outcomes; any outcome agent-tool does not define counts as failed.
      ...(results ?? []).flatMap(result =>
        typeof result.name === "string" && !["deleted", "moved", "absent"].includes(String(result.outcome)) ? [result.name] : [],
      ),
      ...(apply
        ? records(report.prune).flatMap(branch =>
            typeof branch.name === "string" && !(results ?? []).some(result => result.name === branch.name) ? [branch.name] : [],
          )
        : []),
    ],
  };
}

/** A finished subprocess run; one that never started has no output at all. */
type PruneRun = { status: number | null; signal?: NodeJS.Signals | null; stdout: string | null; stderr: string | null; error?: Error };

/** What a run said about its failure: the last line of stderr, or an error object it printed on stdout. */
function explanation(run: PruneRun): string | undefined {
  const printed = parseObject(run.stdout ?? undefined)?.error;
  return run.stderr?.trim().split("\n").at(-1) || (typeof printed === "string" ? printed : undefined);
}

/** Why a run gave no report. */
function pruneRunFailure(run: PruneRun, apply: boolean, exitedNormally: boolean): string {
  const last = explanation(run);
  if (exitedNormally && !apply) return `agent-tool branch prune printed no report${last ? `: ${last}` : ""}`;
  const cause = run.error?.message ?? (run.signal ? `signal ${run.signal}` : last || `exit ${run.status}`);
  if (apply) return `agent-tool branch prune --apply stopped (${cause}); some deletions may have landed, so rerun the preview`;
  return run.error ? `agent-tool branch prune could not run: ${cause}` : `agent-tool branch prune failed: ${cause}`;
}

/**
 * `branch prune`'s report from one run: it exits 0, or 1 after a failed deletion with the same report.
 * Any other exit, a run that never started, or output that is not a JSON object is an error.
 */
export function readPruneRun(run: PruneRun, apply = false): Record<string, unknown> {
  // A preview exits 1 only on an error; with --apply, 1 means a deletion failed and the report says which.
  const exitedNormally = !run.error && (run.status === 0 || (apply && run.status === 1));
  const report = exitedNormally ? parseObject(run.stdout ?? undefined) : undefined;
  if (!report) throw new Error(pruneRunFailure(run, apply, exitedNormally));
  const failed = records(report.results).some(result => result.outcome === "failed");
  if (run.status === 1 && !failed)
    throw new Error(
      `agent-tool branch prune --apply exited 1 without naming a failed deletion${typeof report.error === "string" ? ` (${report.error})` : ""}; rerun the preview`,
    );
  return report;
}
