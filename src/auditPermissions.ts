import path from "node:path";
import { type Checkout, workflows } from "./auditCheckout";
import { object } from "./packageJson";
import { runsOnPushTo } from "./pushGates";

const RUN_SCRIPT_PATTERNS = [
  /\bbun(?:[ \t]+--bun)?[ \t]+run(?:[ \t]+--silent)?[ \t]+([A-Za-z0-9:._-]+)/g,
  /"run"\s*,\s*(?:"--silent"\s*,\s*)?"([A-Za-z0-9:._-]+)"/g,
] as const;
const LOCAL_SCRIPT_FILE =
  /(?:^|[\s"'`(=;])(?:\.\/|\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})\/)?((?:[A-Za-z0-9_.-]+\/)*scripts\/[A-Za-z0-9_./-]+\.(?:json|sh|bash|ts|mts|js|mjs))(?=[\s"'`);&|]|$)/g;
const SIBLING_SCRIPT_FILE =
  /(?:^|[\s"'`(=;])(?:\.\/|\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})\/)([A-Za-z0-9_./-]+\.(?:json|sh|bash|ts|mts|js|mjs))(?=[\s"'`);&|]|$)/g;
const ROOT_DIR_VAR = /(?:REPO|ROOT|TOPLEVEL|WORKSPACE|PROJECT)/i;

const stripHashComments = (text: string): string =>
  text
    .split("\n")
    .filter(line => !/^\s*#/.test(line))
    .join("\n");

function stripFileComments(file: string, content: string): string {
  if (/\.(?:sh|bash|ya?ml)$/i.test(file)) return stripHashComments(content);
  if (/\.[cm]?[jt]s$/i.test(file)) {
    return content
      .split("\n")
      .filter(line => !/^\s*\/\//.test(line))
      .join("\n");
  }
  return content;
}

const runsPermissionsCheck = (text: string): boolean => /\bpermissions\s+check\b/.test(text) || /["'`]permissions["'`]\s*,\s*["'`]check["'`]/.test(text);

function workflowRunsOnCiEvents(parsed: Record<string, unknown>, defaultBranch: string): boolean {
  const on = "on" in parsed ? parsed.on : parsed.true;
  if (on === "pull_request" || (Array.isArray(on) && on.includes("pull_request"))) return true;
  const events = object(on);
  if (events && "pull_request" in events) return true;
  return runsOnPushTo(parsed, defaultBranch);
}

function collectYamlSteps(steps: unknown, runs: string[], usesRefs: string[]): void {
  if (!Array.isArray(steps)) return;
  for (const item of steps) {
    const step = object(item);
    if (!step) continue;
    if (typeof step.run === "string") runs.push(stripHashComments(step.run));
    if (typeof step.uses === "string" && step.uses.startsWith("./")) usesRefs.push(step.uses);
  }
}

function collectWorkflowJobs(jobs: Record<string, unknown>, runs: string[], usesRefs: string[]): void {
  for (const job of Object.values(jobs)) {
    const rec = object(job);
    if (!rec) continue;
    if (typeof rec.uses === "string" && rec.uses.startsWith("./")) usesRefs.push(rec.uses);
    collectYamlSteps(rec.steps, runs, usesRefs);
  }
}

function extractYamlCommands(raw: string, defaultBranch: string | null): { runs: string[]; usesRefs: string[] } {
  const runs: string[] = [];
  const usesRefs: string[] = [];
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = object(Bun.YAML.parse(raw));
  } catch {
    return { runs, usesRefs };
  }
  if (!parsed || (defaultBranch !== null && !workflowRunsOnCiEvents(parsed, defaultBranch))) return { runs, usesRefs };
  const jobs = object(parsed.jobs);
  if (jobs) collectWorkflowJobs(jobs, runs, usesRefs);
  collectYamlSteps(object(parsed.runs)?.steps, runs, usesRefs);
  collectYamlSteps(parsed.steps, runs, usesRefs);
  return { runs, usesRefs };
}

function resolveLocalUses(checkout: Checkout, uses: string): string | undefined {
  const normalized = path.posix.normalize(uses.replace(/^\.\//, "").replace(/\/+$/, ""));
  if (!normalized || normalized === "." || normalized.startsWith("..") || normalized.startsWith("/")) return undefined;
  const candidates = /\.ya?ml$/i.test(normalized) ? [normalized] : [`${normalized}/action.yml`, `${normalized}/action.yaml`];
  return candidates.find(file => checkout.read(file) !== undefined);
}

interface ReachQueueItem {
  readonly text: string;
  readonly sourceDir: string | null;
}

function enqueueLocalUses(checkout: Checkout, usesList: readonly string[], seenUses: Set<string>, queue: ReachQueueItem[]): void {
  const pending = [...usesList];
  for (let uses = pending.shift(); uses !== undefined; uses = pending.shift()) {
    const file = resolveLocalUses(checkout, uses);
    if (!file || seenUses.has(file)) continue;
    seenUses.add(file);
    const content = checkout.read(file);
    if (content === undefined) continue;
    const extracted = extractYamlCommands(content, null);
    for (const text of extracted.runs) queue.push({ text, sourceDir: null });
    pending.push(...extracted.usesRefs);
  }
}

function extractScriptRefs(text: string): string[] {
  const names: string[] = [];
  for (const pattern of RUN_SCRIPT_PATTERNS) {
    for (const match of text.matchAll(pattern)) if (match[1]) names.push(match[1]);
  }
  return names;
}

function normalizeRelativeFile(raw: string): string | undefined {
  const normalized = path.posix.normalize(raw);
  return !normalized || normalized === "." || normalized.startsWith("..") || normalized.startsWith("/") ? undefined : normalized;
}

function collectLocalScriptFiles(text: string): string[] {
  const files: string[] = [];
  for (const match of text.matchAll(LOCAL_SCRIPT_FILE)) {
    const file = match[1] ? normalizeRelativeFile(match[1]) : undefined;
    if (file) files.push(file);
  }
  return files;
}

function collectSiblingFiles(text: string, sourceDir: string): string[] {
  const files: string[] = [];
  for (const match of text.matchAll(SIBLING_SCRIPT_FILE)) {
    const varName = match[1] ?? match[2];
    if (varName && ROOT_DIR_VAR.test(varName)) continue;
    const file = match[3] ? normalizeRelativeFile(path.posix.join(sourceDir, match[3])) : undefined;
    if (file) files.push(file);
  }
  return files;
}

function extractFileRefs(text: string, sourceDir: string | null): string[] {
  const files = collectLocalScriptFiles(text);
  if (sourceDir !== null) files.push(...collectSiblingFiles(text, sourceDir));
  if (/\bpre-commit\b/.test(text)) files.push(".pre-commit-config.yaml");
  return files;
}

function enqueueScriptRefs(checkout: Checkout, text: string, seenScripts: Set<string>, queue: ReachQueueItem[]): void {
  for (const name of extractScriptRefs(text)) {
    if (seenScripts.has(name)) continue;
    seenScripts.add(name);
    const body = checkout.scripts[name];
    if (typeof body === "string") queue.push({ text: body, sourceDir: null });
  }
}

function enqueueFileRefs(checkout: Checkout, item: ReachQueueItem, seenFiles: Set<string>, queue: ReachQueueItem[]): void {
  for (const file of extractFileRefs(item.text, item.sourceDir)) {
    if (seenFiles.has(file)) continue;
    seenFiles.add(file);
    const content = checkout.read(file);
    if (content !== undefined) queue.push({ text: stripFileComments(file, content), sourceDir: path.posix.dirname(file) });
  }
}

/** Whether any default-branch push or PR workflow reaches `permissions check` directly or via reusable workflows, composite actions, package scripts, run-groups, pre-commit, or local scripts. */
export function workflowReachesPermissionsCheck(checkout: Checkout): boolean {
  const queue: ReachQueueItem[] = [];
  const seenUses = new Set<string>();
  for (const raw of workflows(checkout)) {
    const extracted = extractYamlCommands(raw, checkout.defaultBranch);
    for (const text of extracted.runs) queue.push({ text, sourceDir: null });
    enqueueLocalUses(checkout, extracted.usesRefs, seenUses, queue);
  }
  const seenScripts = new Set<string>();
  const seenFiles = new Set<string>();
  for (let current = queue.shift(); current !== undefined; current = queue.shift()) {
    if (runsPermissionsCheck(current.text)) return true;
    enqueueScriptRefs(checkout, current.text, seenScripts, queue);
    enqueueFileRefs(checkout, current, seenFiles, queue);
  }
  return false;
}
