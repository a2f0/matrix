import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { type CheckoutStatus, notReady } from "./checkouts";
import type { DepsReport, InternalDepEdge } from "./deps";
import { checkoutPath } from "./manifest";
import { object, parseObject } from "./packageJson";
import { loadEntry, loadSweep, PHASE, type SweepStatus, sweepDirectory } from "./sweepLedger";
import { installNotes } from "./sweeps";

const COMMITLINT_FILES = [
  ".commitlintrc.json",
  ".commitlintrc.js",
  ".commitlintrc.cjs",
  ".commitlintrc.mjs",
  "commitlint.config.js",
  "commitlint.config.cjs",
  "commitlint.config.mjs",
  "commitlint.config.ts",
] as const;

export interface BriefBaseHealth {
  readonly status: "green" | "pending" | "no-ci" | "red" | "unknown";
  readonly detail?: string;
}

interface PinnedTool {
  readonly tool: string;
  readonly version: string;
  readonly binDir: string | null;
}

interface BriefPolicy {
  readonly branchMaxLength: number | null;
  readonly branchTypes: string[] | null;
  readonly subjectCheck: boolean | null;
  readonly signatures: string | null;
  readonly rejectCoauthors: boolean | null;
  readonly checksTimeoutSeconds: number | null;
  readonly requireStrictBaseFreshness: boolean | null;
  readonly requiredChecks: string[];
  readonly commitlintSubjectMaxLength: number | null;
  readonly commitlintBodyMaxLineLength: number | null;
}

interface CheckoutBrief {
  readonly repo: string;
  readonly path: string;
  readonly present: boolean;
  readonly ready: boolean;
  readonly notReadyReason?: string;
  readonly defaultBranch?: string;
  readonly head?: string;
  readonly reinstallRequired: boolean;
  readonly installNotes: string[];
  readonly tools: PinnedTool[];
  readonly pathPrefix: string | null;
  readonly missingTools: string[];
  readonly rustToolchain?: string;
  readonly policy: BriefPolicy;
  readonly upstreamDeps: Array<{ producer: string; package: string; kind: "npm" | "git"; pinned: string; current: string; stale: boolean }>;
  readonly downstreamConsumers: string[];
  readonly ledgerStatus?: SweepStatus;
  readonly ledgerNotes?: string[];
  readonly baseHealth?: BriefBaseHealth;
}

interface SweepBriefReport {
  readonly branch: string;
  readonly topic?: string;
  readonly issue?: string;
  readonly waves: string[][];
  readonly cycles: string[];
  readonly checkouts: CheckoutBrief[];
}

function readSafe(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function miseToolDirNames(tool: string): string[] {
  const kebab = tool
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
  const simple = tool.split(/[/:]/).at(-1)?.toLowerCase() ?? kebab;
  return [...new Set([kebab, tool.toLowerCase(), simple])];
}

function isExecutableFile(file: string): boolean {
  try {
    const stat = statSync(file);
    if (!stat.isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function dirHasExecutable(dir: string): boolean {
  try {
    return readdirSync(dir).some(name => !name.startsWith(".") && isExecutableFile(path.join(dir, name)));
  } catch {
    return false;
  }
}

function findChildBinDir(versionDir: string): string | null {
  try {
    for (const name of readdirSync(versionDir).sort()) {
      const child = path.join(versionDir, name);
      if (!statSync(child).isDirectory()) continue;
      if (existsSync(path.join(child, "bin"))) return path.join(child, "bin");
      if (dirHasExecutable(child)) return child;
    }
  } catch {
    return null;
  }
  return null;
}

function findBinDirInVersion(versionDir: string): string | null {
  if (!existsSync(versionDir)) return null;
  const bin = path.join(versionDir, "bin");
  if (existsSync(bin)) return bin;
  return dirHasExecutable(versionDir) ? versionDir : findChildBinDir(versionDir);
}

function resolveMiseBinDir(home: string, tool: string, version: string): string | null {
  const installsRoot = path.join(home, ".local", "share", "mise", "installs");
  for (const dirName of miseToolDirNames(tool)) {
    const found = findBinDirInVersion(path.join(installsRoot, dirName, version));
    if (found) return found;
  }
  return null;
}

function parseToolVersion(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  const table = object(value);
  return typeof table?.version === "string" ? table.version.trim() || undefined : undefined;
}

function readMiseTools(directory: string, home: string): PinnedTool[] {
  const raw = readSafe(path.join(directory, ".mise.toml")) ?? readSafe(path.join(directory, "mise.toml"));
  if (!raw) return [];
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = object(Bun.TOML.parse(raw));
  } catch {
    return [];
  }
  const tools = object(parsed?.tools);
  if (!tools) return [];
  const entries: PinnedTool[] = [];
  for (const [tool, value] of Object.entries(tools)) {
    const version = parseToolVersion(value);
    if (!version) continue;
    entries.push({ tool, version, binDir: resolveMiseBinDir(home, tool, version) });
  }
  return entries;
}

function readRustToolchain(directory: string, tools: readonly PinnedTool[]): string | undefined {
  const raw = readSafe(path.join(directory, "rust-toolchain.toml"));
  if (raw) {
    try {
      const channel = object(object(Bun.TOML.parse(raw))?.toolchain)?.channel;
      if (typeof channel === "string" && channel.trim()) return channel.trim();
    } catch {
      // Fall through to .mise.toml rust pin.
    }
  }
  return tools.find(entry => entry.tool === "rust")?.version;
}

function extractRuleLimit(content: string, ruleName: string): number | null {
  const escaped = ruleName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`["']?${escaped}["']?\\s*:\\s*\\[[^\\]]*,\\s*(\\d+)\\s*\\]`).exec(content);
  return match ? Number(match[1]) : null;
}

function readCommitlintLimits(directory: string): { subjectMax: number | null; bodyMaxLine: number | null } {
  for (const name of COMMITLINT_FILES) {
    const raw = readSafe(path.join(directory, name));
    if (!raw) continue;
    const subjectMax = extractRuleLimit(raw, "header-max-length") ?? extractRuleLimit(raw, "subject-max-length");
    const bodyMaxLine = extractRuleLimit(raw, "body-max-line-length");
    return { subjectMax, bodyMaxLine };
  }
  return { subjectMax: null, bodyMaxLine: null };
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((item): item is string => typeof item === "string");
}

function readPolicy(directory: string): BriefPolicy {
  const config = parseObject(readSafe(path.join(directory, "agent-tool.json")));
  const branch = object(config?.branch);
  const commits = object(config?.commits);
  const merge = object(config?.merge);
  const required = Array.isArray(merge?.requiredChecks)
    ? merge.requiredChecks.flatMap(entry => {
        const rec = object(entry);
        return typeof rec?.name === "string" ? [typeof rec.workflow === "string" ? `${rec.workflow} / ${rec.name}` : rec.name] : [];
      })
    : [];
  const commitlint = readCommitlintLimits(directory);
  return {
    branchMaxLength: typeof branch?.maxLength === "number" ? branch.maxLength : null,
    branchTypes: stringList(branch?.types),
    subjectCheck: typeof commits?.subjects === "boolean" ? commits.subjects : null,
    signatures: typeof commits?.signatures === "string" ? commits.signatures : null,
    rejectCoauthors: typeof commits?.rejectCoauthors === "boolean" ? commits.rejectCoauthors : null,
    checksTimeoutSeconds: typeof merge?.checksTimeoutSeconds === "number" ? merge.checksTimeoutSeconds : null,
    requireStrictBaseFreshness: typeof merge?.requireStrictBaseFreshness === "boolean" ? merge.requireStrictBaseFreshness : null,
    requiredChecks: required,
    commitlintSubjectMaxLength: commitlint.subjectMax,
    commitlintBodyMaxLineLength: commitlint.bodyMaxLine,
  };
}

function installAdvice(status: CheckoutStatus): { required: boolean; notes: string[] } {
  const notes = installNotes(status);
  const lag = Boolean((status.agentTool && !status.agentTool.current) || (status.install && !status.install.current && !status.install.error));
  return { required: lag, notes };
}

function readOptionalLedger(root: string, branch: string): { topic?: string; issue?: string; entries: Map<string, { status: SweepStatus; notes: string[] }> } {
  const dir = sweepDirectory(root, branch);
  if (!existsSync(dir)) return { entries: new Map() };
  const { sweep } = loadSweep(root, branch);
  const entries = new Map<string, { status: SweepStatus; notes: string[] }>();
  for (const repo of sweep.repos) {
    const entry = loadEntry(dir, repo);
    entries.set(repo, { status: entry.status, notes: entry.notes });
  }
  return { topic: sweep.topic, issue: sweep.issue, entries };
}

function toPathPrefix(tools: readonly PinnedTool[], home: string): string | null {
  const dirs = [...new Set(tools.map(t => t.binDir).filter((dir): dir is string => dir !== null))];
  if (dirs.length === 0) return null;
  const formatted = dirs.map(dir => (dir.startsWith(`${home}/`) ? `$HOME/${dir.slice(home.length + 1)}` : dir));
  return `PATH="${formatted.join(":")}:$PATH"`;
}

function upstreamFor(repo: string, edges: readonly InternalDepEdge[]): CheckoutBrief["upstreamDeps"] {
  const seen = new Set<string>();
  const upstream: CheckoutBrief["upstreamDeps"] = [];
  for (const edge of edges) {
    if (edge.consumer !== repo) continue;
    const key = `${edge.producer}\0${edge.package}`;
    if (seen.has(key)) continue;
    seen.add(key);
    upstream.push({
      producer: edge.producer,
      package: edge.package,
      kind: edge.kind,
      pinned: edge.pinned,
      current: edge.current,
      stale: edge.stale,
    });
  }
  return upstream;
}

interface SweepBriefOptions {
  readonly deps?: DepsReport;
  readonly baseHealth?: ReadonlyMap<string, BriefBaseHealth>;
  readonly home?: string;
}

function buildOneBrief(
  root: string,
  repo: string,
  status: CheckoutStatus,
  home: string,
  edges: readonly InternalDepEdge[],
  ledgerEntry: { status: SweepStatus; notes: string[] } | undefined,
  health: BriefBaseHealth | undefined,
): CheckoutBrief {
  const dir = checkoutPath(root, repo);
  const present = status.present && existsSync(dir);
  const tools = present ? readMiseTools(dir, home) : [];
  const rustToolchain = present ? readRustToolchain(dir, tools) : undefined;
  const policy = present ? readPolicy(dir) : readPolicy(path.join(dir, "__missing__"));
  const install = installAdvice(status);
  const reason = notReady(status);
  const downstream = [...new Set(edges.filter(edge => edge.producer === repo).map(edge => edge.consumer))].sort();
  return {
    repo,
    path: status.path,
    present,
    ready: status.ready,
    ...(reason && { notReadyReason: reason }),
    ...(status.defaultBranch && { defaultBranch: status.defaultBranch }),
    ...(status.head && { head: status.head }),
    reinstallRequired: install.required,
    installNotes: install.notes,
    tools,
    pathPrefix: toPathPrefix(tools, home),
    missingTools: tools.filter(t => t.binDir === null).map(t => `${t.tool}@${t.version}`),
    ...(rustToolchain && { rustToolchain }),
    policy,
    upstreamDeps: upstreamFor(repo, edges),
    downstreamConsumers: downstream,
    ...(ledgerEntry && { ledgerStatus: ledgerEntry.status, ledgerNotes: ledgerEntry.notes }),
    ...(health && { baseHealth: health }),
  };
}

/** Build structured delegate briefs for each checkout in a sweep. */
export function buildSweepBriefs(
  root: string,
  branch: string,
  repos: readonly string[],
  statusOf: (repo: string) => CheckoutStatus,
  options: SweepBriefOptions = {},
): SweepBriefReport {
  const home = options.home ?? homedir();
  const ledger = readOptionalLedger(root, branch);
  const edges = options.deps?.edges ?? [];
  const checkouts = repos.map(repo => buildOneBrief(root, repo, statusOf(repo), home, edges, ledger.entries.get(repo), options.baseHealth?.get(repo)));
  return {
    branch,
    ...(ledger.topic && { topic: ledger.topic }),
    ...(ledger.issue && { issue: ledger.issue }),
    waves: options.deps?.waves ?? [repos.slice().sort()],
    cycles: options.deps?.cycles ?? [],
    checkouts,
  };
}

function formatPolicyLine(policy: BriefPolicy): string {
  const parts: string[] = [];
  if (policy.branchMaxLength !== null) parts.push(`branch max length ${policy.branchMaxLength}`);
  if (policy.commitlintSubjectMaxLength !== null) parts.push(`commit subject max length ${policy.commitlintSubjectMaxLength}`);
  if (policy.commitlintBodyMaxLineLength !== null) parts.push(`body lines <= ${policy.commitlintBodyMaxLineLength}`);
  if (policy.subjectCheck === true) parts.push("conventional subjects enforced");
  if (policy.signatures) parts.push(`signatures: ${policy.signatures}`);
  if (policy.rejectCoauthors === true) parts.push("no co-author trailers");
  if (policy.checksTimeoutSeconds !== null) parts.push(`pr checks timeout ${policy.checksTimeoutSeconds}s`);
  if (policy.requiredChecks.length > 0) parts.push(`required checks: ${policy.requiredChecks.join(", ")}`);
  return parts.length > 0 ? parts.join("; ") : "default agent-tool policy";
}

function optionalBriefLines(brief: CheckoutBrief): string[] {
  const lines: string[] = [];
  if (brief.pathPrefix) lines.push(`- **Pinned PATH** (after \`cd\`, never \`mise trust\`): \`${brief.pathPrefix}\``);
  if (brief.rustToolchain) lines.push(`- **Rust toolchain**: \`RUSTUP_TOOLCHAIN=${brief.rustToolchain}\``);
  if (brief.missingTools.length > 0) lines.push(`- **Missing mise tools**: ${brief.missingTools.join(", ")}`);
  if (brief.installNotes.length > 0) {
    const label = brief.reinstallRequired ? "Reinstall required" : "Install notice";
    lines.push(`- **${label}**: ${brief.installNotes.join("; ")}`);
  }
  if (brief.upstreamDeps.length > 0) {
    const deps = brief.upstreamDeps.map(dep => `${dep.package} from ${dep.producer} (${dep.pinned}${dep.stale ? `, local ${dep.current}` : ""})`);
    lines.push(`- **Upstream internal deps**: ${deps.join("; ")}`);
  }
  if (brief.downstreamConsumers.length > 0) lines.push(`- **Downstream consumers**: ${brief.downstreamConsumers.join(", ")}`);
  if (brief.ledgerNotes?.length) lines.push(`- **Ledger notes**: ${brief.ledgerNotes.join("; ")}`);
  return lines;
}

function formatCheckoutBrief(brief: CheckoutBrief, branch: string): string[] {
  const state = brief.ready
    ? `ready on \`${brief.defaultBranch}\` at \`${brief.head?.slice(0, 12) ?? "?"}\``
    : `not ready (${brief.notReadyReason ?? "unknown"})`;
  const lines = [`## ${brief.repo} (\`${brief.path}\`)`, "", `- **State**: ${state}`];
  if (brief.ledgerStatus) lines.push(`- **Ledger status**: ${brief.ledgerStatus}`);
  if (brief.baseHealth) {
    lines.push(`- **Default-branch CI**: ${brief.baseHealth.status}${brief.baseHealth.detail ? ` (${brief.baseHealth.detail})` : ""}`);
  }
  const activeWork = !brief.ledgerStatus || PHASE[brief.ledgerStatus] === "remaining";
  if (brief.ready && brief.defaultBranch && activeWork) {
    lines.push(`- **Branch**: \`agent-tool branch create ${branch} --base ${brief.defaultBranch} --remote origin\``);
  }
  lines.push(...optionalBriefLines(brief), `- **Policy**: ${formatPolicyLine(brief.policy)}`, "");
  return lines;
}

/** Render structured delegate briefs as copy-pasteable Markdown. */
export function markdownBriefs(report: SweepBriefReport): string {
  const header = [`# Sweep briefs: \`${report.branch}\``];
  if (report.topic) header.push("", `Topic: ${report.topic}`);
  if (report.issue) header.push(`Issue: ${report.issue}`);
  if (report.waves.length > 1 || report.cycles.length > 0) {
    header.push("", "## Shipping waves", "");
    for (let index = 0; index < report.waves.length; index++) {
      header.push(`${index + 1}. ${report.waves[index]!.join(", ")}`);
    }
    if (report.cycles.length > 0) header.push("", `Cycles (not placed in waves): ${report.cycles.join(", ")}`);
  }
  header.push("");
  for (const brief of report.checkouts) header.push(...formatCheckoutBrief(brief, report.branch));
  return header.join("\n");
}
