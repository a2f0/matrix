import { spawnSync } from "node:child_process";
import { execAsync } from "./async";
import { gitEnvironment } from "./git";

/** Runs gh with arguments and returns its stdout; tests replace it. */
export type Gh = (args: string[]) => string;

/** Async variant of Gh. */
export type GhAsync = (args: string[]) => Promise<string>;

function ghEnv(cwd?: string): NodeJS.ProcessEnv | undefined {
  if (cwd === undefined) return undefined;
  const env = gitEnvironment();
  delete env.GH_REPO;
  return env;
}

function ghError(args: string[], status: number | null, stderr: string): Error {
  // gh can quote the file it was setting from, so a failed set reports no output.
  const detail = args[1] === "set" ? `exit ${status}; output withheld because it can contain values` : stderr.trim();
  return new Error(`gh ${args.slice(0, 2).join(" ")} failed (${detail}).`);
}

/** Run gh without a terminal, throwing on failure. */
export function runGh(args: string[], cwd?: string): string {
  const result = spawnSync("gh", args, { cwd, env: ghEnv(cwd), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.error) throw new Error(`Could not run gh: ${result.error.message}`);
  if (result.status !== 0) throw ghError(args, result.status, result.stderr);
  return result.stdout;
}

/** Async variant of runGh, used for concurrent GitHub API reads across checkouts. */
export async function runGhAsync(args: string[], cwd?: string): Promise<string> {
  const result = await execAsync("gh", args, { cwd, env: ghEnv(cwd) });
  if (result.error) throw new Error(`Could not run gh: ${result.error.message}`);
  if (result.status !== 0) throw ghError(args, result.status, result.stderr);
  return result.stdout;
}
