import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { git, gitOutput, gitOutputAsync, gitSucceeds } from "./git";
import { type LockfileInstall, lockfileInstall } from "./lockfile";
import { CHECKOUTS, checkoutPath, parseGitHubRepo, repoName } from "./manifest";
import { AGENT_TOOL, dependency, parseObject } from "./packageJson";
import { errorMessage, plural } from "./text";

export interface SyncResult {
  readonly repo: string;
  readonly path: string;
  readonly action: "cloned" | "updated" | "current" | "skipped" | "error";
  readonly branch?: string | null;
  readonly defaultBranch?: string;
  readonly head?: string;
  readonly reason?: string;
}

export interface CheckoutStatus {
  readonly repo: string;
  readonly path: string;
  readonly present: boolean;
  /** On origin's default branch at its last fetched commit, with no local changes. */
  readonly ready: boolean;
  readonly branch?: string | null;
  readonly defaultBranch?: string;
  readonly head?: string;
  /** Local changes, including tracked files flagged assume-unchanged or skip-worktree. */
  readonly changes?: number;
  /** Commits on HEAD that origin's default branch lacks, and the reverse. */
  readonly ahead?: number;
  readonly behind?: number;
  /** The checkout's exact agent-tool pin and the version its node_modules holds, when it pins one. */
  readonly agentTool?: AgentToolInstall;
  /** Whether node_modules matches the checkout's bun.lock direct and workspace registry dependencies. */
  readonly install?: LockfileInstall;
  readonly error?: string;
}

export interface AgentToolInstall {
  readonly pinned: string;
  /** Null when node_modules has no agent-tool package. */
  readonly installed: string | null;
  readonly current: boolean;
}

export interface WorkspaceInstall {
  readonly agentTool?: AgentToolInstall;
  readonly install?: LockfileInstall;
}

/** Drop URL userinfo, query, and fragment so a credential-bearing remote never reaches output. */
export function redact(url: string): string {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i, "$1").replace(/[?#].*$/, "");
}

function isSymlink(file: string): boolean {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Keep every Git operation inside the workspace; a symlink could reach a day-to-day clone. */
function rejectSymlinks(root: string, directory: string): void {
  for (const entry of [path.join(root, CHECKOUTS), directory]) {
    if (isSymlink(entry)) throw new Error(`${path.relative(root, entry)} is a symlink; checkouts must be clones inside the workspace`);
  }
}

function isDirectory(file: string): boolean {
  try {
    return lstatSync(file).isDirectory();
  } catch {
    return false;
  }
}

function verifyCheckout(directory: string, repo: string, url: string): void {
  const top = git(directory, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0 || top.stdout !== realpathSync(directory)) throw new Error("not a separate Git checkout");
  // A worktree, gitfile, or symlinked .git would let sync move another clone's refs.
  const gitDirectory = path.join(directory, ".git");
  const common = gitOutput(directory, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!isDirectory(gitDirectory) || realpathSync(common) !== realpathSync(gitDirectory)) {
    throw new Error("not a standalone clone with its own .git directory");
  }
  const origin = git(directory, ["remote", "get-url", "origin"]);
  if (origin.status !== 0) throw new Error("has no origin remote");
  const actual = parseGitHubRepo(origin.stdout);
  if (actual ? actual.toLowerCase() !== repo.toLowerCase() : origin.stdout !== url) {
    throw new Error(`origin is ${actual ?? redact(origin.stdout)}, expected ${repo}`);
  }
}

function defaultBranch(directory: string): string {
  const ref = git(directory, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
  if (ref.status !== 0) throw new Error("origin/HEAD is unknown; run sync");
  return ref.stdout.replace(/^refs\/remotes\/origin\//, "");
}

function currentBranch(directory: string): string | null {
  const ref = git(directory, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  return ref.status === 0 ? ref.stdout : null;
}

function lines(output: string): string[] {
  return output ? output.split("\n") : [];
}

/** Status entries plus index entries whose flags hide edits from status, counted as changes. */
function changeCount(directory: string): number {
  const status = lines(gitOutput(directory, ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"]));
  // `ls-files -v` tags assume-unchanged entries in lowercase and skip-worktree entries with S.
  const hidden = lines(gitOutput(directory, ["ls-files", "-v"])).filter(line => /^[a-zS] /.test(line));
  return status.length + hidden.length;
}

function packageJson(file: string): Record<string, unknown> | undefined {
  try {
    return parseObject(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** Sync updates sources but never installs, so node_modules can lag the pin that scripts expect. */
export function agentToolInstall(directory: string): AgentToolInstall | undefined {
  const manifest = packageJson(path.join(directory, "package.json"));
  const pinned = dependency(manifest, AGENT_TOOL);
  if (pinned === undefined) return undefined;
  const version = packageJson(path.join(directory, "node_modules", AGENT_TOOL, "package.json"))?.version;
  const installed = typeof version === "string" ? version : null;
  return { pinned, installed, current: installed === pinned };
}

/** The workspace root's agent-tool pin and bun.lock install state, when either exists. */
export function workspaceInstall(directory: string): WorkspaceInstall | undefined {
  const agentTool = agentToolInstall(directory);
  const install = lockfileInstall(directory);
  return agentTool || install ? { ...(agentTool && { agentTool }), ...(install && { install }) } : undefined;
}

function snapshot(directory: string) {
  return { branch: currentBranch(directory), defaultBranch: defaultBranch(directory), head: gitOutput(directory, ["rev-parse", "HEAD"]) };
}

// An empty refmap ignores configured refspecs, which could force-update local branches;
// --no-prune-tags overrides fetch.pruneTags, which would delete local-only tags.
const FETCH_ARGS = ["fetch", "--quiet", "--prune", "--no-prune-tags", "--refmap=", "origin", "+refs/heads/*:refs/remotes/origin/*"];

function finishSync(directory: string, base: { repo: string; path: string }): SyncResult {
  const state = { ...base, ...snapshot(directory) };
  if (state.branch === null) return { ...state, action: "skipped", reason: "detached HEAD" };
  if (changeCount(directory) > 0) return { ...state, action: "skipped", reason: "uncommitted changes" };
  if (state.branch !== state.defaultBranch) return { ...state, action: "skipped", reason: `on branch ${state.branch}` };
  const remote = gitOutput(directory, ["rev-parse", `refs/remotes/origin/${state.defaultBranch}`]);
  if (remote === state.head) return { ...state, action: "current" };
  if (!gitSucceeds(directory, ["merge-base", "--is-ancestor", "HEAD", remote])) {
    const ahead = gitSucceeds(directory, ["merge-base", "--is-ancestor", remote, "HEAD"]);
    return { ...state, action: "skipped", reason: `local ${state.branch} ${ahead ? "has unpushed commits" : "has diverged from origin"}` };
  }
  // Git otherwise replaces ignored local files, such as .env, that upstream starts tracking.
  gitOutput(directory, ["merge", "--quiet", "--ff-only", "--no-overwrite-ignore", remote]);
  return { ...state, action: "updated", head: remote };
}

/**
 * Clone a missing checkout, or fetch an existing one and fast-forward its default
 * branch when that branch is checked out and clean. Anything else is reported,
 * never reset, stashed, or replaced.
 */
export async function syncRepo(root: string, repo: string, url: string): Promise<SyncResult> {
  const directory = checkoutPath(root, repo);
  const base = { repo, path: path.relative(root, directory) };
  try {
    rejectSymlinks(root, directory);
    if (!existsSync(directory)) {
      mkdirSync(path.dirname(directory), { recursive: true });
      await gitOutputAsync(root, ["clone", "--quiet", "--origin", "origin", url, directory]);
      return { ...base, action: "cloned", ...snapshot(directory) };
    }
    verifyCheckout(directory, repo, url);
    await gitOutputAsync(directory, FETCH_ARGS);
    await gitOutputAsync(directory, ["remote", "set-head", "origin", "--auto"]);
    return finishSync(directory, base);
  } catch (error) {
    return { ...base, action: "error", reason: errorMessage(error) };
  }
}

/** Report a checkout from local state only; run sync first for current remote state. */
export function checkoutStatus(root: string, repo: string, url: string): CheckoutStatus {
  const directory = checkoutPath(root, repo);
  const base = { repo, path: path.relative(root, directory) };
  try {
    rejectSymlinks(root, directory);
    if (!existsSync(directory)) return { ...base, present: false, ready: false };
    verifyCheckout(directory, repo, url);
    const state = snapshot(directory);
    const changes = changeCount(directory);
    const counts = gitOutput(directory, ["rev-list", "--left-right", "--count", `HEAD...refs/remotes/origin/${state.defaultBranch}`]);
    const [ahead = 0, behind = 0] = counts.split(/\s+/).map(Number);
    const agentTool = agentToolInstall(directory);
    const install = lockfileInstall(directory);
    const details = { ...state, changes, ahead, behind, ...(agentTool && { agentTool }), ...(install && { install }) };
    return { ...base, present: true, ready: notReady({ ...base, present: true, ...details }) === undefined, ...details };
  } catch (error) {
    return { ...base, present: true, ready: false, error: errorMessage(error) };
  }
}

/** Why a checkout cannot join a sweep yet, or undefined when it is ready. */
export function notReady(status: Omit<CheckoutStatus, "ready">): string | undefined {
  if (status.error) return status.error;
  if (!status.present) return "checkout missing; run sync";
  if (status.branch === null) return "detached HEAD";
  if (status.branch !== status.defaultBranch) return `on branch ${status.branch}`;
  if (status.changes) return plural(status.changes, "local change");
  if (status.ahead) return plural(status.ahead, "unpushed commit");
  if (status.behind) return `${plural(status.behind, "commit")} behind origin; run sync`;
  return undefined;
}

function isStaleInstall(agentTool?: AgentToolInstall, install?: LockfileInstall): boolean {
  return Boolean((agentTool && !agentTool.current) || (install && !install.current));
}

function workspaceStale(workspace?: AgentToolInstall | WorkspaceInstall): boolean {
  if (!workspace) return false;
  if ("pinned" in workspace) return !workspace.current;
  return isStaleInstall(workspace.agentTool, workspace.install);
}

/** Workspace and checkouts whose node_modules lag their agent-tool pin or bun.lock. */
export function staleInstalls(statuses: CheckoutStatus[], workspace?: AgentToolInstall | WorkspaceInstall): string[] {
  return [
    ...(workspaceStale(workspace) ? ["workspace"] : []),
    ...statuses.filter(status => isStaleInstall(status.agentTool, status.install)).map(status => status.repo),
  ];
}

/** Entries under checkouts/ that matrix.json does not manage. They are reported, never removed. */
export function unmanagedCheckouts(root: string, repos: string[]): string[] {
  const directory = path.join(root, CHECKOUTS);
  if (!existsSync(directory)) return [];
  const managed = new Set(repos.map(repo => repoName(repo).toLowerCase()));
  return readdirSync(directory)
    .filter(name => name !== ".DS_Store" && !managed.has(name.toLowerCase()))
    .sort()
    .map(name => path.join(CHECKOUTS, name));
}
