import { runGh } from "../../../src/gh";

/** The fields of one merged pull request the delivery report aggregates; nothing identifying is kept. */
export interface MergedPr {
  readonly title: string;
  readonly createdAt: string;
  readonly mergedAt: string;
  readonly additions: number;
  readonly deletions: number;
}

export interface MergedPrFetch {
  readonly isPrivate: boolean;
  readonly prs: readonly MergedPr[];
}

export type GraphqlRunner = (query: string) => unknown;

/** GitHub times out (HTTP 502) computing additions and deletions for 100 pull requests at once. */
const PAGE_SIZE = 50;
const MAX_PAGES = 1000;
const ATTEMPTS = 3;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A gh failure worth retrying: a GitHub server error or a timeout, never an auth or not-found error. */
const TRANSIENT = /HTTP 5\d\d|timed? ?out|timeout/i;

/** Run gh, retrying a transient failure, since GitHub's GraphQL API answers a slow query with a 502. */
export function ghWithRetry(args: string[], gh: (args: string[]) => string = runGh, sleep: (ms: number) => void = Bun.sleepSync, attempt = 1): string {
  try {
    return gh(args);
  } catch (error) {
    if (attempt >= ATTEMPTS || !TRANSIENT.test(error instanceof Error ? error.message : String(error))) throw error;
    sleep(2_000 * attempt);
    return ghWithRetry(args, gh, sleep, attempt + 1);
  }
}

function defaultGraphql(query: string): unknown {
  const raw = JSON.parse(ghWithRetry(["api", "graphql", "-f", `query=${query}`])) as { data?: unknown; errors?: unknown[] };
  if (raw.errors?.length) throw new Error(`GitHub GraphQL error: ${JSON.stringify(raw.errors)}`);
  if (!raw.data) throw new Error("GitHub returned no GraphQL data.");
  return raw.data;
}

function pageQuery(repo: string, cursor: string | null): string {
  const [owner, name] = repo.split("/");
  const after = cursor ? `, after: ${JSON.stringify(cursor)}` : "";
  return `query { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
  isPrivate
  pullRequests(states: MERGED, first: ${PAGE_SIZE}, orderBy: { field: CREATED_AT, direction: DESC }${after}) {
    pageInfo { hasNextPage endCursor }
    nodes { title createdAt mergedAt additions deletions }
  }
} }`;
}

function parsePr(node: unknown): MergedPr {
  const ok =
    isRecord(node) &&
    typeof node.title === "string" &&
    typeof node.createdAt === "string" &&
    typeof node.mergedAt === "string" &&
    Number.isSafeInteger(node.additions) &&
    Number.isSafeInteger(node.deletions);
  if (!ok) throw new Error(`GitHub returned an unexpected merged pull request: ${JSON.stringify(node)}`);
  return { title: node.title, createdAt: node.createdAt, mergedAt: node.mergedAt, additions: node.additions, deletions: node.deletions } as MergedPr;
}

interface Page {
  readonly isPrivate: boolean;
  readonly prs: MergedPr[];
  readonly next: string | null;
}

function parsePage(repo: string, data: unknown): Page {
  const repository = isRecord(data) ? data.repository : null;
  if (!isRecord(repository)) throw new Error(`GitHub found no repository ${repo}.`);
  const connection = repository.pullRequests;
  if (!isRecord(connection) || !Array.isArray(connection.nodes) || !isRecord(connection.pageInfo))
    throw new Error(`GitHub returned no pull requests for ${repo}.`);
  const info = connection.pageInfo;
  const next = info.hasNextPage === true && typeof info.endCursor === "string" ? info.endCursor : null;
  return { isPrivate: repository.isPrivate !== false, prs: connection.nodes.map(parsePr), next };
}

/**
 * Every merged pull request of `repo` created on or after `since` (all of
 * them without it), newest first. A repository GitHub does not report as
 * public is returned as private, so callers can fail closed.
 */
export function fetchMergedPrs(repo: string, since: string | null, runGraphql: GraphqlRunner = defaultGraphql): MergedPrFetch {
  const prs: MergedPr[] = [];
  let cursor: string | null = null;
  for (let pageCount = 0; pageCount < MAX_PAGES; pageCount += 1) {
    const page = parsePage(repo, runGraphql(pageQuery(repo, cursor)));
    if (page.isPrivate) return { isPrivate: true, prs: [] };
    const fresh = since ? page.prs.filter(pr => pr.createdAt.slice(0, 10) >= since) : page.prs;
    prs.push(...fresh);
    if (!page.next || fresh.length < page.prs.length) return { isPrivate: false, prs };
    cursor = page.next;
  }
  throw new Error(`${repo} has more than ${MAX_PAGES * PAGE_SIZE} merged pull requests; pass --since.`);
}
