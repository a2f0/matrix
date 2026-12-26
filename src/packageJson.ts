/** Reading JSON objects, such as package.json and agent-tool.json, without trusting their shape. */

export const AGENT_TOOL = "@a2f0/agent-tool";

/** Orders two `major.minor.patch` versions, negative when `left` is older. */
export function compareVersions(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < 3; index++) if (a[index] !== b[index]) return a[index]! - b[index]!;
  return 0;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The value when it is a plain JSON object, else undefined. */
export function object(value: unknown): Record<string, unknown> | undefined {
  return isObject(value) ? value : undefined;
}

/** The object entries of a list; anything else gives none. */
export function records(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.map(object).filter(entry => entry !== undefined);
}

/** Parse JSON source that should hold an object; missing, malformed, or other JSON gives undefined. */
export function parseObject(source: string | undefined): Record<string, unknown> | undefined {
  if (source === undefined) return undefined;
  try {
    return object(JSON.parse(source));
  } catch {
    return undefined;
  }
}

/** The version range a package manifest declares for `name`, from devDependencies or dependencies. */
export function dependency(manifest: Record<string, unknown> | undefined, name: string): string | undefined {
  for (const field of ["devDependencies", "dependencies"]) {
    const version = object(manifest?.[field])?.[name];
    if (typeof version === "string") return version;
  }
  return undefined;
}

/** Workspace glob patterns declared in a root `package.json`'s `workspaces` field (array or `{ packages }`). */
export function workspacePatterns(manifest: Record<string, unknown> | undefined): string[] {
  const declared = manifest?.workspaces;
  const listed: unknown = Array.isArray(declared) ? declared : object(declared)?.packages;
  return Array.isArray(listed) ? listed.filter((item): item is string => typeof item === "string") : [];
}

/** Resolve a Bun `catalog:` or `catalog:<name>` specifier against root `catalog`/`catalogs` (or `workspaces.catalog*`). */
export function resolveCatalogSpec(root: Record<string, unknown> | undefined, spec: string, pkgName: string): string {
  if (!spec.startsWith("catalog:")) return spec;
  const catalogName = spec.slice("catalog:".length);
  const catalogs = object(root?.catalogs) ?? object(object(root?.workspaces)?.catalogs);
  const catalog = catalogName === "" ? (object(root?.catalog) ?? object(object(root?.workspaces)?.catalog)) : object(catalogs?.[catalogName]);
  const resolved = catalog?.[pkgName];
  return typeof resolved === "string" ? resolved : spec;
}

/** Unwrap an `npm:<target>@<range>` alias specifier into its target package name, version range, and alias flag. */
export function unwrapNpmAlias(pkgName: string, spec: string): { readonly name: string; readonly spec: string; readonly alias: boolean } {
  if (!spec.startsWith("npm:")) return { name: pkgName, spec, alias: false };
  const target = spec.slice(4);
  const at = target.indexOf("@", 1);
  return at <= 0 ? { name: target, spec: "*", alias: true } : { name: target.slice(0, at), spec: target.slice(at + 1), alias: true };
}
