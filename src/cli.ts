import { spawnSync } from "node:child_process";
import { existsSync, statfsSync, writeSync } from "node:fs";
import path from "node:path";
import { BRANCH_APPLY_CONCURRENCY, createLimiter, execAsync, FLEET_CONCURRENCY, type Limiter, type MaybePromise, mapConcurrent } from "./async";
import { type AuditContext, audit, needsAgentToolRegistry, needsPushGateCheck, type Rule, registryReleasesAsync, selectRules } from "./audit";
import { type Checkout, openCheckout } from "./auditCheckout";
import { parsePruneReport, type RemoteBranches, readPruneRun, summarizePrune } from "./branches";
import { type CheckoutStatus, checkoutStatus, staleInstalls, syncRepo, unmanagedCheckouts, workspaceInstall } from "./checkouts";
import { inspectDeps, markdownDeps } from "./deps";
import { byName, listOwnerReposAsync, planDiscovery } from "./discover";
import { type Gh, runGh } from "./gh";
import { type GitTransport, inspectGitTransport } from "./gitTransport";
import { assessHealth, type DefaultBranchHealth, type DiskSpace, markdownHealth, type ScreenshotLinks } from "./health";
import { checkoutPath, cloneUrl, loadManifest, type Manifest, parseManifest, saveManifest, selectRepos } from "./manifest";
import { count, parseOptions } from "./options";
import { AGENT_TOOL, object, records } from "./packageJson";
import { managedSkillNames, shadowingSkills } from "./personalSkills";
import { type PushGateResult, strictFreshness } from "./pushGates";
import { inspectReviewSync, type ReviewSyncHealth } from "./reviewSync";
import { deployAll, secretsRoot } from "./secrets";
import { type BriefBaseHealth, buildSweepBriefs, markdownBriefs } from "./sweepBrief";
import { listSweeps, loadSweep, sweepDirectory } from "./sweepLedger";
import { canonicalCause, knownCauses, recordResolution, retro } from "./sweepRetro";
import { CANONICAL_REVIEWERS, markdownReport, parseUpdate, recordEntry, startSweep, sweepReport } from "./sweeps";
import { type AgentToolTeardown, isAgentToolTeardown, teardownAll } from "./teardown";
import { errorMessage } from "./text";

export const ROOT = path.resolve(import.meta.dir, "..");

export const HELP = `Usage: matrix <command>

  sync [repo...]        Clone missing checkouts, fetch, and fast-forward clean default branches
  status [repo...]      Report branch, local changes, and distance from origin's default branch
  discover [--apply]    Compare matrix.json with the owner's repositories; --apply adds new ones
  deps [repo...] [--markdown]
                        Inspect internal producer-to-consumer package dependencies, waves, and stale pins
  audit [repo...] [--rule id]... [--remote]
                        Check checkouts against matrix standards; --remote adds registry rules
  health [--remote] [--markdown]
                        Status, audit, discovery (--remote), and sweep retro as next steps
  deploy-secrets [repo...] [--apply]
                        Compare each repo's matrix-secrets ci/ files with its GitHub Actions
                        secrets and variables; --apply sets them (nothing is deleted)
  sweep start <branch> [--topic text] [--issue owner/repo#n] [repo...]
                        Open a ledger; ready checkouts are pending, the rest skipped with a reason
  sweep brief <branch> [repo...] [--remote] [--markdown]
                        Generate per-checkout delegate briefs (pinned tool PATHs, policy, deps, base-health)
  sweep record <branch> <repo> [--status s] [--reason text] [--base oid] [--head oid]
                        [--pr url] [--merge oid] [--validation text] [--reviewer name]
                        [--verdict v] [--deploy text] [--cleanup text] [--note text]...
                        [--retry|--fallback|--declined|--manual cause[:detail]]...
  sweep report <branch> [--markdown]
  sweep list            Recorded sweeps, newest first
  sweep retro [branch...] [--last n] [--min-repos n] [--min-sweeps n]
                        Group friction across sweeps; recurring causes need a lesson
  sweep resolve <kind> <cause> --resolution text [--pr url]
                        Record a recurring cause's fix, guidance, or decision
  deslop [repo...] [--limit N] [--min-score N] [--include-tests] [--json]
                        Rank files by simplification leads (duplicates, size, wrappers,
                        suppressions) in the workspace and each checkout (agent-tool deslop)
  state-machines [repo...] [--limit N] [--min-score N] [--json]
                        Rank files that look like implicit state machines in the workspace and
                        each checkout (agent-tool state-machines); leads, not findings
  teardown [repo...] [--apply]
                        What the workspace and each checkout still run (agent-tool teardown);
                        --apply stops recorded processes. Exits 1 while anything remains
  branches [repo...] [--apply]
                        Branches on GitHub that lead nowhere in the workspace's and each
                        checkout's repository (agent-tool branch prune); --apply deletes those
                        whose PR merged or closed at their tip, with no PR open and none merged
                        into them
  --help

Repos are owner/name or checkout name; none selects all. Output is JSON.
Checkouts are never reset, stashed, or deleted. Sweep ledgers live in Git's
common directory and are never committed.
`;

/** What commands reach outside the workspace for; tests replace them. */
export interface Services {
  /** Writes command output, stdout by default. */
  write(text: string): void;
  /** Writes a note for the person or agent running the command, stderr by default. */
  warn(text: string): void;
  listOwnerRepos(discover: Manifest["discover"]): MaybePromise<string[]>;
  registryReleases(name: string): MaybePromise<Record<string, string>>;
  /** agent-tool's `push-gate check` for one checkout, run with the workspace's pinned agent-tool. */
  pushGate(root: string, directory: string): MaybePromise<PushGateResult>;
  /** Where GitHub requires an up-to-date branch before merging into `branch` of `repo`. */
  strictFreshness(repo: string, branch: string): MaybePromise<string[]>;
  /** agent-tool's `repo base-health` for one checkout's repository, run with the workspace's pinned agent-tool. */
  baseHealth(root: string, repo: string, directory: string): MaybePromise<DefaultBranchHealth>;
  diskSpace(directory: string): DiskSpace;
  /** agent-tool's `teardown` for one repository, run with the workspace's pinned agent-tool. */
  teardown(root: string, directory: string, apply: boolean): MaybePromise<AgentToolTeardown>;
  /** agent-tool's `branch prune` report for one checkout's repository on GitHub, run with the workspace's pinned agent-tool; --apply deletes. */
  branchPrune(root: string, directory: string, apply: boolean): MaybePromise<Record<string, unknown>>;
  /** How this machine's Git and gh reach GitHub. */
  gitTransport(root: string): GitTransport;
  /** agent-tool's `deslop` over the given repositories, printing straight to the terminal; returns its exit status. */
  deslop(root: string, directories: string[], flags: string[]): number;
  /** agent-tool's `state-machines` over the given repositories, printing straight to the terminal; returns its exit status. */
  stateMachines(root: string, directories: string[], flags: string[]): number;
  /** Clones not linked to the shared screenshot store, from agent-tool's `screenshots link --all` dry run; undefined when unreadable. */
  screenshotLinks(root: string): MaybePromise<ScreenshotLinks | undefined>;
  /** Clones not linked to the shared video store, from agent-tool's `videos link --all` dry run; undefined when unreadable. */
  videoLinks(root: string): MaybePromise<ScreenshotLinks | undefined>;
  /** Personal skills on this machine named like a skill the workspace's agent-tool manages; undefined when unreadable. */
  personalSkills(root: string): string[] | undefined;
  /** Pending local review ledger events waiting to sync to private R2; undefined when telemetry sync is disabled. */
  reviewSync(): ReviewSyncHealth | undefined;
}

async function teardown(root: string, directory: string, apply: boolean): Promise<AgentToolTeardown> {
  const result = await execAsync(path.join(root, "node_modules", ".bin", "agent-tool"), ["--repo", directory, "teardown", ...(apply ? ["--apply"] : [])]);
  if (result.error) throw new Error(`agent-tool teardown could not run: ${result.error.message}`);
  // It exits 1 when something remains, with the same report.
  if (result.status !== 0 && result.status !== 1)
    throw new Error(`agent-tool teardown failed: ${(result.stderr || result.stdout).trim().split("\n").at(-1) ?? `exit ${result.status}`}`);
  let report: unknown;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    report = undefined;
  }
  if (!isAgentToolTeardown(report)) throw new Error(`agent-tool teardown printed no report: ${(result.stderr || result.stdout).trim().slice(0, 200)}`);
  return report;
}

/** Reduce `push-gate check`'s report to what the audit needs; it exits 1 when the gate does not conform. */
async function pushGate(root: string, directory: string): Promise<PushGateResult> {
  const result = await execAsync(path.join(root, "node_modules", ".bin", "agent-tool"), ["--repo", directory, "push-gate", "check"]);
  if (result.error) throw new Error(`agent-tool push-gate check could not run: ${result.error.message}`);
  let report: Record<string, unknown> | undefined;
  try {
    report = JSON.parse(result.stdout) as Record<string, unknown>;
  } catch {
    report = undefined;
  }
  if (report === undefined || (result.status !== 0 && result.status !== 1))
    throw new Error(`agent-tool push-gate check printed no report: ${(result.stderr || result.stdout).trim().slice(0, 200)}`);
  return parsePushGateReport(report, result.status === 0);
}

/** The string entries of a report list. */
function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter(entry => typeof entry === "string") : [];
}

/** What a `push-gate check` finding's kind runs, in words; a kind a later agent-tool adds keeps its own name. */
function slowWork(kind: unknown): string {
  if (kind === "install") return "a dependency install";
  if (kind === "build") return "a build";
  if (kind === "test" || typeof kind !== "string") return "a test run";
  return `a ${kind}`;
}

/**
 * `push-gate check`'s report (agent-tool 0.1.58 and later): a checkout with
 * neither a tracked hook nor a `pushGate` section has no gate; otherwise
 * `errors` holds every problem, including each step that reaches a test run,
 * install, or build. agent-tool lets an `allowSlow` reason excuse such a step;
 * the matrix standard keeps them out of every gate, so this does not.
 */
export function parsePushGateReport(report: Record<string, unknown>, ok: boolean): PushGateResult {
  if (object(report.pushGate)?.declared !== true && object(report.hook)?.tracked !== true)
    return { status: "none", detail: strings(report.notes)[0] ?? "no push gate" };
  const excused = records(report.steps).flatMap(step =>
    typeof step.allowSlow === "string"
      ? records(step.findings).map(
          finding => `Step '${String(step.label)}' runs ${slowWork(finding.kind)} (${String(finding.runner)}) under allowSlow; move it to CI`,
        )
      : [],
  );
  if (ok && excused.length === 0) return { status: "conforms" };
  const problems = [...strings(report.errors), ...excused];
  return { status: "fails", problems: problems.length > 0 ? problems : ["agent-tool push-gate check failed"] };
}

/** Summarize `repo base-health`; a report it cannot produce is `unknown`, so one unreadable repository does not stop health. */
async function baseHealth(root: string, repo: string, directory: string): Promise<DefaultBranchHealth> {
  const result = await execAsync(path.join(root, "node_modules", ".bin", "agent-tool"), ["--repo", directory, "repo", "base-health"]);
  let report: Record<string, unknown> | undefined;
  try {
    report = JSON.parse(result.stdout) as Record<string, unknown>;
  } catch {
    report = undefined;
  }
  if (result.error || report === undefined)
    return {
      repo,
      status: "unknown",
      detail: result.error?.message ?? ((result.stderr || result.stdout).trim().split("\n").at(-1) || `exit ${result.status}`),
    };
  return parseBaseHealthReport(repo, report);
}

/** `repo base-health`'s report (agent-tool 0.1.58), reduced to a status and, when red, what broke and since when. */
export function parseBaseHealthReport(repo: string, report: Record<string, unknown>): DefaultBranchHealth {
  const status = report.status;
  if (status === "green" || status === "pending" || status === "no-ci") return { repo, status };
  if (status !== "red") return { repo, status: "unknown", detail: `base-health reported ${JSON.stringify(status)}` };
  return { repo, status: "red", detail: redDetail(report) };
}

/** Failing jobs, the merged PRs since the last green commit, and any open repair PR. */
function redDetail(report: Record<string, unknown>): string {
  const jobs = records(report.failingJobs).map(job => strings([job.workflow, job.job]).join(" / "));
  const failed = jobs.length > 0 ? `${[...new Set(jobs)].join(", ")} failing` : "checks failing";
  const range = object(report.breakingRange);
  const prs = records(range?.merges).flatMap(merge => object(merge.pr)?.number ?? []);
  const since = prs.length > 0 ? ` since #${prs.join(", #")}${range?.truncated === true ? " and earlier merges" : ""}` : "";
  const repairs = records(report.openRepairs).flatMap(pr => pr.number ?? []);
  return `${failed}${since}${repairs.length > 0 ? `; repair open in #${repairs.join(", #")}` : ""}`;
}

function deslop(root: string, directories: string[], flags: string[]): number {
  const result = spawnSync(path.join(root, "node_modules", ".bin", "agent-tool"), ["deslop", ...directories, ...flags], { stdio: "inherit" });
  if (result.error) throw new Error(`agent-tool deslop could not run: ${result.error.message}`);
  return result.status ?? 1;
}

function stateMachines(root: string, directories: string[], flags: string[]): number {
  const result = spawnSync(path.join(root, "node_modules", ".bin", "agent-tool"), ["state-machines", ...directories, ...flags], { stdio: "inherit" });
  if (result.error) throw new Error(`agent-tool state-machines could not run: ${result.error.message}`);
  return result.status ?? 1;
}

/**
 * agent-tool's `screenshots|videos link --all` dry run, with the workspace's pinned agent-tool:
 * it says which clones `--apply` would link and which wait on a decision.
 */
async function artifactLinks(root: string, command: "screenshots" | "videos"): Promise<ScreenshotLinks | undefined> {
  const result = await execAsync(path.join(root, "node_modules", ".bin", "agent-tool"), [command, "link", "--all", "--json"], {
    cwd: root,
    timeout: 60_000,
  });
  // It exits 1 when a clone waits on a decision, with the same report.
  if (result.error || (result.status !== 0 && result.status !== 1)) return undefined;
  return parseScreenshotLinks(result.stdout);
}

/** The clones a `link --all --json` dry run would link or reports blocked; undefined for any other output. */
export function parseScreenshotLinks(stdout: string): ScreenshotLinks | undefined {
  let report: unknown;
  try {
    report = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (Array.isArray(report)) return report.length === 0 ? { unlinked: [], blocked: [] } : undefined;
  const results = (report as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) return undefined;
  const named = (pick: (result: { action?: unknown; blocked?: unknown }) => boolean) =>
    results.flatMap(result => (typeof result?.name === "string" && pick(result) ? [result.name as string] : []));
  return {
    unlinked: named(result => typeof result.blocked !== "string" && typeof result.action === "string"),
    blocked: named(result => typeof result.blocked === "string"),
  };
}

/** `branch prune`'s JSON report (see `readPruneRun`); callers check its shape. */
async function branchPrune(root: string, directory: string, apply: boolean): Promise<Record<string, unknown>> {
  const result = await execAsync(
    path.join(root, "node_modules", ".bin", "agent-tool"),
    ["--repo", directory, "branch", "prune", ...(apply ? ["--apply"] : [])],
    {
      // A stuck GitHub read must not hang health --remote, which previews each repository; a
      // scan takes seconds. --apply gets far longer, and a run stopped mid-way says to preview again.
      timeout: apply ? 1_800_000 : 120_000,
    },
  );
  return readPruneRun(result, apply);
}

/** A repository's branches for health; one that cannot be read is `unknown`, so it does not stop the report. */
async function remoteBranches(services: Services, root: string, target: { repo: string; path: string }): Promise<RemoteBranches> {
  try {
    return parsePruneReport(target.repo, await services.branchPrune(root, target.path, false), { checkout: path.relative(root, target.path) || "." });
  } catch (error) {
    return { repo: target.repo, status: "unknown", detail: errorMessage(error) };
  }
}

function diskSpace(directory: string): DiskSpace {
  const stats = statfsSync(directory);
  return { free: stats.bavail * stats.bsize, total: stats.blocks * stats.bsize };
}

const SERVICES: Services = {
  write: text => {
    writeSync(1, text);
  },
  warn: text => {
    writeSync(2, text);
  },
  listOwnerRepos: listOwnerReposAsync,
  registryReleases: registryReleasesAsync,
  pushGate,
  strictFreshness: (repo, branch) => strictFreshness(repo, branch),
  baseHealth,
  diskSpace,
  teardown,
  branchPrune,
  gitTransport: root => inspectGitTransport(root),
  deslop,
  stateMachines,
  screenshotLinks: root => artifactLinks(root, "screenshots"),
  videoLinks: root => artifactLinks(root, "videos"),
  personalSkills: root => {
    // Without the skills manifest or a readable home directory, the report leaves the field out
    // rather than claiming nothing overrides a managed skill; health still exits 0.
    try {
      const managed = managedSkillNames(root);
      return managed && shadowingSkills(managed);
    } catch {
      return undefined;
    }
  },
  reviewSync: () => inspectReviewSync(),
};

/** The workspace, then every checkout present, or only the named checkouts. */
function workspaceTargets(root: string, manifest: Manifest, names: string[]): Array<{ repo: string; path: string }> {
  const checkouts = selectRepos(manifest, names)
    .map(repo => ({ repo, path: checkoutPath(root, repo) }))
    .filter(target => existsSync(target.path));
  return names.length > 0 ? checkouts : [{ repo: "workspace", path: root }, ...checkouts];
}

function json(services: Services, value: unknown): void {
  services.write(`${JSON.stringify(value, null, 2)}\n`);
}

/** Read each checkout's status once, however many reports ask for it. */
function statusReader(root: string, manifest: Manifest): (repo: string) => CheckoutStatus {
  const cache = new Map<string, CheckoutStatus>();
  return repo => cache.get(repo) ?? cache.set(repo, checkoutStatus(root, repo, cloneUrl(repo, manifest.protocol))).get(repo)!;
}

type Settled<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown };

async function capture<T>(task: () => MaybePromise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, value: await task() };
  } catch (error) {
    return { ok: false, error };
  }
}

function unwrap<T>(settled: Settled<T> | undefined, missing: string): T {
  if (!settled) throw new Error(missing);
  if (!settled.ok) throw settled.error;
  return settled.value;
}

function openPresentCheckouts(root: string, repos: string[], statusOf: (repo: string) => CheckoutStatus): Map<string, Checkout> {
  const checkouts = new Map<string, Checkout>();
  for (const repo of repos) {
    const status = statusOf(repo);
    if (status.present && !status.error) checkouts.set(repo, openCheckout(repo, checkoutPath(root, repo), status.defaultBranch));
  }
  return checkouts;
}

function enqueuePreload<K, V>(tasks: Promise<void>[], limiter: Limiter, store: Map<K, Settled<V>>, key: K, load: () => MaybePromise<V>): void {
  tasks.push(
    limiter.run(async () => {
      store.set(key, await capture(load));
    }),
  );
}

/**
 * Open each present checkout once and preload external audit reads (`push-gate check`,
 * branch-protection freshness, and npm releases) concurrently under `limiter` so the
 * synchronous rule pass never blocks on subprocesses or GitHub.
 */
async function preloadAudit(
  root: string,
  repos: string[],
  rules: Rule[],
  statusOf: (repo: string) => CheckoutStatus,
  services: Services,
  limiter: Limiter,
): Promise<{ checkouts: Map<string, Checkout>; context: AuditContext }> {
  const checkouts = openPresentCheckouts(root, repos, statusOf);
  const ruleIds = new Set(rules.map(rule => rule.id));
  const releases = new Map<string, Settled<Record<string, string>>>();
  const pushGates = new Map<string, Settled<PushGateResult>>();
  const freshness = new Map<string, Settled<string[]>>();
  const opened = [...checkouts.values()];
  const tasks: Promise<void>[] = [];

  if (ruleIds.has("agent-tool-latest") && opened.some(needsAgentToolRegistry)) {
    tasks.push(
      limiter.run(async () => {
        try {
          releases.set(AGENT_TOOL, { ok: true, value: await services.registryReleases(AGENT_TOOL) });
        } catch (error) {
          limiter.cancel(error);
          throw error;
        }
      }),
    );
  }
  if (ruleIds.has("push-gate")) {
    for (const checkout of opened.filter(needsPushGateCheck)) {
      enqueuePreload(tasks, limiter, pushGates, checkout.directory, () => services.pushGate(root, checkout.directory));
    }
  }
  if (ruleIds.has("base-freshness-settings")) {
    for (const checkout of opened) {
      const key = `${checkout.repo}\0${checkout.defaultBranch}`;
      enqueuePreload(tasks, limiter, freshness, key, () => services.strictFreshness(checkout.repo, checkout.defaultBranch));
    }
  }
  await Promise.all(tasks);

  const context: AuditContext = {
    releases: name => unwrap(releases.get(name), `registry releases for ${name} were not preloaded`),
    pushGate: directory => unwrap(pushGates.get(directory), `push-gate check for ${directory} was not preloaded`),
    strictFreshness: (repo, branch) => unwrap(freshness.get(`${repo}\0${branch}`), `strictFreshness for ${repo} ${branch} was not preloaded`),
  };
  return { checkouts, context };
}

function usage(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

const RECORD_FLAGS = {
  status: "value",
  reason: "value",
  base: "value",
  head: "value",
  pr: "value",
  merge: "value",
  validation: "value",
  reviewer: "value",
  verdict: "value",
  deploy: "value",
  cleanup: "value",
  note: "list",
  retry: "list",
  fallback: "list",
  declined: "list",
  manual: "list",
} as const;

/** What every command handler reads: the workspace, its manifest, and the services that reach outside it. */
interface CommandContext {
  readonly root: string;
  readonly manifest: Manifest;
  readonly gh: Gh;
  readonly services: Services;
  readonly output: (value: unknown) => void;
}

type Handler = (args: string[], context: CommandContext) => MaybePromise<number>;

/** Retro groups friction by exact cause, so a new spelling or alias hides a recurrence. */
function warnRecordHygiene(services: Services, known: Map<string, Set<string>>, events: Array<{ kind: string; cause: string }>, reviewer?: string): void {
  if (reviewer && !(CANONICAL_REVIEWERS as readonly string[]).includes(reviewer)) {
    services.warn(
      `Note: '${reviewer}' is not a canonical reviewer (${CANONICAL_REVIEWERS.join(", ")}); use the reviewer harness name so retro tallies stay grouped.\n`,
    );
  }
  for (const event of events) {
    const canonical = canonicalCause(event.cause);
    if (canonical !== event.cause) {
      services.warn(`Note: '${event.cause}' is an alias for '${canonical}'; retro groups it under '${canonical}'. Prefer '${canonical}' directly.\n`);
      continue;
    }
    const earlier = [...(known.get(event.kind) ?? [])].sort();
    if (earlier.length > 0 && !earlier.includes(event.cause)) {
      services.warn(
        `Note: '${event.cause}' is a new ${event.kind} cause; earlier ledgers use ${earlier.join(", ")}. Reuse one when it names the same cause, so retro can group them.\n`,
      );
    }
  }
}

const SWEEP_ACTIONS = new Map<string, Handler>([
  [
    "start",
    (rest, { root, manifest, output }) => {
      const { positional, values } = parseOptions(rest, { topic: "value", issue: "value" }, "sweep start");
      const [branch, ...names] = positional;
      usage(branch !== undefined, "Usage: matrix sweep start <branch> [--topic text] [--issue owner/repo#n] [repo...]");
      const repos = selectRepos(manifest, names);
      output(startSweep(root, branch!, repos, statusReader(root, manifest), { topic: values.topic, issue: values.issue }));
      return 0;
    },
  ],
  [
    "brief",
    async (rest, { root, manifest, services, output }) => {
      const { positional, booleans } = parseOptions(rest, { remote: "boolean", markdown: "boolean" }, "sweep brief");
      const [branch, ...names] = positional;
      usage(branch !== undefined, "Usage: matrix sweep brief <branch> [repo...] [--remote] [--markdown]");
      const ledgerDir = sweepDirectory(root, branch!);
      const repos = names.length > 0 ? selectRepos(manifest, names) : existsSync(ledgerDir) ? loadSweep(root, branch!).sweep.repos : manifest.repos;
      const statusOf = statusReader(root, manifest);
      const deps = inspectDeps(root, manifest.repos, repos);
      let healthMap: Map<string, BriefBaseHealth> | undefined;
      if (booleans.has("remote")) {
        const present = repos.filter(repo => statusOf(repo).present);
        const entries = await mapConcurrent(
          present,
          FLEET_CONCURRENCY,
          async repo => [repo, await services.baseHealth(root, repo, checkoutPath(root, repo))] as const,
        );
        healthMap = new Map(entries);
      }
      const briefReport = buildSweepBriefs(root, branch!, repos, statusOf, { deps, ...(healthMap && { baseHealth: healthMap }) });
      if (booleans.has("markdown")) services.write(markdownBriefs(briefReport));
      else output(briefReport);
      return 0;
    },
  ],
  [
    "record",
    (rest, { root, services, output }) => {
      const { positional, values, lists } = parseOptions(rest, RECORD_FLAGS, "sweep record");
      usage(positional.length === 2, "Usage: matrix sweep record <branch> <repo> [options]; see matrix --help.");
      const update = parseUpdate(values, lists);
      usage(Object.keys(update).length > 0, "sweep record needs at least one field to record.");
      const known = update.events ? knownCauses(root) : new Map();
      output(recordEntry(root, positional[0]!, positional[1]!, update));
      warnRecordHygiene(services, known, update.events ?? [], update.reviewer);
      return 0;
    },
  ],
  [
    "report",
    (rest, { root, services, output }) => {
      const { positional, booleans } = parseOptions(rest, { markdown: "boolean" }, "sweep report");
      usage(positional.length === 1, "Usage: matrix sweep report <branch> [--markdown]");
      const result = sweepReport(root, positional[0]!);
      if (booleans.has("markdown")) services.write(markdownReport(result));
      else output(result);
      return 0;
    },
  ],
  [
    "list",
    (rest, { root, output }) => {
      usage(rest.length === 0, "Usage: matrix sweep list");
      output(
        listSweeps(root).map(({ sweep, updatedAt, counts, remaining, events }) => ({
          branch: sweep.branch,
          topic: sweep.topic,
          startedAt: sweep.startedAt,
          updatedAt,
          counts,
          remaining,
          events,
        })),
      );
      return 0;
    },
  ],
  [
    "retro",
    (rest, { root, output }) => {
      const { positional, values } = parseOptions(rest, { last: "value", "min-repos": "value", "min-sweeps": "value" }, "sweep retro");
      usage(positional.length === 0 || values.last === undefined, "sweep retro takes branches or --last, not both.");
      output(
        retro(root, {
          branches: positional,
          last: count(values.last, "last"),
          minRepos: count(values["min-repos"], "min-repos"),
          minSweeps: count(values["min-sweeps"], "min-sweeps"),
        }),
      );
      return 0;
    },
  ],
  [
    "resolve",
    (rest, { root, output }) => {
      const { positional, values } = parseOptions(rest, { resolution: "value", pr: "value" }, "sweep resolve");
      usage(positional.length === 2 && values.resolution !== undefined, "Usage: matrix sweep resolve <kind> <cause> --resolution text [--pr url]");
      output(recordResolution(root, positional[0]!, positional[1]!, values.resolution!, values.pr));
      return 0;
    },
  ],
]);

const COMMANDS = new Map<string, Handler>([
  [
    "sync",
    async (args, { root, manifest, services, output }) => {
      const repos = selectRepos(manifest, parseOptions(args, {}, "sync").positional);
      const results = await mapConcurrent(repos, FLEET_CONCURRENCY, async repo => {
        const result = await syncRepo(root, repo, cloneUrl(repo, manifest.protocol));
        services.warn(`${repo}: ${result.action}${result.reason ? ` (${result.reason})` : ""}\n`);
        return result;
      });
      const ok = results.every(result => result.action !== "error");
      output({ ok, results, unmanaged: unmanagedCheckouts(root, manifest.repos) });
      return ok ? 0 : 1;
    },
  ],
  [
    "status",
    (args, { root, manifest, output }) => {
      const checkouts = selectRepos(manifest, parseOptions(args, {}, "status").positional).map(statusReader(root, manifest));
      const workspace = workspaceInstall(root);
      output({
        ready: checkouts.every(checkout => checkout.ready),
        ...(workspace && { workspace }),
        checkouts,
        staleInstalls: staleInstalls(checkouts, workspace),
        unmanaged: unmanagedCheckouts(root, manifest.repos),
      });
      return 0;
    },
  ],
  [
    "discover",
    async (args, { root, manifest, services, output }) => {
      const { positional, booleans } = parseOptions(args, { apply: "boolean" }, "discover");
      usage(positional.length === 0, "Usage: matrix discover [--apply]");
      const apply = booleans.has("apply");
      const plan = planDiscovery(manifest, await services.listOwnerRepos(manifest.discover));
      if (apply && plan.added.length > 0) {
        // Round-trip through validation so a discovered name collision fails before writing.
        saveManifest(root, parseManifest(JSON.stringify({ ...manifest, repos: [...manifest.repos, ...plan.added].sort(byName) })));
      }
      output({ applied: apply, ...plan });
      return 0;
    },
  ],
  [
    "deploy-secrets",
    (args, { root, manifest, gh, output }) => {
      const { positional: names, booleans } = parseOptions(args, { apply: "boolean" }, "deploy-secrets");
      const apply = booleans.has("apply");
      const secrets = secretsRoot(root);
      usage(existsSync(secrets), `Secrets folder ${secrets} does not exist; set MATRIX_SECRETS_DIR.`);
      const { ok, results } = deployAll(secrets, selectRepos(manifest, names), apply, gh);
      output({ ok, apply, secrets, results });
      return ok ? 0 : 1;
    },
  ],
  [
    "deps",
    (args, { root, manifest, services, output }) => {
      const { positional, booleans } = parseOptions(args, { markdown: "boolean" }, "deps");
      const selected = positional.length > 0 ? selectRepos(manifest, positional) : undefined;
      const report = inspectDeps(root, manifest.repos, selected);
      if (booleans.has("markdown")) services.write(markdownDeps(report));
      else output(report);
      return 0;
    },
  ],
  [
    "audit",
    async (args, { root, manifest, services, output }) => {
      const { positional, lists, booleans } = parseOptions(args, { rule: "list", remote: "boolean" }, "audit");
      const rules = selectRules(lists.rule ?? [], booleans.has("remote"));
      const repos = selectRepos(manifest, positional);
      const statusOf = statusReader(root, manifest);
      const { checkouts, context } = await preloadAudit(root, repos, rules, statusOf, services, createLimiter(FLEET_CONCURRENCY));
      const result = audit(root, repos, rules, statusOf, context, checkouts);
      output(result);
      return result.ok ? 0 : 1;
    },
  ],
  [
    "health",
    async (args, { root, manifest, services, output }) => {
      const { positional, booleans } = parseOptions(args, { remote: "boolean", markdown: "boolean" }, "health");
      usage(positional.length === 0, "Usage: matrix health [--remote] [--markdown]");
      const remote = booleans.has("remote");
      const statusOf = statusReader(root, manifest);
      const statuses = manifest.repos.map(statusOf);
      const unmanaged = unmanagedCheckouts(root, manifest.repos);
      const rules = selectRules([], remote);
      const targets = workspaceTargets(root, manifest, []);
      const limiter = createLimiter(FLEET_CONCURRENCY);
      const runFatal = <T>(task: () => MaybePromise<T>) =>
        limiter.run(async () => {
          try {
            return await task();
          } catch (error) {
            limiter.cancel(error);
            throw error;
          }
        });
      const [auditData, running, screenshots, videos, discovery, defaultBranches, branches] = await Promise.all([
        preloadAudit(root, manifest.repos, rules, statusOf, services, limiter),
        teardownAll(targets, directory => limiter.run(() => services.teardown(root, directory, false)), false, targets.length || 1),
        runFatal(() => services.screenshotLinks(root)),
        runFatal(() => services.videoLinks(root)),
        remote ? runFatal(async () => planDiscovery(manifest, await services.listOwnerRepos(manifest.discover))) : Promise.resolve(undefined),
        remote
          ? Promise.all(
              manifest.repos.filter(repo => statusOf(repo).present).map(repo => runFatal(() => services.baseHealth(root, repo, checkoutPath(root, repo)))),
            )
          : Promise.resolve(undefined),
        remote ? Promise.all(targets.map(target => limiter.run(() => remoteBranches(services, root, target)))) : Promise.resolve(undefined),
      ]).catch(error => {
        limiter.cancel(error);
        throw error;
      });
      const health = assessHealth({
        statuses,
        workspaceInstall: workspaceInstall(root),
        unmanaged,
        audit: audit(root, manifest.repos, rules, statusOf, auditData.context, auditData.checkouts),
        retro: retro(root, { includeOlderUnresolved: true }),
        disk: services.diskSpace(root),
        git: services.gitTransport(root),
        running,
        screenshots,
        videos,
        personalSkills: services.personalSkills(root),
        reviewSync: services.reviewSync(),
        ...(discovery && { discovery }),
        ...(defaultBranches && { defaultBranches }),
        ...(branches && { branches }),
      });
      if (booleans.has("markdown")) services.write(markdownHealth(health));
      else output(health);
      return 0;
    },
  ],
  [
    "sweep",
    ([action, ...rest], context) => {
      const handler = action === undefined ? undefined : SWEEP_ACTIONS.get(action);
      if (!handler) throw new Error("Usage: matrix sweep <start|brief|record|report|list|retro|resolve>; see matrix --help.");
      return handler(rest, context);
    },
  ],
  ["deslop", (args, { root, manifest, services }) => runScanner(args, root, manifest, "deslop", true, (dirs, flags) => services.deslop(root, dirs, flags))],
  [
    "state-machines",
    (args, { root, manifest, services }) =>
      runScanner(args, root, manifest, "state-machines", false, (dirs, flags) => services.stateMachines(root, dirs, flags)),
  ],
  [
    "teardown",
    async (args, { root, manifest, services, output }) => {
      const { positional, booleans } = parseOptions(args, { apply: "boolean" }, "teardown");
      const result = await teardownAll(
        workspaceTargets(root, manifest, positional),
        (directory, apply) => services.teardown(root, directory, apply),
        booleans.has("apply"),
      );
      output(result);
      return result.ok ? 0 : 1;
    },
  ],
  [
    "branches",
    async (args, { root, manifest, services, output }) => {
      const { positional, booleans } = parseOptions(args, { apply: "boolean" }, "branches");
      const targets = workspaceTargets(root, manifest, positional);
      usage(targets.length > 0, "None of the named checkouts is present; run matrix sync first.");
      const apply = booleans.has("apply");
      const repos = await mapConcurrent(targets, apply ? BRANCH_APPLY_CONCURRENCY : FLEET_CONCURRENCY, async target => {
        try {
          return summarizePrune(target.repo, await services.branchPrune(root, target.path, apply), apply);
        } catch (error) {
          return { repo: target.repo, error: errorMessage(error) };
        }
      });
      const ok = repos.every(repo => !("error" in repo) && repo.failed.length === 0);
      output({ ok, applied: apply, repos });
      return ok ? 0 : 1;
    },
  ],
]);

function runScanner(
  args: string[],
  root: string,
  manifest: Manifest,
  name: string,
  supportsIncludeTests: boolean,
  run: (directories: string[], flags: string[]) => number,
): number {
  const { positional, values, booleans } = parseOptions(
    args,
    { limit: "value", "min-score": "value", ...(supportsIncludeTests && { "include-tests": "boolean" }), json: "boolean" },
    name,
  );
  const flags = [
    ...(values.limit === undefined ? [] : ["--limit", values.limit]),
    ...(values["min-score"] === undefined ? [] : ["--min-score", values["min-score"]]),
    ...(supportsIncludeTests && booleans.has("include-tests") ? ["--include-tests"] : []),
    ...(booleans.has("json") ? ["--json"] : []),
  ];
  const targets = workspaceTargets(root, manifest, positional);
  usage(targets.length > 0, "None of the named checkouts is present; run matrix sync first.");
  return run(
    targets.map(target => target.path),
    flags,
  );
}

export async function main(argv = process.argv.slice(2), root = ROOT, gh: Gh = runGh, services: Services = SERVICES): Promise<number> {
  const [command, ...args] = argv;
  if (!command || command === "--help" || command === "-h") {
    services.write(HELP);
    return 0;
  }
  const manifest = loadManifest(root);
  const handler = COMMANDS.get(command);
  if (!handler) throw new Error(`Unknown command '${command}'. Run matrix --help.`);
  return await handler(args, { root, manifest, gh, services, output: value => json(services, value) });
}
