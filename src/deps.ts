import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { git } from "./git";
import { checkoutPath } from "./manifest";
import { object, parseObject } from "./packageJson";

const EXACT_SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const NON_REGISTRY_SPEC = /^(?:workspace|file|link|portal|catalog|git|git\+[a-z]+|https?|github|gitlab|bitbucket|ssh):/i;
const GITHUB_SHA_SPEC =
  /^(?:github:|git\+ssh:\/\/git@github\.com\/|git\+https:\/\/github\.com\/|https:\/\/github\.com\/)?([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)(?:\.git)?#([0-9a-f]{7,40})$/i;
const DEP_SECTIONS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;

interface InternalProducer {
  readonly repo: string;
  readonly package: string;
  readonly version: string;
  readonly manifest: string;
  readonly head: string | null;
  readonly consumers: string[];
}

export interface InternalDepEdge {
  readonly producer: string;
  readonly consumer: string;
  readonly package: string;
  readonly manifest: string;
  readonly spec: string;
  readonly kind: "npm" | "git";
  readonly current: string;
  readonly pinned: string;
  readonly stale: boolean;
  readonly commitsBehind?: number | null;
}

export interface DepsReport {
  readonly producers: InternalProducer[];
  readonly edges: InternalDepEdge[];
  readonly staleEdges: InternalDepEdge[];
  /** Topological shipping order over present selected managed repositories (producers before consumers). */
  readonly waves: string[][];
  /** Repositories that belong to a dependency cycle. */
  readonly cycles: string[];
  /** Acyclic repositories blocked downstream of a dependency cycle. */
  readonly blockedByCycles: string[];
  /** Selected repositories whose checkout directory is missing locally. */
  readonly missing: string[];
}

interface PackageRecord {
  readonly manifest: string;
  readonly data: Record<string, unknown>;
}

function readJsonObject(file: string): Record<string, unknown> | undefined {
  if (!existsSync(file)) return undefined;
  try {
    return parseObject(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

function workspacePatterns(rootPkg: Record<string, unknown>): string[] {
  const raw = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : object(rootPkg.workspaces)?.packages;
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];
}

function scanPatternManifests(directory: string, pattern: string, excluded: readonly Bun.Glob[], seen: Set<string>, records: PackageRecord[]): void {
  const clean = pattern.replace(/\/+$/, "");
  for (const rel of new Bun.Glob(`${clean}/package.json`).scanSync({ cwd: directory })) {
    const normalized = rel.split(path.sep).join("/");
    if (seen.has(normalized) || normalized.includes("/node_modules/") || normalized.startsWith("node_modules/")) continue;
    if (excluded.some(glob => glob.match(path.posix.dirname(normalized)))) continue;
    const data = readJsonObject(path.join(directory, normalized));
    if (!data) continue;
    seen.add(normalized);
    records.push({ manifest: normalized, data });
  }
}

function collectManifests(directory: string): PackageRecord[] {
  const rootPkg = readJsonObject(path.join(directory, "package.json"));
  if (!rootPkg) return [];
  const records: PackageRecord[] = [{ manifest: "package.json", data: rootPkg }];
  const patterns = workspacePatterns(rootPkg);
  const excluded = patterns.filter(p => p.startsWith("!")).map(p => new Bun.Glob(p.slice(1).replace(/\/+$/, "")));
  const seen = new Set<string>(["package.json"]);
  for (const pattern of patterns.filter(p => !p.startsWith("!"))) {
    scanPatternManifests(directory, pattern, excluded, seen, records);
  }
  return records;
}

function resolveCatalog(rootPkg: Record<string, unknown>, spec: string, pkgName: string): string {
  if (!spec.startsWith("catalog:")) return spec;
  const catalogName = spec.slice("catalog:".length);
  const catalogs = object(rootPkg.catalogs) ?? object(object(rootPkg.workspaces)?.catalogs);
  const catalog = catalogName === "" ? (object(rootPkg.catalog) ?? object(object(rootPkg.workspaces)?.catalog)) : object(catalogs?.[catalogName]);
  const resolved = catalog?.[pkgName];
  return typeof resolved === "string" ? resolved : spec;
}

function repoHead(directory: string): string | null {
  if (!existsSync(path.join(directory, ".git"))) return null;
  const result = git(directory, ["rev-parse", "HEAD"]);
  return result.status === 0 ? result.stdout.trim() || null : null;
}

function commitsBehind(producerDir: string, pinnedSha: string, producerHead: string): number | null {
  if (producerHead.startsWith(pinnedSha)) return 0;
  const result = git(producerDir, ["rev-list", "--count", `${pinnedSha}..${producerHead}`]);
  if (result.status !== 0) return null;
  const count = Number(result.stdout.trim());
  return Number.isInteger(count) && count >= 0 ? count : null;
}

interface ProducerInfo {
  readonly repo: string;
  readonly directory: string;
  readonly pkgName: string;
  readonly version: string;
  readonly manifest: string;
  readonly head: string | null;
}

function registerPublishedPackages(
  repo: string,
  directory: string,
  head: string | null,
  manifests: readonly PackageRecord[],
  byPackage: Map<string, ProducerInfo>,
): void {
  for (const { manifest, data } of manifests) {
    if (data.private === true || typeof data.name !== "string" || typeof data.version !== "string") continue;
    if (!byPackage.has(data.name)) {
      byPackage.set(data.name, { repo, directory, pkgName: data.name, version: data.version, manifest, head });
    }
  }
}

function discoverProducers(
  root: string,
  allRepos: readonly string[],
): {
  byPackage: Map<string, ProducerInfo>;
  byRepoLower: Map<string, { repo: string; directory: string; head: string | null }>;
  manifestsByTarget: Map<string, PackageRecord[]>;
} {
  const byPackage = new Map<string, ProducerInfo>();
  const byRepoLower = new Map<string, { repo: string; directory: string; head: string | null }>();
  const manifestsByTarget = new Map<string, PackageRecord[]>();

  const rootManifests = collectManifests(root);
  if (rootManifests.length > 0) manifestsByTarget.set("workspace", rootManifests);

  for (const repo of allRepos) {
    const dir = checkoutPath(root, repo);
    if (!existsSync(dir)) continue;
    const head = repoHead(dir);
    byRepoLower.set(repo.toLowerCase(), { repo, directory: dir, head });
    const manifests = collectManifests(dir);
    if (manifests.length === 0) continue;
    manifestsByTarget.set(repo, manifests);
    registerPublishedPackages(repo, dir, head, manifests, byPackage);
  }
  return { byPackage, byRepoLower, manifestsByTarget };
}

function isNpmPinStale(spec: string, producerVersion: string): boolean {
  if (spec === producerVersion) return false;
  if (EXACT_SEMVER.test(spec) && EXACT_SEMVER.test(producerVersion)) {
    // Consumer pinned ahead of the local producer checkout is not behind.
    return Bun.semver.order(spec, producerVersion) < 0;
  }
  try {
    return !Bun.semver.satisfies(producerVersion, spec);
  } catch {
    return true;
  }
}

function unwrapNpmAlias(pkgName: string, spec: string): { pkgName: string; spec: string } {
  if (!spec.startsWith("npm:")) return { pkgName, spec };
  const target = spec.slice(4);
  const at = target.indexOf("@", 1);
  if (at <= 0) return { pkgName: target, spec: "*" };
  return { pkgName: target.slice(0, at), spec: target.slice(at + 1) };
}

function classifyEdge(
  consumer: string,
  manifest: string,
  pkgName: string,
  resolvedSpec: string,
  byPackage: ReadonlyMap<string, ProducerInfo>,
  byRepoLower: ReadonlyMap<string, { repo: string; directory: string; head: string | null }>,
): InternalDepEdge | undefined {
  const gitMatch = GITHUB_SHA_SPEC.exec(resolvedSpec);
  if (gitMatch) {
    const target = byRepoLower.get(gitMatch[1]!.toLowerCase());
    if (!target || target.repo === consumer || !target.head) return undefined;
    const pinnedSha = gitMatch[2]!.toLowerCase();
    const headLower = target.head.toLowerCase();
    const behind = commitsBehind(target.directory, pinnedSha, headLower);
    return {
      producer: target.repo,
      consumer,
      package: pkgName,
      manifest,
      spec: resolvedSpec,
      kind: "git",
      current: headLower,
      pinned: pinnedSha,
      // When the pinned commit is not in the local producer clone (commitsBehind === null),
      // do not mark stale so an unfetched producer never looks like a downgrade request.
      stale: behind !== null && behind > 0,
      commitsBehind: behind,
    };
  }
  if (NON_REGISTRY_SPEC.test(resolvedSpec) || resolvedSpec.includes("#") || /^[./]/.test(resolvedSpec) || /^[^@/]+\/[^@/]+$/.test(resolvedSpec)) {
    return undefined;
  }
  const target = unwrapNpmAlias(pkgName, resolvedSpec);
  const producer = byPackage.get(target.pkgName);
  if (!producer || producer.repo === consumer) return undefined;
  return {
    producer: producer.repo,
    consumer,
    package: target.pkgName,
    manifest,
    spec: resolvedSpec,
    kind: "npm",
    current: producer.version,
    pinned: target.spec,
    stale: isNpmPinStale(target.spec, producer.version),
  };
}

function collectManifestEdges(
  consumer: string,
  rootPkg: Record<string, unknown>,
  record: PackageRecord,
  byPackage: ReadonlyMap<string, ProducerInfo>,
  byRepoLower: ReadonlyMap<string, { repo: string; directory: string; head: string | null }>,
): InternalDepEdge[] {
  const edges: InternalDepEdge[] = [];
  const seen = new Set<string>();
  const entries = DEP_SECTIONS.flatMap(section => Object.entries(object(record.data[section]) ?? {}));
  for (const [pkgName, raw] of entries) {
    if (typeof raw !== "string" || seen.has(pkgName)) continue;
    const edge = classifyEdge(consumer, record.manifest, pkgName, resolveCatalog(rootPkg, raw, pkgName), byPackage, byRepoLower);
    if (!edge) continue;
    seen.add(pkgName);
    edges.push(edge);
  }
  return edges;
}

function collectConsumerEdges(
  consumer: string,
  manifests: readonly PackageRecord[],
  byPackage: ReadonlyMap<string, ProducerInfo>,
  byRepoLower: ReadonlyMap<string, { repo: string; directory: string; head: string | null }>,
): InternalDepEdge[] {
  if (manifests.length === 0) return [];
  const rootPkg = manifests[0]!.data;
  return manifests.flatMap(record => collectManifestEdges(consumer, rootPkg, record, byPackage, byRepoLower));
}

function buildAdjacency(nodes: readonly string[], edges: readonly InternalDepEdge[]): { inDegree: Map<string, number>; outgoing: Map<string, Set<string>> } {
  const included = new Set(nodes);
  const inDegree = new Map<string, number>(nodes.map(node => [node, 0]));
  const outgoing = new Map<string, Set<string>>(nodes.map(node => [node, new Set()]));
  for (const edge of edges) {
    if (!included.has(edge.producer) || !included.has(edge.consumer) || edge.producer === edge.consumer) continue;
    const targets = outgoing.get(edge.producer)!;
    if (targets.has(edge.consumer)) continue;
    targets.add(edge.consumer);
    inDegree.set(edge.consumer, (inDegree.get(edge.consumer) ?? 0) + 1);
  }
  return { inDegree, outgoing };
}

function neighborsIn(node: string, allowed: ReadonlySet<string>, outgoing: ReadonlyMap<string, Set<string>>): string[] {
  return [...(outgoing.get(node) ?? [])].filter(next => allowed.has(next));
}

function canReachSelf(start: string, allowed: ReadonlySet<string>, outgoing: ReadonlyMap<string, Set<string>>): boolean {
  const visited = new Set<string>();
  const queue = neighborsIn(start, allowed, outgoing);
  while (queue.length > 0) {
    const node = queue.shift()!;
    if (node === start) return true;
    if (visited.has(node)) continue;
    visited.add(node);
    queue.push(...neighborsIn(node, allowed, outgoing).filter(next => !visited.has(next)));
  }
  return false;
}

function computeWaves(nodes: readonly string[], edges: readonly InternalDepEdge[]): { waves: string[][]; cycles: string[]; blockedByCycles: string[] } {
  const { inDegree, outgoing } = buildAdjacency(nodes, edges);
  const waves: string[][] = [];
  const placed = new Set<string>();
  while (placed.size < nodes.length) {
    const ready = [...inDegree.entries()]
      .filter(([node, deg]) => deg === 0 && !placed.has(node))
      .map(([node]) => node)
      .sort();
    if (ready.length === 0) break;
    waves.push(ready);
    for (const node of ready) {
      placed.add(node);
      for (const next of outgoing.get(node) ?? []) inDegree.set(next, (inDegree.get(next) ?? 1) - 1);
    }
  }
  const unplaced = new Set(nodes.filter(node => !placed.has(node)));
  const cycles = [...unplaced].filter(node => canReachSelf(node, unplaced, outgoing)).sort();
  const cycleSet = new Set(cycles);
  const blockedByCycles = [...unplaced].filter(node => !cycleSet.has(node)).sort();
  return { waves, cycles, blockedByCycles };
}

function compareEdges(left: InternalDepEdge, right: InternalDepEdge): number {
  return (
    left.producer.localeCompare(right.producer) ||
    left.consumer.localeCompare(right.consumer) ||
    left.package.localeCompare(right.package) ||
    left.manifest.localeCompare(right.manifest)
  );
}

/**
 * Inspect internal producer→consumer package dependencies across the workspace
 * and managed checkouts, returning shipping waves and stale pins.
 */
export function inspectDeps(root: string, allRepos: readonly string[], selectedRepos?: readonly string[]): DepsReport {
  const { byPackage, byRepoLower, manifestsByTarget } = discoverProducers(root, allRepos);
  const allEdges: InternalDepEdge[] = [];
  for (const [consumer, manifests] of manifestsByTarget) {
    allEdges.push(...collectConsumerEdges(consumer, manifests, byPackage, byRepoLower));
  }
  allEdges.sort(compareEdges);

  const selected = selectedRepos && selectedRepos.length > 0 ? [...selectedRepos] : [...allRepos];
  const selectedSet = new Set(selected);
  const filteredEdges =
    selectedRepos && selectedRepos.length > 0 ? allEdges.filter(edge => selectedSet.has(edge.consumer) || selectedSet.has(edge.producer)) : allEdges;

  const consumersByPackage = new Map<string, Set<string>>();
  for (const edge of allEdges) {
    const set = consumersByPackage.get(edge.package) ?? new Set<string>();
    set.add(edge.consumer);
    consumersByPackage.set(edge.package, set);
  }
  const producers: InternalProducer[] = [...byPackage.values()]
    .filter(
      info =>
        (info.pkgName.startsWith("@") || (consumersByPackage.get(info.pkgName)?.size ?? 0) > 0) &&
        (!selectedRepos?.length || selectedSet.has(info.repo) || filteredEdges.some(edge => edge.producer === info.repo)),
    )
    .map(info => ({
      repo: info.repo,
      package: info.pkgName,
      version: info.version,
      manifest: info.manifest,
      head: info.head,
      consumers: [...(consumersByPackage.get(info.pkgName) ?? [])].sort(),
    }))
    .sort((left, right) => left.repo.localeCompare(right.repo) || left.package.localeCompare(right.package));

  const missing = selected.filter(repo => !existsSync(checkoutPath(root, repo))).sort();
  const presentSelected = selected.filter(repo => existsSync(checkoutPath(root, repo)));
  const { waves, cycles, blockedByCycles } = computeWaves(presentSelected, allEdges);
  return {
    producers,
    edges: filteredEdges,
    staleEdges: filteredEdges.filter(edge => edge.stale),
    waves,
    cycles,
    blockedByCycles,
    missing,
  };
}

function formatPin(edge: InternalDepEdge): string {
  if (edge.kind === "git") {
    const behind = edge.commitsBehind === null || edge.commitsBehind === undefined ? "" : ` (${edge.commitsBehind} commits behind)`;
    return `${edge.pinned.slice(0, 9)} vs ${edge.current.slice(0, 9)}${behind}`;
  }
  return `${edge.pinned} vs ${edge.current}`;
}

function producerTableLines(producers: readonly InternalProducer[]): string[] {
  if (producers.length === 0) return ["No internal published packages found."];
  return [
    "| Producer | Package | Version | Consumers |",
    "| --- | --- | --- | --- |",
    ...producers.map(producer => `| ${producer.repo} | ${producer.package} | ${producer.version} | ${producer.consumers.join(", ")} |`),
  ];
}

function staleTableLines(staleEdges: readonly InternalDepEdge[], missingCount: number): string[] {
  if (staleEdges.length === 0) {
    return [
      missingCount > 0
        ? "No stale internal pins found among present checkouts (missing checkouts were not inspected)."
        : "All internal pins match their local producer checkout.",
    ];
  }
  return [
    "| Consumer | Manifest | Package | Pin vs local producer |",
    "| --- | --- | --- | --- |",
    ...staleEdges.map(edge => `| ${edge.consumer} | ${edge.manifest} | ${edge.package} | ${formatPin(edge)} |`),
  ];
}

/** Render the internal dependency DAG, shipping waves, and stale pins as Markdown. */
export function markdownDeps(report: DepsReport): string {
  const lines = ["# Internal dependency graph", "", "## Shipping waves", ""];
  for (let index = 0; index < report.waves.length; index++) {
    lines.push(`${index + 1}. ${report.waves[index]!.join(", ")}`);
  }
  if (report.cycles.length > 0) lines.push("", `Cycles detected involving: ${report.cycles.join(", ")}`);
  if (report.blockedByCycles.length > 0) lines.push("", `Blocked downstream of cycles: ${report.blockedByCycles.join(", ")}`);
  if (report.missing.length > 0) lines.push("", `Missing checkouts (not inspected): ${report.missing.join(", ")}`);
  lines.push("", "## Producers", "", ...producerTableLines(report.producers));
  lines.push("", "## Stale internal pins", "", ...staleTableLines(report.staleEdges, report.missing.length), "");
  return lines.join("\n");
}
