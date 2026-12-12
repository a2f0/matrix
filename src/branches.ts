import { object } from "./packageJson";
import { list, plural } from "./text";

/**
 * A branch holding commits on no PR is left for its owner this long: a fresh
 * push is usually a session about to open its PR.
 */
const STALE_BRANCH_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * What agent-tool's `branch prune` preview says about one repository's
 * branches on GitHub: the `orphaned` ones its --apply deletes, `stale` ones
 * with commits on no PR for at least STALE_BRANCH_DAYS, which their owner must
 * judge, and whether GitHub deletes a merged PR's branch itself. `unknown`
 * says why the preview could not be read.
 */
export type RemoteBranches =
  | {
      readonly repo: string;
      readonly status: "read";
      readonly orphaned: string[];
      readonly stale: Array<{ readonly name: string; readonly days: number }>;
      readonly autoDelete: boolean;
    }
  | { readonly repo: string; readonly status: "unknown"; readonly detail: string };

function entries(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(object).filter(entry => entry !== undefined) : [];
}

type PruneReport = Record<string, unknown> & { prune: unknown[]; keep: unknown[]; deleteBranchOnMerge: boolean };

/** Whether `branch prune` printed its report, which always has these fields; otherwise why not, with any error it gave. */
function pruneReport(report: Record<string, unknown>): PruneReport | string {
  if (Array.isArray(report.prune) && Array.isArray(report.keep) && typeof report.deleteBranchOnMerge === "boolean") return report as PruneReport;
  return `branch prune printed no report${typeof report.error === "string" ? `: ${report.error}` : ""}`;
}

/** `branch prune`'s preview (agent-tool 0.1.98), reduced to what health acts on; `repo` names it when the report does not. */
export function parsePruneReport(repo: string, raw: Record<string, unknown>, now = new Date()): RemoteBranches {
  const named = typeof raw.repo === "string" ? raw.repo : repo;
  const report = pruneReport(raw);
  if (typeof report === "string") return { repo: named, status: "unknown", detail: report };
  const orphaned = entries(report.prune).flatMap(branch => (typeof branch.name === "string" ? [branch.name] : []));
  const stale = entries(report.keep).flatMap(branch => {
    if (branch.reason !== "unmerged" || typeof branch.name !== "string" || typeof branch.committedDate !== "string") return [];
    const days = Math.floor((now.getTime() - Date.parse(branch.committedDate)) / DAY_MS);
    return Number.isFinite(days) && days >= STALE_BRANCH_DAYS ? [{ name: branch.name, days }] : [];
  });
  return { repo: named, status: "read", orphaned, stale, autoDelete: report.deleteBranchOnMerge };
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
      `Delete ${plural(total, "orphaned branch", "orphaned branches")} on GitHub in ${list(orphaned.map(branch => branch.repo))}: \`bun run branches --apply\`; see docs/health.md#orphaned-branches.`,
    );
  const manual = read.filter(branch => !branch.autoDelete).map(branch => branch.repo);
  if (manual.length > 0)
    suggestions.push(
      `Let GitHub delete merged branches in ${list(manual)}: \`gh repo edit <repo> --delete-branch-on-merge\`; see docs/health.md#orphaned-branches.`,
    );
  for (const branch of read.filter(entry => entry.stale.length > 0))
    suggestions.push(
      `Settle ${plural(branch.stale.length, "branch", "branches")} in ${branch.repo} holding commits on no PR (${list(
        branch.stale.map(stale => `${stale.name}, ${stale.days} days`),
        3,
      )}): abandon superseded work with \`node_modules/.bin/agent-tool --repo checkouts/<name> branch abandon\`; see docs/health.md#orphaned-branches.`,
    );
  for (const branch of branches) if (branch.status === "unknown") suggestions.push(`Check ${branch.repo}'s branches by hand: ${branch.detail}.`);
  return suggestions;
}

/** One line for the health report. */
export function branchesLine(branches: RemoteBranches[] | undefined): string {
  if (!branches) return "- Branches: not checked; run with --remote.";
  const read = branches.flatMap(branch => (branch.status === "read" ? [branch] : []));
  const orphaned = read.reduce((sum, branch) => sum + branch.orphaned.length, 0);
  const stale = read.reduce((sum, branch) => sum + branch.stale.length, 0);
  const unknown = branches.filter(branch => branch.status === "unknown").map(branch => branch.repo);
  const parts = [
    orphaned === 0 ? "no orphaned branches" : `${plural(orphaned, "orphaned branch", "orphaned branches")}`,
    ...(stale > 0 ? [`${stale} stale without a PR`] : []),
    ...(unknown.length > 0 ? [`unread in ${list(unknown)}`] : []),
  ];
  return `- Branches: ${parts.join(", ")}.`;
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

/** Summarize one repository's `branch prune` run; a report without its preview fields is an error, not an empty repository. */
export function summarizePrune(repo: string, raw: Record<string, unknown>): PruneSummary {
  const report = pruneReport(raw);
  if (typeof report === "string") throw new Error(report);
  const results = Array.isArray(report.results) ? entries(report.results) : undefined;
  return {
    repo: typeof report.repo === "string" ? report.repo : repo,
    deleteBranchOnMerge: report.deleteBranchOnMerge,
    prune: entries(report.prune),
    unmerged: entries(report.keep).filter(branch => branch.reason === "unmerged"),
    ...(results && { results }),
    failed: (results ?? []).flatMap(result => (result.outcome === "failed" && typeof result.name === "string" ? [result.name] : [])),
  };
}
