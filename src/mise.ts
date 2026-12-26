import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { object } from "./packageJson";

/** A pinned tool entry from `.mise.toml` or `mise.toml` and its resolved local bin directory. */
export interface PinnedMiseTool {
  readonly tool: string;
  readonly version: string;
  readonly binDir: string | null;
}

function readSafe(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function isDir(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function isExecutableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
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

function miseInstallsRoot(env: NodeJS.ProcessEnv = process.env, home?: string): string {
  const miseData = env.MISE_DATA_DIR?.trim();
  if (miseData) return path.join(path.resolve(miseData), "installs");
  const xdg = env.XDG_DATA_HOME?.trim();
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(home ?? (env.HOME || homedir()), ".local", "share");
  return path.join(base, "mise", "installs");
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

function nestedBinDirs(installRoot: string): string[] {
  const childBins: string[] = [];
  const childExecDirs: string[] = [];
  for (const name of readdirSync(installRoot).sort()) {
    const child = path.join(installRoot, name);
    if (!isDir(child)) continue;
    const nested = path.join(child, "bin");
    if (isDir(nested)) childBins.push(nested);
    else if (dirHasExecutable(child)) childExecDirs.push(child);
  }
  return childBins.length > 0 ? childBins : childExecDirs;
}

function versionBinDirs(installRoot: string): string[] {
  if (!isDir(installRoot)) return [];
  const directBin = path.join(installRoot, "bin");
  if (isDir(directBin)) return [directBin];
  if (dirHasExecutable(installRoot)) return [installRoot];
  return nestedBinDirs(installRoot);
}

/**
 * Resolve local bin directory(ies) for a single mise tool/version under `installsRoot`.
 * With `fallbackToRoot: true`, falls back to the first existing version directory when
 * none of the candidate directories contains a `bin/` subdirectory or executable file.
 */
export function resolveMiseBinDirs(tool: string, version: string, installsRoot: string, options: { fallbackToRoot?: boolean } = {}): string[] {
  const candidates = miseToolDirNames(tool).map(dirName => path.join(installsRoot, dirName, version));
  for (const candidate of candidates) {
    const dirs = versionBinDirs(candidate);
    if (dirs.length > 0) return dirs;
  }
  if (options.fallbackToRoot) {
    const existing = candidates.find(isDir);
    if (existing) return [existing];
  }
  return [];
}

function parseToolVersions(value: unknown): string[] {
  if (typeof value === "string") return value.trim() ? [value.trim()] : [];
  if (Array.isArray(value)) return value.flatMap(parseToolVersions);
  const table = object(value);
  return typeof table?.version === "string" && table.version.trim() ? [table.version.trim()] : [];
}

function findMiseConfigFile(directory: string): string | null {
  if (existsSync(path.join(directory, ".mise.toml"))) return ".mise.toml";
  return existsSync(path.join(directory, "mise.toml")) ? "mise.toml" : null;
}

function parseMiseToolsTable(toolsTable: Record<string, unknown>, installsRoot: string): PinnedMiseTool[] {
  const tools: PinnedMiseTool[] = [];
  for (const [tool, value] of Object.entries(toolsTable)) {
    for (const version of parseToolVersions(value)) {
      tools.push({ tool, version, binDir: resolveMiseBinDirs(tool, version, installsRoot)[0] ?? null });
    }
  }
  return tools;
}

/**
 * Parse pinned `[tools]` from `<directory>/.mise.toml` (falling back to `mise.toml`)
 * and resolve each tool's local install directory on disk without ever running `mise trust`.
 */
export function readMiseTools(
  directory: string,
  env: NodeJS.ProcessEnv = process.env,
  home?: string,
): { configFile: string | null; installsRoot: string; tools: PinnedMiseTool[]; errors: string[] } {
  const installsRoot = miseInstallsRoot(env, home);
  const file = findMiseConfigFile(directory);
  if (!file) return { configFile: null, installsRoot, tools: [], errors: [] };
  const raw = readSafe(path.join(directory, file));
  if (raw === undefined) return { configFile: file, installsRoot, tools: [], errors: [`${file} (unreadable)`] };
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = object(Bun.TOML.parse(raw));
  } catch {
    return { configFile: file, installsRoot, tools: [], errors: [`${file} (invalid TOML)`] };
  }
  const toolsTable = object(parsed?.tools);
  return { configFile: file, installsRoot, tools: toolsTable ? parseMiseToolsTable(toolsTable, installsRoot) : [], errors: [] };
}

/** Read pinned Rust toolchain from `rust-toolchain.toml`, falling back to `.mise.toml`'s `rust` tool pin. */
export function readRustToolchain(directory: string, tools: readonly PinnedMiseTool[]): string | undefined {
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
