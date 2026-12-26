import { type CheckoutStatus, notReady } from "./checkouts";
import { findRepo } from "./manifest";
import { AGENT_TOOL } from "./packageJson";
import {
  appendUpdate,
  createLedger,
  type EntryUpdate,
  EVENT_KINDS,
  type EventKind,
  loadEntries,
  loadEntry,
  loadSweep,
  type RepoEntry,
  report,
  STATUSES,
  type StoredUpdate,
  type Sweep,
  type SweepEvent,
  type SweepReport,
  sweepDirectory,
  VERDICTS,
} from "./sweepLedger";

const CAUSE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const PULL_REQUEST = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/pull\/[1-9][0-9]*$/;
const ISSUE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+#[1-9][0-9]*$/;

export const CANONICAL_REVIEWERS = ["agy", "claude", "codex", "opencode"] as const;
const REVIEWER_ALIASES = new Map<string, string>([
  ["claude-code", "claude"],
  ["antigravity", "agy"],
]);

const TEXT_FIELDS = ["reason", "validation", "deploy", "cleanup"] as const;
const OID_FIELDS = ["base", "head", "merge"] as const;

export function oneOf<T extends string>(values: readonly T[], value: string, field: string): T {
  if (!(values as readonly string[]).includes(value)) throw new Error(`--${field} must be one of ${values.join(", ")}.`);
  return value as T;
}

export function text(value: string, field: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`--${field} must not be empty.`);
  return trimmed;
}

/** Parse `cause` or `cause:detail`. */
export function parseEvent(kind: EventKind, value: string): Omit<SweepEvent, "at"> {
  const colon = value.indexOf(":");
  const cause = (colon === -1 ? value : value.slice(0, colon)).trim();
  if (!CAUSE.test(cause)) throw new Error(`--${kind} needs a kebab-case cause such as 'enospc' or 'enospc:detail', not '${value}'.`);
  const detail = colon === -1 ? "" : value.slice(colon + 1).trim();
  return detail ? { kind, cause, detail } : { kind, cause };
}

function commitId(value: string, field: string): string {
  if (!OID.test(value)) throw new Error(`--${field} must be a full commit ID.`);
  return value;
}

function pullRequest(value: string): string {
  if (!PULL_REQUEST.test(value)) throw new Error("--pr must be a GitHub pull request URL.");
  return value;
}

export function normalizeReviewer(value: string): string {
  const cleaned = text(value, "reviewer");
  const lower = cleaned.toLowerCase();
  if ((CANONICAL_REVIEWERS as readonly string[]).includes(lower)) return lower;
  return REVIEWER_ALIASES.get(lower) ?? cleaned;
}

/** The single-valued `sweep record` options, each validated by its field's rule. */
function parseValues(values: Record<string, string>): EntryUpdate {
  const update: EntryUpdate = {};
  if (values.status !== undefined) update.status = oneOf(STATUSES, values.status, "status");
  if (values.verdict !== undefined) update.verdict = oneOf(VERDICTS, values.verdict.toUpperCase(), "verdict");
  if (values.reviewer !== undefined) update.reviewer = normalizeReviewer(values.reviewer);
  for (const field of TEXT_FIELDS) if (values[field] !== undefined) update[field] = text(values[field], field);
  for (const field of OID_FIELDS) if (values[field] !== undefined) update[field] = commitId(values[field], field);
  if (values.pr !== undefined) update.pr = pullRequest(values.pr);
  return update;
}

/** Validate `sweep record` options into an update. */
export function parseUpdate(values: Record<string, string>, lists: Record<string, string[]>): EntryUpdate {
  const update = parseValues(values);
  if (lists.note) update.notes = lists.note.map(note => text(note, "note"));
  const events = EVENT_KINDS.flatMap(kind => (lists[kind] ?? []).map(value => parseEvent(kind, value)));
  if (events.length > 0) update.events = events;
  return update;
}

function isOnlyAgentTool(lock: NonNullable<CheckoutStatus["install"]>): boolean {
  return !lock.error && lock.staleCount === lock.stale.length && lock.stale.every(entry => entry.package === AGENT_TOOL);
}

function lockfileNote(lock: CheckoutStatus["install"], pinStale: boolean): string | undefined {
  if (!lock || lock.current) return undefined;
  if (pinStale && isOnlyAgentTool(lock)) return undefined;
  if (lock.error) return `${lock.error}; repair bun.lock before installing or running scripts`;
  const sample = lock.stale
    .slice(0, 3)
    .map(entry => entry.package)
    .join(", ");
  const more = lock.staleCount > 3 ? ` and ${lock.staleCount - 3} more` : "";
  return `node_modules lags bun.lock (${lock.staleCount} stale: ${sample}${more}); run the checkout's install before its scripts`;
}

export function installNotes(status: CheckoutStatus): string[] {
  const notes: string[] = [];
  const pinStale = Boolean(status.agentTool && !status.agentTool.current);
  if (pinStale && status.agentTool) {
    notes.push(
      `node_modules holds agent-tool ${status.agentTool.installed ?? "none"}, pinned ${status.agentTool.pinned}; run the checkout's install before its scripts`,
    );
  }
  const lockNote = lockfileNote(status.install, pinStale);
  if (lockNote) notes.push(lockNote);
  return notes;
}

export interface StartOptions {
  topic?: string;
  issue?: string;
}

/**
 * Create a ledger for a sweep branch. Ready checkouts start `pending` at their
 * current commit; the rest are `skipped` with the reason, as sweep step 1 requires.
 */
export function startSweep(
  root: string,
  branch: string,
  selected: string[],
  statusOf: (repo: string) => CheckoutStatus,
  options: StartOptions = {},
  now = new Date(),
): SweepReport {
  // Naming one repository twice, as owner/name and as a checkout name, must not count it twice.
  const seen = new Set<string>();
  const repos = selected.filter(repo => !seen.has(repo.toLowerCase()) && seen.add(repo.toLowerCase()));
  if (repos.length === 0) throw new Error("A sweep needs at least one repository.");
  if (options.issue !== undefined && !ISSUE.test(options.issue)) throw new Error("--issue must be owner/repo#number.");
  const topic = options.topic === undefined ? undefined : text(options.topic, "topic");
  const directory = sweepDirectory(root, branch);
  const at = now.toISOString();
  const sweep: Sweep = {
    schemaVersion: 1,
    branch,
    ...(topic !== undefined && { topic }),
    ...(options.issue !== undefined && { issue: options.issue }),
    startedAt: at,
    repos,
  };
  const initial = new Map(
    repos.map((repo): [string, StoredUpdate] => {
      const status = statusOf(repo);
      const reason = notReady(status);
      const notes = installNotes(status);
      return [
        repo,
        reason === undefined ? { at, status: "pending", ...(status.head && { base: status.head }), notes } : { at, status: "skipped", reason, notes },
      ];
    }),
  );
  createLedger(directory, sweep, initial);
  return report(sweep, loadEntries(directory, sweep));
}

function resolveRepo(sweep: Sweep, name: string): string {
  const repo = findRepo(sweep.repos, name);
  if (!repo) throw new Error(`'${name}' is not part of sweep '${sweep.branch}'.`);
  return repo;
}

/** Record an update to one repository's entry and return the entry it produces. */
export function recordEntry(root: string, branch: string, name: string, update: EntryUpdate, now = new Date()): RepoEntry {
  const { directory, sweep } = loadSweep(root, branch);
  const repo = resolveRepo(sweep, name);
  appendUpdate(directory, repo, { ...update, at: now.toISOString() });
  return loadEntry(directory, repo);
}

export function sweepReport(root: string, branch: string): SweepReport {
  const { directory, sweep } = loadSweep(root, branch);
  return report(sweep, loadEntries(directory, sweep));
}

function cell(value: string | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").replace(/\|/g, "\\|").trim();
}

function pullLink(url: string | undefined): string {
  const match = url && /github\.com\/([^/]+\/[^/]+)\/pull\/([0-9]+)$/.exec(url);
  return match ? `[${match[1]}#${match[2]}](${url})` : "";
}

/** A ledger table for a tracking issue or PR body. It holds only what the ledger holds, never logs. */
export function markdownReport(result: SweepReport): string {
  const { sweep } = result;
  const counts = STATUSES.filter(status => result.counts[status])
    .map(status => `${status} ${result.counts[status]}`)
    .join(", ");
  const lines = [
    `Sweep \`${sweep.branch}\`${sweep.topic ? `: ${cell(sweep.topic)}` : ""}`,
    "",
    `${counts}${result.remaining.length > 0 ? `; remaining: ${result.remaining.join(", ")}` : ""}`,
    "",
    "| Repository | Status | PR | Review | Detail | Friction |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const entry of result.repos) {
    const review = entry.verdict ? `${entry.verdict}${entry.reviewer ? ` (${entry.reviewer})` : ""}` : "";
    const detail = [entry.reason, entry.validation, entry.deploy, entry.cleanup, ...entry.notes].filter(Boolean).join("; ");
    const friction = entry.events.map(event => `${event.kind} ${event.cause}`).join(", ");
    lines.push(`| ${entry.repo} | ${entry.status} | ${pullLink(entry.pr)} | ${cell(review)} | ${cell(detail)} | ${cell(friction)} |`);
  }
  return `${lines.join("\n")}\n`;
}
