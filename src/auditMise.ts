import type { Checkout } from "./auditCheckout";
import { compareVersions, object } from "./packageJson";

/** The lockfile format matrix standardizes on, and the oldest mise release that reads it. */
export const MISE_LOCK_FORMAT = 4;
export const MINIMUM_MISE = "2026.11.1";

const MISE_ACTION = /^jdx\/mise-action@/;
const EXACT_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+$/;

/** Parse TOML that should hold a table; missing or malformed TOML gives undefined. */
export function parseToml(source: string | undefined): Record<string, unknown> | undefined {
  if (source === undefined) return undefined;
  try {
    return object(Bun.TOML.parse(source));
  } catch {
    return undefined;
  }
}

/** The `version` input of every jdx/mise-action step in a parsed workflow or composite action. */
function miseActionVersions(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(miseActionVersions);
  const record = object(node);
  if (!record) return [];
  const version = typeof record.uses === "string" && MISE_ACTION.test(record.uses) ? object(record.with)?.version : undefined;
  return [...(version === undefined ? [] : [String(version)]), ...Object.values(record).flatMap(miseActionVersions)];
}

/** What keeps the root mise config's tools from installing out of a current-format lockfile. */
export function miseLockProblems(checkout: Checkout, config: string, tools: string[]): string[] {
  if (checkout.tracked("mise.lock").length === 0) return [`no tracked mise.lock beside ${config}; run mise lock`];
  const lock = parseToml(checkout.read("mise.lock"));
  if (!lock) return ["mise.lock is missing from the working tree or is not valid TOML"];
  const found: string[] = [];
  const format = lock.lockfile_version;
  if (typeof format !== "number" || format < MISE_LOCK_FORMAT)
    found.push(`mise.lock is ${typeof format === "number" ? `format ${format}` : "unversioned"}, not format ${MISE_LOCK_FORMAT}`);
  const locked = object(lock.tools) ?? {};
  const unlocked = tools.filter(tool => !(tool in locked));
  if (unlocked.length > 0) found.push(`mise.lock has no entry for ${unlocked.join(", ")}; run mise lock`);
  return found;
}

/** Workflows and composite actions that pin a jdx/mise-action `version` too old to read the lockfile format. */
export function ciMiseProblems(checkout: Checkout): string[] {
  const files = checkout.tracked(
    ".github/workflows/*.yml",
    ".github/workflows/*.yaml",
    ":(glob).github/actions/**/action.yml",
    ":(glob).github/actions/**/action.yaml",
  );
  return files.flatMap(file => {
    let parsed: unknown;
    try {
      parsed = Bun.YAML.parse(checkout.read(file) ?? "");
    } catch {
      return [];
    }
    const old = new Set(
      miseActionVersions(parsed)
        .map(version => version.replace(/^v/, ""))
        .filter(version => EXACT_VERSION.test(version) && compareVersions(version, MINIMUM_MISE) < 0),
    );
    return [...old].map(version => `${file} pins mise ${version}, older than ${MINIMUM_MISE}, which reads format ${MISE_LOCK_FORMAT}`);
  });
}
