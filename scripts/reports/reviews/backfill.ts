import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { includingWorkspace } from "../../../skills/merged-commits/scripts/github";
import { git } from "../../../src/git";
import { loadManifest, parseGitHubRepo } from "../../../src/manifest";
import { claudeConfigDirs } from "../../../src/personalSkills";
import { reviewLedgerDir } from "../../../src/reviewSync";
import { EFFORTS, KNOWN_FAILURE_REASONS, REVIEWERS, VERDICTS } from "./schema";

const ROOT = path.resolve(import.meta.dir, "../../..");
const FAILURE_REASONS = KNOWN_FAILURE_REASONS;
const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
// Match agent-tool review invocations at shell command position (mutually exclusive value branches avoid backtracking).
const REVIEW_CMD_RE =
  /(?:^|&&|\|\||[;&\n({])[ \t]*(?:env[ \t]+)?(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"\n]*"|'[^'\n]*'|[^"'\s;&|\n][^\s;&|\n]*)[ \t]+)*(?:timeout[ \t]+\d+[ \t]+)?(?:bunx[ \t]+(?:@a2f0\/)?|bun[ \t]+(?:run[ \t]+(?:--cwd[ \t]+(?:"[^"\n]+"|'[^'\n]+'|[^"'\s;&|\n][^\s;&|\n]*)[ \t]+)?)?|(?:[^\s;&|\n]*\/)?)?(?:(?:[^\s;&|\n]*\/)?agent-tool|(?:[^\s;&|\n]*\/)?src\/index\.ts)(?:[ \t]+--(?:repo|config)(?:=|[ \t]+)(?:"[^"\n]+"|'[^'\n]+'|[^"'\s;&|\n][^\s;&|\n]*))*[ \t]+(?:review(?![ \t]+carry\b)[ \t]+(auto|agy|claude|codex|opencode)\b|solicit(ClaudeCode|Codex|Opencode)Review\b)/g;
const BG_PATH_RE = /\/(?:private\/)?tmp\/[^\s"'`),;]+/g;
const BG_TASK_ID_RE = /\b(?:task(?:_id)?|id)\s*[:=]\s*([A-Za-z0-9_-]{6,})/i;
const SHELL_BG_RE = /(?:^|[^>&|])&(?![&>\d])/;
const MAX_DURATION_MS = 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 20;
const COMPLEX_DIR_SHELL_RE = /\b(?:pushd|popd)\b|\bcd\s+-(?:\s|$)|\b(?:ba|z)?sh\s+-[a-z]*c\b/;
const RECEIPT_MARKER = '{"event":"review-receipt"';
const LIVE_DEDUP_WINDOW_MS = 10 * 60 * 1000;

const USAGE = `Usage: bun run reviews:backfill [--source DIR]... [--ledger DIR] [--dry-run]
       scripts/reports/reviewsBackfill.ts [same options]

Scan local Claude transcript JSONL files (default: projects/ under
CLAUDE_CONFIG_DIR, ~/.claude, and any ~/.claude* directory holding
settings.json or .claude.json, recursively including subagents/) for
historical agent-tool review-receipt records and write immutable
source="backfill" v1 events into the local review ledger without overwriting
existing files or duplicating runs already recorded live.
`;

interface BackfillSummary {
  readonly dryRun: boolean;
  readonly ledgerDir: string;
  readonly sources: readonly string[];
  readonly filesScanned: number;
  readonly unreadableFiles: number;
  readonly receiptsFound: number;
  readonly written: number;
  readonly skippedExisting: number;
  readonly skippedLiveDuplicate: number;
  readonly skippedInvalid: number;
  readonly unlinkedReceipts: number;
  readonly byReviewer: Record<string, number>;
  readonly byRepo: Record<string, number>;
}

interface ParsedReceipt {
  readonly reviewer: string;
  readonly requestedModel: string | null;
  readonly actualModel: string | null;
  readonly effort: string;
  readonly baseCommit: string;
  readonly headCommit: string;
  readonly verdict: string | null;
  readonly reason: string | null;
  readonly durationMs: number | null;
  readonly attempts: number;
}

interface ToolUseRecord {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly filePath: string;
  readonly taskId: string;
  readonly runInBackground: boolean;
  readonly timestamp: string | null;
  readonly cwd: string | null;
  readonly gitBranch: string | null;
  readonly isReview: boolean;
}

type LinkedLaunch =
  | {
      readonly kind: "current" | "foreground";
      readonly origin: ToolUseRecord;
      readonly finishTimestamp: string | null;
    }
  | {
      readonly kind: "background";
      readonly origin: ToolUseRecord;
    };

interface ExtractedReview {
  readonly id: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly windowEndMs: number;
  readonly repo: string | null;
  readonly branch: string | null;
  readonly receipt: ParsedReceipt;
  readonly outcome: { readonly status: "reviewed"; readonly verdict: string } | { readonly status: "failed"; readonly reason: string };
  readonly durationMs: number;
}

interface LiveEventEntry {
  readonly reviewer: string;
  readonly headCommit: string;
  readonly startedAtMs: number;
}

interface TranscriptScanState {
  readonly toolUses: Map<string, ToolUseRecord>;
  readonly bgTasksByPath: Map<string, LinkedLaunch>;
  readonly bgTasksById: Map<string, LinkedLaunch>;
  readonly byId: Map<string, ExtractedReview>;
  readonly resolveRepo: (dir: string | null) => string | null;
  invalid: number;
  unlinked: number;
}

function defaultSources(home: string = homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
  const resolved = new Set<string>();
  for (const configDir of claudeConfigDirs(home, env)) {
    const dir = path.join(configDir, "projects");
    if (!existsSync(dir)) continue;
    try {
      const real = realpathSync(dir);
      if (statSync(real).isDirectory()) resolved.add(real);
    } catch {
      // Ignore unreadable default directories.
    }
  }
  return [...resolved];
}

function safeLstat(target: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(target);
  } catch {
    return null;
  }
}

function readDirSorted(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

function isRealDirectory(dir: string): boolean {
  const stat = safeLstat(dir);
  return stat != null && !stat.isSymbolicLink() && stat.isDirectory();
}

function walkJsonl(dir: string, out: string[]): void {
  if (!isRealDirectory(dir)) return;
  for (const name of readDirSorted(dir)) {
    const full = path.join(dir, name);
    const stat = safeLstat(full);
    if (!stat || stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) walkJsonl(full, out);
    else if (stat.isFile() && name.endsWith(".jsonl")) out.push(full);
  }
}

const SHELL_WORD_SRC = String.raw`(?:[^"'\s;&|\n)}]|"[^"\n]*"|'[^'\n]*')+`;

function unquoteShellWord(word: string): string {
  const home = homedir();
  let result = "";
  for (const part of word.matchAll(/"([^"\n]*)"|'([^'\n]*)'|([^"'\s;&|\n)}]+)/g)) {
    if (part[2] !== undefined) {
      result += part[2];
    } else {
      const piece = part[1] ?? part[3] ?? "";
      result += piece.replace(/^\$HOME(?=\/|$)/, home);
    }
  }
  if (result === "~") return home;
  if (result.startsWith("~/")) return path.join(home, result.slice(2));
  return result;
}

function hasShellExpansion(token: string): boolean {
  return token.includes("$") || token.includes("`");
}

function resolveShellPath(rawToken: string, base: string | null): string | null {
  const expanded = unquoteShellWord(rawToken);
  if (!expanded || hasShellExpansion(expanded)) return null;
  if (path.isAbsolute(expanded)) return path.resolve(expanded);
  if (base === null) return null;
  return path.resolve(base, expanded);
}

function hasClosedSubshellCd(prefix: string): boolean {
  return /\([^)]*\bcd\b[^)]*\)/.test(prefix);
}

function lastCdBefore(prefix: string, cwd: string | null): string | null {
  if (COMPLEX_DIR_SHELL_RE.test(prefix) || hasClosedSubshellCd(prefix)) return null;
  let current = cwd;
  const cdRe = new RegExp(`(?:^|&&|\\|\\||[;&\\n({])[ \\t]*cd[ \\t]+(${SHELL_WORD_SRC})`, "g");
  for (const match of prefix.matchAll(cdRe)) {
    current = resolveShellPath(match[1]!, current);
  }
  return current;
}

interface ReviewInvocationMatch {
  readonly index: number;
  readonly text: string;
  readonly reviewer: string;
  readonly accepts: ReadonlySet<string>;
}

function legacyReviewerName(legacy: string | undefined): string {
  if (legacy === "ClaudeCode") return "claude";
  if (legacy === "Codex") return "codex";
  return "opencode";
}

function parseReviewerList(raw: string | undefined): string[] | null {
  if (!raw) return null;
  const names = raw.toLowerCase().split(",").filter(Boolean);
  return names.length > 0 && names.every(name => REVIEWERS.has(name)) ? names : null;
}

function applyExclusions(tail: string, reviewer: string, allowed: Set<string>): void {
  for (const match of tail.matchAll(/(?:^|[ \t])--exclude(?:=["']?([a-z,]+)["']?|[ \t]+["']?([a-z,]+)["']?)(?=$|[ \t])/gi)) {
    const names = parseReviewerList(match[1] ?? match[2]);
    if (!names) continue;
    for (const excluded of names) {
      if (excluded !== reviewer) allowed.delete(excluded);
    }
  }
}

function isCommandSeparator(command: string, index: number): boolean {
  const ch = command[index]!;
  if (ch === ";" || ch === "|" || ch === "\n" || ch === ")") return true;
  if (ch !== "&") return false;
  const prev = command[index - 1] ?? "";
  const next = command[index + 1] ?? "";
  return prev !== ">" && next !== ">" && !/\d/.test(next);
}

interface TailState {
  quote: "'" | '"' | null;
  subDepth: number;
  out: string;
}

function consumeBackslash(command: string, index: number, state: TailState): number {
  const next = command[index + 1];
  if (next === "\n") {
    state.out += " ";
    return 1;
  }
  if (next === "\r" && command[index + 2] === "\n") {
    state.out += " ";
    return 2;
  }
  state.out += command.slice(index, index + 2);
  return 1;
}

function stepUnquotedTail(command: string, index: number, state: TailState): number | "stop" {
  const ch = command[index]!;
  if (ch === "'" || ch === '"') {
    state.quote = ch;
  } else if (ch === "$" && command[index + 1] === "(") {
    state.subDepth += 1;
    state.out += "$(";
    return 1;
  } else if (ch === ")" && state.subDepth > 0) {
    state.subDepth -= 1;
  } else if (state.subDepth === 0 && isCommandSeparator(command, index)) {
    return "stop";
  }
  state.out += ch;
  return 0;
}

function stepTailChar(command: string, index: number, state: TailState): number | "stop" {
  const ch = command[index]!;
  if (state.quote === "'") {
    if (ch === "'") state.quote = null;
    state.out += ch;
    return 0;
  }
  if (ch === "\\" && index + 1 < command.length) return consumeBackslash(command, index, state);
  if (state.quote === '"') {
    if (ch === '"') state.quote = null;
    state.out += ch;
    return 0;
  }
  return stepUnquotedTail(command, index, state);
}

function sliceCommandTail(command: string, start: number): string {
  const state: TailState = { quote: null, subDepth: 0, out: "" };
  for (let i = start; i < command.length; i++) {
    const step = stepTailChar(command, i, state);
    if (step === "stop") break;
    i += step;
  }
  return state.out;
}

function invocationAccepts(command: string, invocationEnd: number, reviewer: string): ReadonlySet<string> {
  const tail = sliceCommandTail(command, invocationEnd);
  let allowed: Set<string>;
  if (reviewer === "auto") {
    allowed = new Set(REVIEWERS);
  } else {
    const fallbackMatch = /(?:^|[ \t])--fallback(?:=["']?([a-z,]+)["']?|[ \t]+["']?([a-z,]+)["']?)?(?=$|[ \t])/i.exec(tail);
    if (!fallbackMatch) return new Set([reviewer]);
    const explicit = parseReviewerList(fallbackMatch[1] ?? fallbackMatch[2]);
    allowed = explicit ? new Set([reviewer, ...explicit]) : new Set(REVIEWERS);
  }
  applyExclusions(tail, reviewer, allowed);
  return allowed;
}

function findReviewInvocations(command: string): ReviewInvocationMatch[] {
  const matches: ReviewInvocationMatch[] = [];
  for (const match of command.matchAll(REVIEW_CMD_RE)) {
    const index = match.index ?? 0;
    const reviewer = match[1] ?? legacyReviewerName(match[2]);
    const accepts = invocationAccepts(command, index + match[0].length, reviewer);
    matches.push({ index, text: match[0], reviewer, accepts });
  }
  return matches;
}

function targetDirForInvocation(command: string, invocation: ReviewInvocationMatch, cwd: string | null): string | null {
  const base = lastCdBefore(command.slice(0, invocation.index), cwd);
  const cwdFlag = new RegExp(`--cwd[ \\t]+(${SHELL_WORD_SRC})`).exec(invocation.text);
  const withCwd = cwdFlag ? resolveShellPath(cwdFlag[1]!, base) : base;
  const repoFlag = new RegExp(`--repo(?:=|[ \\t]+)(${SHELL_WORD_SRC})`).exec(invocation.text);
  return repoFlag ? resolveShellPath(repoFlag[1]!, withCwd) : withCwd;
}

/** Extract the effective repository directory for a review command (optionally scoped to `reviewer`). */
export function extractTargetDir(command: string, cwd: string | null, reviewer?: string): string | null {
  const all = findReviewInvocations(command);
  const selected = reviewer ? all.filter(item => item.accepts.has(reviewer)) : all;
  if (selected.length === 0) return lastCdBefore(command, cwd);
  const resolved = new Set(selected.map(item => targetDirForInvocation(command, item, cwd)));
  return resolved.size === 1 ? [...resolved][0]! : null;
}

function buildKnownRepoIndex(root: string): Map<string, string> {
  const map = new Map<string, string>();
  try {
    const { repos } = loadManifest(root);
    const workspace = git(root, ["remote", "get-url", "origin"]);
    const wsSlug = workspace.status === 0 ? (parseGitHubRepo(workspace.stdout.trim()) ?? null) : null;
    for (const slug of wsSlug ? includingWorkspace(repos, wsSlug) : repos) {
      const name = slug.split("/")[1]?.toLowerCase();
      if (name) map.set(name, slug);
    }
  } catch {
    // Allow running outside a matrix workspace when tests pass custom paths.
  }
  return map;
}

const RESERVED_SIBLING_DIRS = new Set(["matrix-secrets", "matrix-artifacts"]);

function candidatePathSegments(dir: string): string[] {
  const parts = path.resolve(dir).split(path.sep).filter(Boolean);
  const checkoutsIndex = parts.lastIndexOf("checkouts");
  if (checkoutsIndex !== -1 && checkoutsIndex + 1 < parts.length) return [parts[checkoutsIndex + 1]!];
  // Check only the repository directory directly under `github/` so `<unmanaged>-wt/<slice>` never matches a slice name.
  const githubIndex = parts.lastIndexOf("github");
  if (githubIndex !== -1 && githubIndex + 1 < parts.length) return [parts[githubIndex + 1]!];
  return parts.length > 0 ? [parts.at(-1)!] : [];
}

function matchSegmentToKnown(lower: string, sortedKnown: readonly [string, string][]): string | null {
  if (RESERVED_SIBLING_DIRS.has(lower)) return null;
  for (const [name, slug] of sortedKnown) {
    if (lower === name) return slug;
    if (!lower.startsWith(name)) continue;
    const rest = lower.slice(name.length);
    if (rest.startsWith("-") || /^\d+(?:-|$)/.test(rest)) return slug;
  }
  return null;
}

/** Match a checkout/worktree directory against known repository names without matching ancestor user paths. */
export function matchRepoFromPath(dir: string, knownByName: ReadonlyMap<string, string>): string | null {
  const resolved = path.resolve(dir);
  if (resolved === path.resolve(homedir())) return null;
  const sortedKnown = [...knownByName.entries()].sort((a, b) => b[0].length - a[0].length);
  for (const part of candidatePathSegments(resolved)) {
    const match = matchSegmentToKnown(part.toLowerCase(), sortedKnown);
    if (match) return match;
  }
  return null;
}

function resolveRemoteSlugForDir(resolved: string): string | null {
  if (!existsSync(resolved)) return null;
  const remote = git(resolved, ["remote", "get-url", "origin"]);
  return remote.status === 0 ? (parseGitHubRepo(remote.stdout.trim()) ?? null) : null;
}

function createRepoResolver(knownByName: Map<string, string>): (dir: string | null) => string | null {
  const cache = new Map<string, string | null>();
  return (dir: string | null) => {
    if (!dir) return null;
    const resolved = path.resolve(dir);
    if (cache.has(resolved)) return cache.get(resolved)!;
    const slug = resolveRemoteSlugForDir(resolved) ?? matchRepoFromPath(resolved, knownByName);
    cache.set(resolved, slug);
    return slug;
  };
}

function extractToolResultText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (!Array.isArray(raw)) return "";
  return raw
    .map(item => (item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string" ? (item as { text: string }).text : ""))
    .join("\n");
}

function findReceiptSlices(text: string): { slice: string; index: number }[] {
  const slices: { slice: string; index: number }[] = [];
  let index = text.indexOf(RECEIPT_MARKER);
  while (index !== -1) {
    const end = text.indexOf("}", index);
    if (end === -1) break;
    slices.push({ slice: text.slice(index, end + 1), index });
    index = text.indexOf(RECEIPT_MARKER, end + 1);
  }
  return slices;
}

function asOptionalTrimmedString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function asOptionalNonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function parseOptionalVerdict(value: unknown): { ok: true; verdict: string | null } | { ok: false } {
  if (value === null || value === undefined) return { ok: true, verdict: null };
  if (typeof value === "string" && VERDICTS.has(value)) return { ok: true, verdict: value };
  return { ok: false };
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function asMember(value: unknown, set: ReadonlySet<string>): string | null {
  return typeof value === "string" && set.has(value) ? value : null;
}

function asOid(value: unknown): string | null {
  return typeof value === "string" && OID_RE.test(value) ? value.toLowerCase() : null;
}

function parseReceiptObject(slice: string): ParsedReceipt | null {
  const obj = parseJsonObject(slice);
  if (obj?.event !== "review-receipt") return null;
  const reviewer = asMember(obj.reviewer, REVIEWERS);
  const effort = asMember(obj.effort, EFFORTS);
  const baseCommit = asOid(obj.baseCommit);
  const headCommit = asOid(obj.headCommit);
  const parsedVerdict = parseOptionalVerdict(obj.verdict);
  if (!reviewer || !effort || !baseCommit || !headCommit || !parsedVerdict.ok) return null;
  const rawDuration = asOptionalNonNegativeInt(obj.durationMs);
  if (rawDuration !== null && rawDuration > MAX_DURATION_MS) return null;
  const rawAttempts = asOptionalNonNegativeInt(obj.attempts);
  if (rawAttempts !== null && (rawAttempts < 1 || rawAttempts > MAX_ATTEMPTS)) return null;
  return {
    reviewer,
    requestedModel: asOptionalTrimmedString(obj.model),
    actualModel: asOptionalTrimmedString(obj.actualModel),
    effort,
    baseCommit,
    headCommit,
    verdict: parsedVerdict.verdict,
    reason: asMember(obj.reason, FAILURE_REASONS),
    durationMs: rawDuration,
    attempts: rawAttempts ?? 1,
  };
}

const FAILURE_PATTERNS: readonly [string, RegExp][] = [
  ["head-moved", /HEAD moved (?:during review|from )/i],
  ["interrupted", /\b(?:SIGINT|SIGTERM|SIGHUP|interrupted by signal)\b/i],
  ["timeout", /\b(?:timed out|ETIMEDOUT)\b/i],
  [
    "quota",
    /\b(?:rate[_ ]?limit|too many requests|quota|credit balance|usage limit|insufficient_quota)\b|(?:http|status(?:\s+code)?|api\s+error)\s*:?\s*429\b/i,
  ],
  [
    "auth",
    /\b(?:unauthorized|authentication[_ ](?:failed|error|required)|not logged in|invalid api key)\b|(?:http|status(?:\s+code)?|api\s+error)\s*:?\s*401\b/i,
  ],
  ["context-limit", /\b(?:context[_ ](?:length|window)|prompt is too long|maximum context)\b/i],
  ["output-limit", /\b(?:max_tokens|output token limit)\b/i],
  ["reviewer-unavailable", /\b(?:executable unavailable|ENOENT|not installed)\b/i],
  ["degenerate-output", /\b(?:no usable review|wrote nothing to stdout|never emitted a 'VERDICT:' line)\b/i],
  ["service-error", /\b(?:overloaded|service unavailable)\b|(?:http|status(?:\s+code)?|api\s+error)\s*:?\s*50[234]\b/i],
];

function inferFailureReason(precedingText: string, receiptReason: string | null): string {
  if (receiptReason) return receiptReason;
  const tail = precedingText.slice(-2048);
  for (const [reason, pattern] of FAILURE_PATTERNS) {
    if (pattern.test(tail)) return reason;
  }
  return "reviewer-exit";
}

function stringProp(obj: Record<string, unknown>, key: string): string | null {
  return typeof obj[key] === "string" ? (obj[key] as string) : null;
}

const TRACKED_TOOLS = new Set(["Bash", "Read", "BashOutput", "TaskOutput"]);

function recordToolUse(block: Record<string, unknown>, obj: Record<string, unknown>, map: Map<string, ToolUseRecord>): void {
  const id = stringProp(block, "id");
  const name = stringProp(block, "name");
  if (!id || !name || !TRACKED_TOOLS.has(name)) return;
  const input = block.input && typeof block.input === "object" ? (block.input as Record<string, unknown>) : {};
  const command = stringProp(input, "command") ?? "";
  map.set(id, {
    id,
    name,
    command,
    filePath: stringProp(input, "file_path") ?? "",
    taskId: stringProp(input, "task_id") ?? stringProp(input, "bash_id") ?? "",
    runInBackground: input.run_in_background === true,
    timestamp: stringProp(obj, "timestamp"),
    cwd: stringProp(obj, "cwd"),
    gitBranch: stringProp(obj, "gitBranch"),
    isReview: name === "Bash" && findReviewInvocations(command).length > 0,
  });
}

function cleanBgPath(raw: string): string {
  const trimmed = raw.replace(/[.,:;!?]+$/, "");
  return trimmed.startsWith("/private/tmp/") ? trimmed.slice("/private".length) : trimmed;
}

const BG_LAUNCH_TEXT_RE = /\b(?:running in (?:the )?background|output is being written to|task_id|bash_id|background task)\b/i;

function isShellBackgrounded(command: string): boolean {
  return SHELL_BG_RE.test(command) && !/\bwait\b/.test(command);
}

function registerDeferredLaunch(toolUse: ToolUseRecord, text: string, resultTs: string | null, state: TranscriptScanState): void {
  const isBackground = toolUse.runInBackground || BG_LAUNCH_TEXT_RE.test(text) || isShellBackgrounded(toolUse.command);
  const linked: LinkedLaunch = isBackground ? { kind: "background", origin: toolUse } : { kind: "foreground", origin: toolUse, finishTimestamp: resultTs };
  for (const source of [toolUse.command, text]) {
    for (const match of source.matchAll(BG_PATH_RE)) {
      const cleaned = cleanBgPath(match[0]);
      if (cleaned) state.bgTasksByPath.set(cleaned, linked);
    }
  }
  const taskMatch = BG_TASK_ID_RE.exec(text);
  if (taskMatch?.[1]) state.bgTasksById.set(taskMatch[1], { kind: "background", origin: toolUse });
}

function commandMatchesReviewer(command: string, reviewer: string): boolean {
  return findReviewInvocations(command).some(item => item.accepts.has(reviewer));
}

function collectBackgroundOrigins(toolUse: ToolUseRecord, state: TranscriptScanState): LinkedLaunch[] {
  if (toolUse.name === "Read") {
    const linked = state.bgTasksByPath.get(cleanBgPath(toolUse.filePath));
    return linked ? [linked] : [];
  }
  if (toolUse.name === "BashOutput" || toolUse.name === "TaskOutput") {
    const linked = state.bgTasksById.get(toolUse.taskId);
    return linked ? [linked] : [];
  }
  const linked: LinkedLaunch[] = [];
  for (const match of toolUse.command.matchAll(BG_PATH_RE)) {
    const entry = state.bgTasksByPath.get(cleanBgPath(match[0]));
    if (entry) linked.push(entry);
  }
  return linked;
}

function collectCandidateOrigins(toolUse: ToolUseRecord, resultTs: string | null, state: TranscriptScanState): LinkedLaunch[] {
  const byId = new Map<string, LinkedLaunch>();
  if (toolUse.isReview) byId.set(toolUse.id, { kind: "current", origin: toolUse, finishTimestamp: resultTs });
  for (const entry of collectBackgroundOrigins(toolUse, state)) {
    if (!byId.has(entry.origin.id)) byId.set(entry.origin.id, entry);
  }
  return [...byId.values()];
}

function selectOriginForReceipt(candidates: readonly LinkedLaunch[], reviewer: string): LinkedLaunch | null {
  const matching = candidates.filter(candidate => commandMatchesReviewer(candidate.origin.command, reviewer));
  const current = matching.filter(candidate => candidate.kind === "current");
  if (current.length === 1) return current[0]!;
  if (matching.length === 1) return matching[0]!;
  return null;
}

function deterministicId(originId: string, receiptSlice: string): string {
  const hash = createHash("sha256").update(`${originId}\0${receiptSlice}`).digest("hex").slice(0, 24);
  return `bf-${hash}`;
}

function resolveExtractedTimes(
  startedAt: string | null,
  resultTimestamp: string | null,
  isBackground: boolean,
  receiptDurationMs: number | null,
  startOffsetMs = 0,
  deriveFinishFromDuration = false,
): { startedIso: string; finishedIso: string; windowEndMs: number; durationMs: number } | null {
  const startRaw = startedAt ?? resultTimestamp;
  if (!startRaw || !Number.isFinite(Date.parse(startRaw))) return null;
  const startMs = Date.parse(startRaw) + startOffsetMs;
  const resultMs = resultTimestamp && Number.isFinite(Date.parse(resultTimestamp)) ? Date.parse(resultTimestamp) : startMs;
  const durationMs = receiptDurationMs ?? (isBackground ? 0 : Math.max(0, resultMs - startMs));
  // For background reviews or multi-attempt sequential fallback chains, derive finishedAt from startedAt + durationMs.
  const finishMs = isBackground || deriveFinishFromDuration ? startMs + durationMs : resultMs;
  return {
    startedIso: new Date(startMs).toISOString(),
    finishedIso: new Date(finishMs).toISOString(),
    windowEndMs: Math.max(finishMs, resultMs),
    durationMs,
  };
}

function buildExtracted(
  linked: LinkedLaunch,
  receipt: ParsedReceipt,
  receiptSlice: string,
  precedingText: string,
  resultTimestamp: string | null,
  resolveRepo: (dir: string | null) => string | null,
  startOffsetMs = 0,
  deriveFinishFromDuration = false,
): ExtractedReview | null {
  const isBackground = linked.kind === "background";
  const effectiveFinish = linked.kind === "background" ? resultTimestamp : (linked.finishTimestamp ?? resultTimestamp);
  const times = resolveExtractedTimes(linked.origin.timestamp, effectiveFinish, isBackground, receipt.durationMs, startOffsetMs, deriveFinishFromDuration);
  if (!times) return null;
  const targetDir = extractTargetDir(linked.origin.command, linked.origin.cwd, receipt.reviewer);
  const sameDir = targetDir !== null && linked.origin.cwd !== null && path.resolve(targetDir) === path.resolve(linked.origin.cwd);
  const outcome = receipt.verdict
    ? ({ status: "reviewed", verdict: receipt.verdict } as const)
    : ({ status: "failed", reason: inferFailureReason(precedingText, receipt.reason) } as const);
  const readMs = resultTimestamp && Number.isFinite(Date.parse(resultTimestamp)) ? Date.parse(resultTimestamp) : times.windowEndMs;
  return {
    id: deterministicId(linked.origin.id, receiptSlice),
    startedAt: times.startedIso,
    finishedAt: times.finishedIso,
    windowEndMs: Math.max(times.windowEndMs, readMs),
    repo: resolveRepo(targetDir),
    branch: sameDir ? linked.origin.gitBranch : null,
    receipt,
    outcome,
    durationMs: times.durationMs,
  };
}

function recordReceiptSlice(
  candidates: readonly LinkedLaunch[],
  slice: string,
  precedingText: string,
  multipleReceipts: boolean,
  offsetByOrigin: Map<string, number>,
  resultTs: string | null,
  state: TranscriptScanState,
): void {
  const receipt = parseReceiptObject(slice);
  if (!receipt) {
    state.invalid += 1;
    return;
  }
  const chosen = selectOriginForReceipt(candidates, receipt.reviewer);
  if (!chosen) {
    state.unlinked += 1;
    return;
  }
  const single = findReviewInvocations(chosen.origin.command).length === 1;
  const startOffsetMs = single ? (offsetByOrigin.get(chosen.origin.id) ?? 0) : 0;
  const deriveFinish = single && multipleReceipts && receipt.durationMs !== null;
  const extracted = buildExtracted(chosen, receipt, slice, precedingText, resultTs, state.resolveRepo, startOffsetMs, deriveFinish);
  if (!extracted) {
    state.invalid += 1;
    return;
  }
  if (single) offsetByOrigin.set(chosen.origin.id, startOffsetMs + extracted.durationMs);
  if (!state.byId.has(extracted.id)) state.byId.set(extracted.id, extracted);
}

function processReceipts(candidates: readonly LinkedLaunch[], text: string, resultTs: string | null, state: TranscriptScanState): void {
  const slices = findReceiptSlices(text);
  const offsetByOrigin = new Map<string, number>();
  let prevEnd = 0;
  for (const { slice, index } of slices) {
    const precedingText = text.slice(prevEnd, index);
    prevEnd = index + slice.length;
    recordReceiptSlice(candidates, slice, precedingText, slices.length > 1, offsetByOrigin, resultTs, state);
  }
}

function processToolResult(block: Record<string, unknown>, resultTs: string | null, state: TranscriptScanState): void {
  const toolUseId = stringProp(block, "tool_use_id");
  const toolUse = toolUseId ? state.toolUses.get(toolUseId) : undefined;
  if (!toolUse) return;
  const text = extractToolResultText(block.content);
  const hasReceipt = text.includes(RECEIPT_MARKER);
  if (toolUse.isReview && !hasReceipt) {
    registerDeferredLaunch(toolUse, text, resultTs, state);
    return;
  }
  if (!hasReceipt) return;
  const candidates = collectCandidateOrigins(toolUse, resultTs, state);
  // Refresh log-path registrations on review retries even when this invocation printed a receipt.
  if (toolUse.isReview) registerDeferredLaunch(toolUse, text, resultTs, state);
  if (candidates.length === 0) {
    state.unlinked += findReceiptSlices(text).length;
    return;
  }
  processReceipts(candidates, text, resultTs, state);
}

function processContentBlock(rawBlock: unknown, obj: Record<string, unknown>, resultTs: string | null, state: TranscriptScanState): void {
  if (!rawBlock || typeof rawBlock !== "object") return;
  const block = rawBlock as Record<string, unknown>;
  if (block.type === "tool_use") recordToolUse(block, obj, state.toolUses);
  else if (block.type === "tool_result") processToolResult(block, resultTs, state);
}

function processTranscriptLine(line: string, state: TranscriptScanState): void {
  const obj = parseJsonObject(line);
  const content = (obj?.message as { content?: unknown } | undefined)?.content;
  if (!obj || !Array.isArray(content)) return;
  const resultTs = stringProp(obj, "timestamp");
  for (const rawBlock of content) processContentBlock(rawBlock, obj, resultTs, state);
}

/** Extract unique review runs from one Claude transcript JSONL file. */
export function parseTranscriptFile(
  file: string,
  resolveRepo: (dir: string | null) => string | null,
): { reviews: ExtractedReview[]; invalid: number; unlinked: number; unreadable: boolean } {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return { reviews: [], invalid: 0, unlinked: 0, unreadable: true };
  }
  const state: TranscriptScanState = {
    toolUses: new Map(),
    bgTasksByPath: new Map(),
    bgTasksById: new Map(),
    byId: new Map(),
    resolveRepo,
    invalid: 0,
    unlinked: 0,
  };
  for (const line of raw.split("\n")) {
    if (line.trim()) processTranscriptLine(line, state);
  }
  return { reviews: [...state.byId.values()], invalid: state.invalid, unlinked: state.unlinked, unreadable: false };
}

function parseLiveStartedEntry(filePath: string): LiveEventEntry | null {
  try {
    const obj = parseJsonObject(readFileSync(filePath, "utf8"));
    if (obj?.event !== "started" || obj.source !== "live") return null;
    const reviewer = asMember(obj.reviewer, REVIEWERS);
    const headCommit = asOid(obj.headCommit);
    const at = stringProp(obj, "at");
    if (!reviewer || !headCommit || !at || !Number.isFinite(Date.parse(at))) return null;
    return { reviewer, headCommit, startedAtMs: Date.parse(at) };
  } catch {
    return null;
  }
}

function collectDayLiveRuns(dayDir: string, entries: LiveEventEntry[]): void {
  if (!isRealDirectory(dayDir)) return;
  for (const file of readDirSorted(dayDir)) {
    if (!file.endsWith(".started.json")) continue;
    const entry = parseLiveStartedEntry(path.join(dayDir, file));
    if (entry) entries.push(entry);
  }
}

function loadExistingLiveRuns(ledgerDir: string): LiveEventEntry[] {
  const v1 = path.join(ledgerDir, "v1");
  if (!isRealDirectory(v1)) return [];
  const entries: LiveEventEntry[] = [];
  for (const day of readDirSorted(v1)) collectDayLiveRuns(path.join(v1, day), entries);
  return entries;
}

function matchesLiveRun(item: ExtractedReview, liveRuns: readonly LiveEventEntry[]): boolean {
  const startMs = Date.parse(item.startedAt) - LIVE_DEDUP_WINDOW_MS;
  const endMs = item.windowEndMs + LIVE_DEDUP_WINDOW_MS;
  return liveRuns.some(
    live => live.reviewer === item.receipt.reviewer && live.headCommit === item.receipt.headCommit && live.startedAtMs >= startMs && live.startedAtMs <= endMs,
  );
}

function writeOnceJson(filePath: string, payload: unknown): "written" | "exists" {
  if (existsSync(filePath)) return "exists";
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    try {
      linkSync(temp, filePath);
      return "written";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return "exists";
      throw error;
    }
  } finally {
    try {
      rmSync(temp, { force: true });
    } catch {
      // Best effort cleanup.
    }
  }
}

function ledgerEventPath(ledgerDir: string, at: string, id: string, event: "started" | "finished"): string {
  return path.join(ledgerDir, "v1", at.slice(0, 10), `${id}.${event}.json`);
}

function buildAttempts(item: ExtractedReview): { durationMs: number; outcome: ExtractedReview["outcome"] }[] {
  const priorCount = Math.max(0, item.receipt.attempts - 1);
  const attempts: { durationMs: number; outcome: ExtractedReview["outcome"] }[] = [];
  for (let i = 0; i < priorCount; i++) {
    attempts.push({ durationMs: 0, outcome: { status: "failed", reason: "reviewer-exit" } });
  }
  attempts.push({ durationMs: item.durationMs, outcome: item.outcome });
  return attempts;
}

function writeExtractedPair(ledgerDir: string, item: ExtractedReview, dryRun: boolean): "written" | "exists" {
  const startedPath = ledgerEventPath(ledgerDir, item.startedAt, item.id, "started");
  const finishedPath = ledgerEventPath(ledgerDir, item.finishedAt, item.id, "finished");
  if (dryRun) return existsSync(startedPath) && existsSync(finishedPath) ? "exists" : "written";

  const startedEvent = {
    schemaVersion: 1,
    event: "started",
    id: item.id,
    at: item.startedAt,
    source: "backfill",
    repo: item.repo,
    branch: item.branch,
    prNumber: null,
    reviewer: item.receipt.reviewer,
    requestedModel: item.receipt.requestedModel,
    effort: item.receipt.effort,
    effortSource: null,
    baseCommit: item.receipt.baseCommit,
    headCommit: item.receipt.headCommit,
    diffBytes: null,
    changedFiles: null,
    timeoutMs: null,
    maxAttempts: null,
    requestedBy: null,
    agentToolVersion: null,
    machineId: null,
  };
  const finishedEvent = {
    schemaVersion: 1,
    event: "finished",
    id: item.id,
    at: item.finishedAt,
    source: "backfill",
    durationMs: item.durationMs,
    attempts: buildAttempts(item),
    actualModel: item.receipt.actualModel,
    outcome: item.outcome,
  };
  const s = writeOnceJson(startedPath, startedEvent);
  const f = writeOnceJson(finishedPath, finishedEvent);
  return s === "written" || f === "written" ? "written" : "exists";
}

function increment(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

function collectTranscriptReviews(
  files: readonly string[],
  resolveRepo: (dir: string | null) => string | null,
): { unique: Map<string, ExtractedReview>; skippedInvalid: number; unlinkedReceipts: number; unreadableFiles: number } {
  const unique = new Map<string, ExtractedReview>();
  let skippedInvalid = 0;
  let unlinkedReceipts = 0;
  let unreadableFiles = 0;
  for (const file of files) {
    const { reviews, invalid, unlinked, unreadable } = parseTranscriptFile(file, resolveRepo);
    if (unreadable) {
      unreadableFiles += 1;
      continue;
    }
    skippedInvalid += invalid;
    unlinkedReceipts += unlinked;
    for (const review of reviews) {
      if (!unique.has(review.id)) unique.set(review.id, review);
    }
  }
  return { unique, skippedInvalid, unlinkedReceipts, unreadableFiles };
}

function collectJsonlFiles(sources: readonly string[]): string[] {
  const files: string[] = [];
  for (const source of sources) walkJsonl(source, files);
  return files;
}

function resolveExplicitSource(source: string): string {
  const resolved = path.resolve(source);
  if (!existsSync(resolved)) throw new Error(`Source directory does not exist: ${source}`);
  const real = realpathSync(resolved);
  if (!statSync(real).isDirectory()) throw new Error(`Source path is not a directory: ${source}`);
  return real;
}

function persistReviews(
  items: Iterable<ExtractedReview>,
  ledgerDir: string,
  dryRun: boolean,
  liveRuns: readonly LiveEventEntry[],
): { written: number; skippedExisting: number; skippedLiveDuplicate: number; byReviewer: Record<string, number>; byRepo: Record<string, number> } {
  let written = 0;
  let skippedExisting = 0;
  let skippedLiveDuplicate = 0;
  const byReviewer: Record<string, number> = {};
  const byRepo: Record<string, number> = {};
  for (const item of items) {
    if (matchesLiveRun(item, liveRuns)) {
      skippedLiveDuplicate += 1;
      continue;
    }
    if (writeExtractedPair(ledgerDir, item, dryRun) === "written") {
      written += 1;
      increment(byReviewer, item.receipt.reviewer);
      increment(byRepo, item.repo ?? "(unknown)");
    } else {
      skippedExisting += 1;
    }
  }
  return { written, skippedExisting, skippedLiveDuplicate, byReviewer, byRepo };
}

/** Backfill historical Claude transcript review receipts into the v1 review ledger. */
export function backfillReviews(options: {
  readonly sources?: readonly string[];
  readonly ledgerDir?: string;
  readonly dryRun?: boolean;
  readonly rootDir?: string;
}): BackfillSummary {
  const ledgerDir = options.ledgerDir ? path.resolve(options.ledgerDir) : reviewLedgerDir();
  const sources = options.sources?.length ? options.sources.map(dir => realpathSync(path.resolve(dir))) : defaultSources();
  const dryRun = options.dryRun ?? false;
  const files = collectJsonlFiles(sources);
  const { unique, skippedInvalid, unlinkedReceipts, unreadableFiles } = collectTranscriptReviews(
    files,
    createRepoResolver(buildKnownRepoIndex(options.rootDir ?? ROOT)),
  );
  const persisted = persistReviews(unique.values(), ledgerDir, dryRun, loadExistingLiveRuns(ledgerDir));

  return {
    dryRun,
    ledgerDir,
    sources,
    filesScanned: files.length,
    unreadableFiles,
    receiptsFound: unique.size,
    skippedInvalid,
    unlinkedReceipts,
    ...persisted,
  };
}

/** CLI entrypoint for `bun run reviews:backfill`. */
export function run(args: string[]): number {
  try {
    const { values } = parseArgs({
      args,
      options: {
        source: { type: "string", multiple: true },
        ledger: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    if (values.help) {
      console.log(USAGE);
      return 0;
    }
    const explicitSources = (values.source ?? []).map(resolveExplicitSource);
    const summary = backfillReviews({
      ...(explicitSources.length > 0 ? { sources: explicitSources } : {}),
      ...(values.ledger ? { ledgerDir: values.ledger } : {}),
      dryRun: values["dry-run"],
    });
    console.log(JSON.stringify(summary, null, 2));
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
