import { runGh } from "../../../src/gh";
import type { PairedReviewRun, RawCarriedEvent } from "./ledger";
import type { PrState } from "./schema";

export interface GitHubPrRecord {
  readonly repo: string;
  readonly number: number;
  readonly url: string;
  readonly state: PrState;
  readonly createdAt: string;
  readonly mergedAt: string | null;
  readonly closedAt: string | null;
  readonly updatedAt: string;
  readonly headRefName: string;
  readonly headRefOid: string;
  readonly commitOids: readonly string[];
}

export interface PrMatchMap {
  readonly runsByPr: ReadonlyMap<string, PairedReviewRun[]>;
  readonly carriedByPr: ReadonlyMap<string, RawCarriedEvent[]>;
  readonly prsByKey: ReadonlyMap<string, GitHubPrRecord>;
}

interface GraphqlPrNode {
  readonly number: number;
  readonly url: string;
  readonly state: PrState;
  readonly createdAt: string;
  readonly mergedAt: string | null;
  readonly closedAt: string | null;
  readonly updatedAt: string;
  readonly headRefName: string;
  readonly headRefOid: string;
  readonly commits: { readonly nodes: Array<{ readonly commit: { readonly oid: string } }> };
}

interface GraphqlPrPage {
  readonly pageInfo: { readonly hasNextPage: boolean; readonly endCursor: string | null };
  readonly nodes: GraphqlPrNode[];
}

export type FetchRepoPrs = (repo: string, sinceIso: string) => GitHubPrRecord[];

const PRE_OPEN_WINDOW_MS = 14 * 24 * 3_600_000;
const POST_CLOSE_SLACK_MS = 3_600_000;

function prKey(repo: string, number: number): string {
  return `${repo}#${number}`;
}

function queryPage(repo: string, cursor: string | null): GraphqlPrPage {
  const [owner, name] = repo.split("/");
  const query = `query { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
    pullRequests(orderBy: {field: UPDATED_AT, direction: DESC}, first: 100, after: ${JSON.stringify(cursor)}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number url state createdAt mergedAt closedAt updatedAt headRefName headRefOid
        commits(first: 250) { nodes { commit { oid } } }
      }
    }
  } }`;
  const raw = JSON.parse(runGh(["api", "graphql", "-f", `query=${query}`])) as {
    data?: { repository?: { pullRequests?: GraphqlPrPage } | null };
    errors?: unknown[];
  };
  if (raw.errors?.length) throw new Error(`GitHub GraphQL error for ${repo}: ${JSON.stringify(raw.errors)}`);
  const page = raw.data?.repository?.pullRequests;
  if (!page) throw new Error(`GitHub repository '${repo}' pullRequests unavailable.`);
  return page;
}

function toPrRecord(repo: string, node: GraphqlPrNode): GitHubPrRecord {
  const commitOids = node.commits.nodes.map(entry => entry.commit.oid.toLowerCase());
  const head = node.headRefOid.toLowerCase();
  if (head && !commitOids.includes(head)) commitOids.push(head);
  return {
    repo,
    number: node.number,
    url: node.url,
    state: node.state,
    createdAt: node.createdAt,
    mergedAt: node.mergedAt,
    closedAt: node.closedAt,
    updatedAt: node.updatedAt,
    headRefName: node.headRefName,
    headRefOid: head,
    commitOids,
  };
}

/** Fetch pull requests updated on or after `sinceIso` for one public repository via `gh`. */
export function fetchRepoPrsViaGh(repo: string, sinceIso: string): GitHubPrRecord[] {
  const cutoffMs = Date.parse(sinceIso);
  const results: GitHubPrRecord[] = [];
  let cursor: string | null = null;
  do {
    const page = queryPage(repo, cursor);
    for (const node of page.nodes) {
      if (Date.parse(node.updatedAt) >= cutoffMs) results.push(toPrRecord(repo, node));
    }
    if (page.nodes.some(node => Date.parse(node.updatedAt) < cutoffMs)) break;
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);
  return results;
}

interface BranchWindow {
  readonly pr: GitHubPrRecord;
  readonly lowerMs: number;
  readonly upperMs: number;
}

function prEndMs(pr: GitHubPrRecord): number | null {
  const raw = pr.mergedAt ?? pr.closedAt;
  return raw ? Date.parse(raw) : null;
}

function buildBranchWindows(prs: readonly GitHubPrRecord[]): Map<string, BranchWindow[]> {
  const byBranch = new Map<string, GitHubPrRecord[]>();
  for (const pr of prs) {
    const key = `${pr.repo}\0${pr.headRefName}`;
    const list = byBranch.get(key) ?? [];
    list.push(pr);
    byBranch.set(key, list);
  }
  const windows = new Map<string, BranchWindow[]>();
  for (const [key, list] of byBranch) {
    const sorted = [...list].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.number - b.number);
    windows.set(
      key,
      sorted.map((pr, index) => {
        const createdMs = Date.parse(pr.createdAt);
        const prev = sorted[index - 1];
        const next = sorted[index + 1];
        const prevEnd = prev ? (prEndMs(prev) ?? Date.parse(prev.createdAt)) : Number.NEGATIVE_INFINITY;
        const lowerMs = Math.max(createdMs - PRE_OPEN_WINDOW_MS, prevEnd);
        const selfEnd = prEndMs(pr);
        const nextStart = next ? Date.parse(next.createdAt) : Number.POSITIVE_INFINITY;
        const upperMs = selfEnd !== null ? Math.min(selfEnd + POST_CLOSE_SLACK_MS, nextStart) : nextStart;
        return { pr, lowerMs, upperMs };
      }),
    );
  }
  return windows;
}

interface PrLookup {
  readonly byNumber: Map<string, GitHubPrRecord>;
  readonly byCommit: Map<string, GitHubPrRecord[]>;
  readonly byBranch: Map<string, BranchWindow[]>;
}

function buildLookup(prs: readonly GitHubPrRecord[]): PrLookup {
  const byNumber = new Map<string, GitHubPrRecord>();
  const byCommit = new Map<string, GitHubPrRecord[]>();
  for (const pr of prs) {
    byNumber.set(prKey(pr.repo, pr.number), pr);
    for (const oid of pr.commitOids) {
      const k = `${pr.repo}\0${oid}`;
      const list = byCommit.get(k) ?? [];
      list.push(pr);
      byCommit.set(k, list);
    }
  }
  return { byNumber, byCommit, byBranch: buildBranchWindows(prs) };
}

function pickClosestPr(candidates: readonly GitHubPrRecord[], atMs: number): GitHubPrRecord | null {
  if (candidates.length === 0) return null;
  return [...candidates].sort((a, b) => Math.abs(Date.parse(a.createdAt) - atMs) - Math.abs(Date.parse(b.createdAt) - atMs) || a.number - b.number)[0]!;
}

function resolvePrForEvent(
  lookup: PrLookup,
  event: { repo: string; branch: string | null; prNumber: number | null; commits: readonly string[]; atMs: number },
): GitHubPrRecord | null {
  if (event.prNumber !== null) {
    const direct = lookup.byNumber.get(prKey(event.repo, event.prNumber));
    if (direct) return direct;
  }
  for (const oid of event.commits) {
    const byOid = lookup.byCommit.get(`${event.repo}\0${oid}`);
    if (byOid?.length) return pickClosestPr(byOid, event.atMs);
  }
  if (!event.branch) return null;
  const branchWindows = lookup.byBranch.get(`${event.repo}\0${event.branch}`) ?? [];
  const matched = branchWindows.filter(win => event.atMs >= win.lowerMs && event.atMs <= win.upperMs).map(win => win.pr);
  return pickClosestPr(matched, event.atMs);
}

function pushMapItem<T>(map: Map<string, T[]>, key: string, item: T): void {
  const list = map.get(key) ?? [];
  list.push(item);
  map.set(key, list);
}

function attachMatchedEvent<T>(
  lookup: PrLookup,
  prsByKey: Map<string, GitHubPrRecord>,
  target: Map<string, T[]>,
  item: T,
  spec: { repo: string | null; branch: string | null; prNumber: number | null; commits: readonly string[]; atMs: number },
): void {
  if (!spec.repo) return;
  const pr = resolvePrForEvent(lookup, { ...spec, repo: spec.repo });
  if (!pr) return;
  const key = prKey(pr.repo, pr.number);
  prsByKey.set(key, pr);
  pushMapItem(target, key, item);
}

/**
 * Join ledger runs and carried records to fetched GitHub PRs by PR number,
 * commit membership, or `(repo, branch, time)` including pre-open review rounds.
 */
export function matchEventsToPrs(runs: readonly PairedReviewRun[], carried: readonly RawCarriedEvent[], prs: readonly GitHubPrRecord[]): PrMatchMap {
  const lookup = buildLookup(prs);
  const runsByPr = new Map<string, PairedReviewRun[]>();
  const carriedByPr = new Map<string, RawCarriedEvent[]>();
  const prsByKey = new Map<string, GitHubPrRecord>();

  for (const run of runs) {
    attachMatchedEvent(lookup, prsByKey, runsByPr, run, {
      repo: run.repo,
      branch: run.branch,
      prNumber: run.prNumber,
      commits: [run.headCommit],
      atMs: Date.parse(run.startedAt),
    });
  }
  for (const item of carried) {
    attachMatchedEvent(lookup, prsByKey, carriedByPr, item, {
      repo: item.repo,
      branch: item.branch,
      prNumber: null,
      commits: [item.head, item.reviewedHead],
      atMs: Date.parse(item.at),
    });
  }
  return { runsByPr, carriedByPr, prsByKey };
}
