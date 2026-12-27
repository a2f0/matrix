import { spawnSync } from "node:child_process";
import { execAsync } from "./async";
import { gitEnvironment } from "./git";

/** Runs gh with arguments and returns its stdout; tests replace it. */
export type Gh = (args: string[]) => string;

/** Async variant of Gh. */
export type GhAsync = (args: string[]) => Promise<string>;

const READ_TIMEOUT_MS = 60_000;
const MUTATION_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const RETRY_BASE_MS = 1_000;
const TRANSIENT_ERROR =
  /HTTP 5\d\d|HTTP 429|timed? ?out|timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|TLS handshake|unexpected EOF|unexpected end of JSON input|connection reset|Bad Gateway|Service Unavailable|Gateway Timeout/i;
const API_BODY_FLAGS = new Set(["-f", "-F", "--field", "--raw-field", "--input"]);
const API_BODY_PREFIXES = ["--field=", "--raw-field=", "--input="];

interface GhOptions {
  readonly timeoutMs?: number;
  readonly maxAttempts?: number;
  readonly sleep?: (ms: number) => void;
}

interface GhAsyncOptions {
  readonly timeoutMs?: number;
  readonly maxAttempts?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

function ghEnv(cwd?: string): NodeJS.ProcessEnv | undefined {
  if (cwd === undefined) return undefined;
  const env = gitEnvironment();
  delete env.GH_REPO;
  return env;
}

function ghError(args: string[], status: number | null, stderr: string, timedOut = false): Error {
  if (timedOut) return new Error(`gh ${args.slice(0, 2).join(" ")} timed out.`);
  // gh can quote the file it was setting from, so a failed set reports no output.
  const detail = args[1] === "set" ? `exit ${status}; output withheld because it can contain values` : stderr.trim();
  return new Error(`gh ${args.slice(0, 2).join(" ")} failed (${detail}).`);
}

function explicitMethod(args: string[]): string | undefined {
  for (let index = 1; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "-X" || arg === "--method") return args[index + 1];
    if (arg.startsWith("--method=")) return arg.slice("--method=".length);
    if (arg.startsWith("-X") && arg.length > 2) return arg.slice(2);
  }
  return undefined;
}

function isBodyArg(arg: string): boolean {
  if (API_BODY_FLAGS.has(arg) || API_BODY_PREFIXES.some(prefix => arg.startsWith(prefix))) return true;
  return arg.length > 2 && (arg.startsWith("-f") || arg.startsWith("-F"));
}

function hasApiBody(args: string[]): boolean {
  return args.slice(1).some(isBodyArg);
}

function isReadOnlyApi(args: string[]): boolean {
  if (args[1] === "graphql") {
    return !args.some(arg => arg === "--input" || arg.startsWith("--input=") || /(?:^|=)query=@/i.test(arg) || /\bmutation\b/i.test(arg));
  }
  const method = explicitMethod(args);
  if (method !== undefined) return method.toUpperCase() === "GET";
  return !hasApiBody(args);
}

function isReadOnlyGh(args: string[]): boolean {
  const [command, sub] = args;
  if (command === "api") return isReadOnlyApi(args);
  if (command === "repo") return sub === "view" || sub === "list";
  if (command === "secret" || command === "variable") return sub === "list";
  return false;
}

function shouldRetry(args: string[], error: unknown, attempt: number, maxAttempts: number): boolean {
  if (attempt >= maxAttempts || !isReadOnlyGh(args)) return false;
  return TRANSIENT_ERROR.test(error instanceof Error ? error.message : String(error));
}

function unwrapGhResult(args: string[], result: { status: number | null; stdout: string; stderr: string; error?: Error | undefined }): string {
  if (result.error) {
    if ((result.error as NodeJS.ErrnoException).code === "ETIMEDOUT") throw ghError(args, result.status, result.stderr, true);
    throw new Error(`Could not run gh: ${result.error.message}`);
  }
  if (result.status !== 0) throw ghError(args, result.status, result.stderr);
  return result.stdout;
}

function runGhOnce(args: string[], cwd: string | undefined, timeoutMs: number): string {
  const result = spawnSync("gh", args, { cwd, env: ghEnv(cwd), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs });
  return unwrapGhResult(args, result);
}

async function runGhAsyncOnce(args: string[], cwd: string | undefined, timeoutMs: number): Promise<string> {
  const env = ghEnv(cwd) ?? process.env;
  const result = await execAsync("gh", args, { cwd, env, timeout: timeoutMs });
  return unwrapGhResult(args, result);
}

function defaultTimeoutMs(args: string[]): number {
  return isReadOnlyGh(args) ? READ_TIMEOUT_MS : MUTATION_TIMEOUT_MS;
}

/** Run gh without a terminal, retrying transient errors on read-only commands. */
export function runGh(args: string[], cwd?: string, options?: GhOptions): string {
  const timeoutMs = options?.timeoutMs ?? defaultTimeoutMs(args);
  const maxAttempts = options?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const sleep = options?.sleep ?? Bun.sleepSync;
  for (let attempt = 1; ; attempt++) {
    try {
      return runGhOnce(args, cwd, timeoutMs);
    } catch (error) {
      if (!shouldRetry(args, error, attempt, maxAttempts)) throw error;
      sleep(RETRY_BASE_MS * attempt);
    }
  }
}

/** Async variant of runGh, used for concurrent GitHub API reads across checkouts. */
export async function runGhAsync(args: string[], cwd?: string, options?: GhAsyncOptions): Promise<string> {
  const timeoutMs = options?.timeoutMs ?? defaultTimeoutMs(args);
  const maxAttempts = options?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const sleep = options?.sleep ?? ((ms: number) => Bun.sleep(ms));
  for (let attempt = 1; ; attempt++) {
    try {
      return await runGhAsyncOnce(args, cwd, timeoutMs);
    } catch (error) {
      if (!shouldRetry(args, error, attempt, maxAttempts)) throw error;
      await sleep(RETRY_BASE_MS * attempt);
    }
  }
}
