import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { object, parseObject } from "./packageJson";
import { errorMessage } from "./text";

const MAX_REPORTED_STALE = 20;
const NON_REGISTRY_RANGE = /^(?:workspace|file|link|portal):/i;
const SEMVER_START = /^\d+\.\d+\.\d+/;

interface StalePackage {
  readonly package: string;
  readonly workspace?: string;
  readonly locked: string;
  readonly installed: string | null;
}

/** Whether `node_modules` matches every direct and workspace registry dependency in `bun.lock`. */
export interface LockfileInstall {
  readonly lockfile: "bun.lock";
  readonly current: boolean;
  /** Up to 20 missing or mismatched direct/workspace packages, sorted by workspace then package name. */
  readonly stale: StalePackage[];
  /** Total missing or mismatched direct/workspace packages. */
  readonly staleCount: number;
  readonly error?: string;
}

interface ResolvedTarget {
  readonly name: string;
  readonly version: string;
}

/** Parse `<name>@<version>` from a bun.lock `packages` tuple's first element, or undefined for non-registry specs. */
function parseResolvedSpec(spec: string): ResolvedTarget | undefined {
  const at = spec.lastIndexOf("@");
  if (at <= 0) return undefined;
  const name = spec.slice(0, at);
  const version = spec.slice(at + 1);
  if (/[:/]/.test(version) || !SEMVER_START.test(version)) return undefined;
  return { name, version };
}

function normalizeVersion(version: string): string {
  return version.replace(/^v(?=\d)/, "");
}

function readManifestTarget(manifest: string, depName: string): ResolvedTarget | undefined {
  const parsed = parseObject(readSafe(manifest));
  if (typeof parsed?.version !== "string") return undefined;
  const name = typeof parsed.name === "string" ? parsed.name : depName;
  return { name, version: normalizeVersion(parsed.version) };
}

function searchRoots(root: string, workspaceRel: string): string[] {
  const boundary = path.resolve(root);
  const start = workspaceRel ? path.resolve(boundary, workspaceRel) : boundary;
  if (start !== boundary && !start.startsWith(`${boundary}${path.sep}`)) return [];
  const dirs: string[] = [];
  for (let current = start; ; current = path.dirname(current)) {
    dirs.push(current);
    if (current === boundary) break;
  }
  return dirs;
}

function readInstalled(root: string, workspaceRel: string, depName: string): ResolvedTarget | undefined {
  for (const dir of searchRoots(root, workspaceRel)) {
    const manifest = path.join(dir, "node_modules", depName, "package.json");
    if (existsSync(manifest)) return readManifestTarget(manifest, depName);
  }
  return undefined;
}

function readSafe(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function lookupLocked(packages: Record<string, unknown>, wsName: string | undefined, wsRel: string, depName: string): ResolvedTarget | undefined {
  const keys = [...(wsName ? [`${wsName}/${depName}`] : []), ...(wsRel ? [`${wsRel}/${depName}`] : []), depName];
  for (const key of keys) {
    const entry = packages[key];
    if (Array.isArray(entry) && typeof entry[0] === "string") return parseResolvedSpec(entry[0]);
  }
  return undefined;
}

function workspaceDeps(workspace: Record<string, unknown>): Array<[string, string]> {
  const seen = new Set<string>();
  const deps: Array<[string, string]> = [];
  for (const section of ["dependencies", "devDependencies"]) {
    for (const [name, range] of Object.entries(object(workspace[section]) ?? {})) {
      if (seen.has(name) || typeof range !== "string" || NON_REGISTRY_RANGE.test(range)) continue;
      seen.add(name);
      deps.push([name, range]);
    }
  }
  return deps;
}

function formatMismatch(expected: ResolvedTarget, installed: ResolvedTarget | undefined): { locked: string; installed: string | null } | undefined {
  if (!installed) return { locked: expected.version, installed: null };
  if (installed.name === expected.name && installed.version === expected.version) return undefined;
  if (installed.name !== expected.name) {
    return { locked: `${expected.name}@${expected.version}`, installed: `${installed.name}@${installed.version}` };
  }
  return { locked: expected.version, installed: installed.version };
}

function staleInWorkspace(directory: string, wsRel: string, workspace: Record<string, unknown>, packages: Record<string, unknown>): StalePackage[] {
  const wsName = typeof workspace.name === "string" ? workspace.name : undefined;
  const stale: StalePackage[] = [];
  for (const [depName] of workspaceDeps(workspace)) {
    const expected = lookupLocked(packages, wsName, wsRel, depName);
    if (!expected) continue;
    const mismatch = formatMismatch(expected, readInstalled(directory, wsRel, depName));
    if (!mismatch) continue;
    stale.push({
      package: depName,
      ...(wsRel && { workspace: wsRel }),
      locked: mismatch.locked,
      installed: mismatch.installed,
    });
  }
  return stale;
}

function compareStale(left: StalePackage, right: StalePackage): number {
  return (left.workspace ?? "").localeCompare(right.workspace ?? "") || left.package.localeCompare(right.package);
}

/**
 * Compare every direct and workspace registry dependency locked in `bun.lock`
 * against the installed `node_modules` tree. Returns undefined when the
 * directory has no `bun.lock`.
 */
export function lockfileInstall(directory: string): LockfileInstall | undefined {
  const lockPath = path.join(directory, "bun.lock");
  if (!existsSync(lockPath)) return undefined;
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = object(Bun.JSONC.parse(readFileSync(lockPath, "utf8")));
  } catch (error) {
    return { lockfile: "bun.lock", current: false, stale: [], staleCount: 0, error: `could not parse bun.lock: ${errorMessage(error)}` };
  }
  const workspaces = object(parsed?.workspaces);
  const packages = object(parsed?.packages);
  if (!workspaces || !packages) {
    return { lockfile: "bun.lock", current: false, stale: [], staleCount: 0, error: "bun.lock is missing workspaces or packages" };
  }
  const stale: StalePackage[] = [];
  for (const [wsRel, value] of Object.entries(workspaces)) {
    const workspace = object(value);
    if (workspace) stale.push(...staleInWorkspace(directory, wsRel, workspace, packages));
  }
  stale.sort(compareStale);
  return {
    lockfile: "bun.lock",
    current: stale.length === 0,
    stale: stale.slice(0, MAX_REPORTED_STALE),
    staleCount: stale.length,
  };
}
