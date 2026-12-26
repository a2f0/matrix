import { existsSync, lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { git } from "./git";
import { object, parseObject } from "./packageJson";

/** One checkout as audit rules see it: its files, tracked paths, and manifests. */
export interface Checkout {
  readonly repo: string;
  readonly directory: string;
  /** The branch the checkout's repository merges into. */
  readonly defaultBranch: string;
  read(file: string): string | undefined;
  exists(file: string): boolean;
  tracked(...pathspecs: string[]): string[];
  readonly packageJson?: Record<string, unknown>;
  /** The root package.json's scripts; empty without one. */
  readonly scripts: Record<string, unknown>;
  readonly agentToolJson?: Record<string, unknown>;
}

function isFile(file: string): boolean {
  try {
    return lstatSync(file).isFile();
  } catch {
    return false;
  }
}

interface ParsedPathspec {
  readonly exclude: boolean;
  readonly match: (file: string) => boolean;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function doubleStarToken(pattern: string, index: number): { fragment: string; advance: number } | undefined {
  if (pattern.startsWith("**/", index)) return { fragment: "(?:.*/)?", advance: 3 };
  if (pattern.startsWith("/**", index) && index + 3 === pattern.length) return { fragment: "/.*", advance: 3 };
  if (pattern.startsWith("**", index)) return { fragment: ".*", advance: 2 };
  return undefined;
}

function globToken(pattern: string, index: number, pathname: boolean): { fragment: string; advance: number } {
  const star = pathname ? doubleStarToken(pattern, index) : undefined;
  if (star) return star;
  const ch = pattern[index]!;
  if (ch === "*") return { fragment: pathname ? "[^/]*" : ".*", advance: 1 };
  if (ch === "?") return { fragment: pathname ? "[^/]" : ".", advance: 1 };
  return { fragment: escapeRegex(ch), advance: 1 };
}

/** Compile a Git `:(glob)` or default wildcard pattern into a RegExp. */
function globRegExp(pattern: string, pathname: boolean, icase: boolean): RegExp {
  let regex = "^";
  for (let index = 0; index < pattern.length; ) {
    const token = globToken(pattern, index, pathname);
    regex += token.fragment;
    index += token.advance;
  }
  regex += "$";
  return new RegExp(regex, icase ? "i" : "");
}

interface PathspecMagic {
  readonly exclude: boolean;
  readonly literal: boolean;
  readonly glob: boolean;
  readonly icase: boolean;
  readonly pattern: string;
}

const SUPPORTED_MAGIC = new Set(["exclude", "literal", "glob", "icase"]);

function parseMagic(spec: string): PathspecMagic | undefined {
  if (!spec.startsWith(":")) return { exclude: false, literal: false, glob: false, icase: false, pattern: spec };
  if (!spec.startsWith(":(")) return undefined;
  const close = spec.indexOf(")");
  if (close === -1) return undefined;
  const tokens = spec.slice(2, close).split(",");
  if (tokens.some(token => !SUPPORTED_MAGIC.has(token))) return undefined;
  const set = new Set(tokens);
  return {
    exclude: set.has("exclude"),
    literal: set.has("literal"),
    glob: set.has("glob"),
    icase: set.has("icase"),
    pattern: spec.slice(close + 1),
  };
}

function prefixMatcher(pattern: string, icase: boolean): (file: string) => boolean {
  const normalized = pattern.replace(/\/+$/, "");
  if (normalized === "") return () => true;
  const target = icase ? normalized.toLowerCase() : normalized;
  const prefix = `${target}/`;
  return file => {
    const candidate = icase ? file.toLowerCase() : file;
    return candidate === target || candidate.startsWith(prefix);
  };
}

/** Relative dot segments (`.`, `..`, `./foo`, `a/./b`) delegate to Git for exact pathspec normalization. */
const RELATIVE_SEGMENT = /(?:^|\/)\.\.?(?:\/|$)/;
// In Git :(glob), ** not occupying a full path segment (such as a**b or foo**/bar) behaves like *; delegate to Git.
const PARTIAL_DOUBLE_STAR = /(?:[^/]\*\*|\*\*[^/])/;

/**
 * Parse a Git pathspec into an in-memory predicate over tracked paths, or
 * undefined when it uses syntax we delegate back to `git ls-files`.
 */
function parsePathspec(spec: string): ParsedPathspec | undefined {
  const magic = parseMagic(spec);
  if (!magic) return undefined;
  const { exclude, literal, glob, icase, pattern } = magic;
  if (RELATIVE_SEGMENT.test(pattern)) return undefined;
  if (!literal && /[[\\]/.test(pattern)) return undefined;
  if (glob && PARTIAL_DOUBLE_STAR.test(pattern)) return undefined;
  if (literal || !/[*?]/.test(pattern)) return { exclude, match: prefixMatcher(pattern, icase) };
  const regex = globRegExp(pattern, glob, icase);
  return { exclude, match: file => regex.test(file) };
}

export function openCheckout(repo: string, directory: string, defaultBranch = "main"): Checkout {
  const contents = new Map<string, string | undefined>();
  const presence = new Map<string, boolean>();
  let allTracked: string[] | undefined;

  const lsFiles = (pathspecs: string[]): string[] => {
    const result = git(directory, ["ls-files", "-z", "--", ...pathspecs]);
    if (result.status !== 0) throw new Error(`git ls-files failed in ${repo}: ${result.stderr}`);
    return result.stdout.split("\0").filter(Boolean);
  };

  const read = (file: string): string | undefined => {
    if (contents.has(file)) return contents.get(file);
    const full = path.join(directory, file);
    const value = isFile(full) ? readFileSync(full, "utf8") : undefined;
    contents.set(file, value);
    return value;
  };

  const exists = (file: string): boolean => {
    const cached = presence.get(file);
    if (cached !== undefined) return cached;
    const found = existsSync(path.join(directory, file));
    presence.set(file, found);
    return found;
  };

  const tracked = (...pathspecs: string[]): string[] => {
    const parsed = pathspecs.map(parsePathspec);
    if (parsed.some(entry => entry === undefined)) return lsFiles(pathspecs);
    allTracked ??= lsFiles([]);
    if (parsed.length === 0) return [...allTracked];
    const specs = parsed as ParsedPathspec[];
    const positive = specs.filter(spec => !spec.exclude);
    const negative = specs.filter(spec => spec.exclude);
    return allTracked.filter(file => (positive.length === 0 || positive.some(spec => spec.match(file))) && !negative.some(spec => spec.match(file)));
  };

  const packageJson = parseObject(read("package.json"));
  return {
    repo,
    directory,
    defaultBranch,
    read,
    exists,
    tracked,
    packageJson,
    scripts: object(packageJson?.scripts) ?? {},
    agentToolJson: parseObject(read("agent-tool.json")),
  };
}

/** Test files by name. */
export const TEST_FILE = /\.(test|spec)\.[cm]?[jt]s$/;
/** Test files, and anything under a test or fixture directory. */
export const TEST_PATH = new RegExp(String.raw`(^|\/)(tests?|__tests__|fixtures?)\/|` + TEST_FILE.source);

/** Pathspecs for TypeScript and JavaScript sources under a glob prefix such as `**\/`. */
export function sourceGlobs(prefix: string): string[] {
  return ["ts", "mts", "js", "mjs"].map(extension => `:(glob)${prefix}*.${extension}`);
}

/** The text of each tracked GitHub Actions workflow. */
export function workflows(checkout: Checkout): string[] {
  return checkout.tracked(".github/workflows/*.yml", ".github/workflows/*.yaml").map(file => checkout.read(file) ?? "");
}

/** Pathspecs that exclude agent-tool's managed skills, and any other paths given, from a search. */
export function excludeManaged(checkout: Checkout, others: string[] = []): string[] {
  const managed = Object.keys(object(parseObject(checkout.read(".agent-tool-skills.json"))?.files) ?? {});
  return [...managed, ...others].map(file => `:(exclude,literal)${file}`);
}
