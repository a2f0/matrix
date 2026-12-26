import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { repoName } from "../../../src/manifest";
import { REPOSITORY } from "./closedSchema";

const ROOT = path.resolve(import.meta.dir, "../../..");

/** The shared artifacts folder: `$MATRIX_ARTIFACTS_DIR`, or `../matrix-artifacts` beside the workspace. */
export function artifactsRoot(env: NodeJS.ProcessEnv = process.env, root: string = ROOT): string {
  const configured = env.MATRIX_ARTIFACTS_DIR?.trim();
  return configured ? path.resolve(configured) : path.resolve(root, "..", "matrix-artifacts");
}

/** Validate a `--repo` CLI/option value against `owner/name` (rejecting dot-only segments). */
export function parseRepoArg(repo: string | undefined, fallback: string): string {
  const value = repo ?? fallback;
  if (!REPOSITORY.test(value)) throw new Error(`--repo must be owner/name, not '${value}'.`);
  return value;
}

function readNamespaceOwner(namespaceDir: string): string | null {
  const meta = path.join(namespaceDir, "repository.json");
  if (!existsSync(meta)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(meta, "utf8"));
  } catch (error) {
    throw new Error(`Invalid '${meta}': ${error instanceof Error ? error.message : String(error)}; fix it or pass --out explicitly.`);
  }
  const repo = typeof parsed === "object" && parsed !== null ? (parsed as { repo?: unknown }).repo : undefined;
  if (typeof repo !== "string" || !REPOSITORY.test(repo)) {
    throw new Error(`Invalid '${meta}': missing valid 'repo' field; fix it or pass --out explicitly.`);
  }
  return repo;
}

/**
 * Resolve the default `<artifactsRoot>/<name>/<file>` path for a repository.
 * Refuses repositories outside `defaultOwner` (case-sensitive, matching
 * canonical GitHub `owner/name` keys) or a namespace reserved by a different
 * `owner/name` in `repository.json`; callers pass `--out` explicitly instead.
 */
export function defaultRepoArtifactPath(env: NodeJS.ProcessEnv, repo: string, file: string, defaultOwner = "a2f0"): string {
  const valid = parseRepoArg(repo, repo);
  const owner = valid.slice(0, valid.indexOf("/"));
  if (owner !== defaultOwner) {
    throw new Error(`--out is required for repositories outside '${defaultOwner}/' (got '${valid}').`);
  }
  const namespaceDir = path.join(artifactsRoot(env), repoName(valid));
  const existingOwner = readNamespaceOwner(namespaceDir);
  if (existingOwner && existingOwner !== valid) {
    throw new Error(`Artifacts namespace '${namespaceDir}' belongs to '${existingOwner}', not '${valid}'; pass --out explicitly.`);
  }
  return path.join(namespaceDir, file);
}

/** Replace `targetPath` whole, so a reader never sees a partial file and a failed run keeps the previous one. */
export function writeFileAtomic(targetPath: string, content: string, mode?: number): void {
  mkdirSync(path.dirname(targetPath), { recursive: true });
  const temp = `${targetPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, content, { encoding: "utf8", flag: "wx", ...(mode === undefined ? {} : { mode }) });
    renameSync(temp, targetPath);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** The Monday (UTC) that starts the ISO week holding `date` (YYYY-MM-DD). */
export function weekStart(date: string): string {
  const day = new Date(`${date}T00:00:00Z`);
  const offset = (day.getUTCDay() + 6) % 7;
  day.setUTCDate(day.getUTCDate() - offset);
  return day.toISOString().slice(0, 10);
}

/** Group items by a key, keeping keys in ascending order. */
export function groupSorted<T>(items: readonly T[], keyOf: (item: T) => string): Array<[string, T[]]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

/** A ratio rounded to four decimals, or null when the denominator is zero. */
export function rate(part: number, whole: number): number | null {
  return whole === 0 ? null : Math.round((part / whole) * 10_000) / 10_000;
}

/** Run an async report CLI entrypoint, writing any thrown error message to stderr and returning exit code 1. */
export async function runReportCli(inner: () => Promise<number>): Promise<number> {
  try {
    return await inner();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
