import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { S3Client } from "bun";
import { telemetryConfigPath } from "../../../src/reviewSync";

export interface R2PullTarget {
  readonly bucket: string;
  readonly endpoint: string;
  readonly region: string;
  readonly prefix: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

export interface R2PullResult {
  readonly cacheDir: string;
  readonly remoteKeys: number;
  readonly cached: number;
  readonly downloaded: number;
  readonly errors: readonly string[];
}

const EVENT_KEY_SUFFIX = /^v1\/events\/(\d{4}-\d{2}-\d{2})\/([A-Za-z0-9._-]+\.json)$/;
const PULL_CONCURRENCY = 8;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Default local cache directory for immutable R2 review events. */
export function defaultReviewsCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_STATE_HOME;
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(env.HOME || homedir(), ".local", "state");
  return path.join(base, "matrix", "reviews-cache");
}

function parseEnvLine(rawLine: string): [string, string] | null {
  const trimmed = rawLine.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  const body = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
  const eq = body.indexOf("=");
  if (eq <= 0) return null;
  const key = body.slice(0, eq).trim();
  if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) return null;
  const raw = body.slice(eq + 1).trim();
  const quoted = (raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"));
  return [key, quoted ? raw.slice(1, -1) : raw];
}

/** Parse plain `KEY=VALUE` lines from a local env file without shell execution. */
function parseSimpleEnvFile(source: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of source.split(/\r?\n/)) {
    const pair = parseEnvLine(line);
    if (pair) out[pair[0]] = pair[1];
  }
  return out;
}

function readEnvFileValues(filePath: string | undefined, required: boolean): Record<string, string> {
  if (!filePath) return {};
  if (!existsSync(filePath) || !lstatSync(filePath).isFile()) {
    if (required) throw new Error(`R2 env file not found or not a regular file: '${filePath}'.`);
    return {};
  }
  return parseSimpleEnvFile(readFileSync(filePath, "utf8"));
}

interface TelemetryR2Defaults {
  readonly bucket?: string;
  readonly endpoint?: string;
  readonly region?: string;
  readonly prefix?: string;
  readonly envFile?: string;
  readonly accessKeyIdEnv?: string;
  readonly secretAccessKeyEnv?: string;
}

function optTrim(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function expandEnvFile(rawEnvFile: string | undefined, cfgPath: string, env: NodeJS.ProcessEnv): string | undefined {
  if (!rawEnvFile) return undefined;
  const home = env.HOME || homedir();
  const expanded = rawEnvFile.startsWith("~/") ? path.join(home, rawEnvFile.slice(2)) : rawEnvFile;
  return path.resolve(path.dirname(cfgPath), expanded);
}

function parseTelemetryR2Defaults(raw: unknown, cfgPath: string, env: NodeJS.ProcessEnv): TelemetryR2Defaults {
  if (!isRecord(raw) || raw.schemaVersion !== 1 || !isRecord(raw.reviews) || raw.reviews.enabled !== true) return {};
  const creds = isRecord(raw.reviews.credentials) ? raw.reviews.credentials : undefined;
  return {
    bucket: optTrim(raw.reviews.bucket),
    endpoint: optTrim(raw.reviews.endpoint),
    region: optTrim(raw.reviews.region),
    prefix: optTrim(raw.reviews.prefix),
    envFile: expandEnvFile(optTrim(creds?.envFile), cfgPath, env),
    accessKeyIdEnv: optTrim(creds?.accessKeyIdEnv),
    secretAccessKeyEnv: optTrim(creds?.secretAccessKeyEnv),
  };
}

function readTelemetryR2Defaults(env: NodeJS.ProcessEnv): TelemetryR2Defaults {
  const cfgPath = telemetryConfigPath(env);
  if (!existsSync(cfgPath) || !lstatSync(cfgPath).isFile()) return {};
  try {
    return parseTelemetryR2Defaults(JSON.parse(readFileSync(cfgPath, "utf8")), cfgPath, env);
  } catch {
    return {};
  }
}

function isSafeEndpoint(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.search || url.hash) return false;
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]");
  } catch {
    return false;
  }
}

function pickSetting(env: NodeJS.ProcessEnv, fileVals: Record<string, string>, name: string, fallback = ""): string {
  return env[name]?.trim() || fileVals[name]?.trim() || fallback;
}

/** Resolve R2 pull target from environment variables, optional env file, or telemetry.json. */
export function resolveR2PullTarget(options: { env?: NodeJS.ProcessEnv; envFile?: string } = {}): R2PullTarget | null {
  const env = options.env ?? process.env;
  const defaults = readTelemetryR2Defaults(env);
  const explicitFile = options.envFile ?? env.AGENT_TOOL_REVIEWS_R2_ENV_FILE?.trim();
  const fileVals = readEnvFileValues(explicitFile || defaults.envFile, Boolean(explicitFile));

  const bucket = pickSetting(env, fileVals, "AGENT_TOOL_REVIEWS_R2_BUCKET", defaults.bucket);
  const endpoint = pickSetting(env, fileVals, "AGENT_TOOL_REVIEWS_R2_ENDPOINT", defaults.endpoint).replace(/\/+$/, "");
  const accessKeyId = pickSetting(env, fileVals, defaults.accessKeyIdEnv ?? "AGENT_TOOL_REVIEWS_R2_ACCESS_KEY_ID");
  const secretAccessKey = pickSetting(env, fileVals, defaults.secretAccessKeyEnv ?? "AGENT_TOOL_REVIEWS_R2_SECRET_ACCESS_KEY");
  if (!bucket || !endpoint || !accessKeyId || !secretAccessKey) return null;
  if (!isSafeEndpoint(endpoint)) throw new Error(`Refusing unsafe R2 endpoint '${endpoint}'; expected https://.`);

  const prefix = pickSetting(env, fileVals, "AGENT_TOOL_REVIEWS_R2_PREFIX", defaults.prefix ?? "reviews").replace(/^\/+|\/+$/g, "");
  const region = pickSetting(env, fileVals, "AGENT_TOOL_REVIEWS_R2_REGION", defaults.region ?? "auto");
  return { bucket, endpoint, region, prefix, accessKeyId, secretAccessKey };
}

function makeClient(target: R2PullTarget): S3Client {
  return new S3Client({
    bucket: target.bucket,
    endpoint: target.endpoint,
    region: target.region,
    accessKeyId: target.accessKeyId,
    secretAccessKey: target.secretAccessKey,
  });
}

function writePrivateAtomic(targetPath: string, content: string): void {
  mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  const temp = `${targetPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, content, { mode: 0o600, flag: "wx" });
    chmodSync(temp, 0o600);
    renameSync(temp, targetPath);
  } finally {
    try {
      rmSync(temp, { force: true });
    } catch {}
  }
}

async function listRemoteKeys(client: S3Client, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  const remotePrefix = prefix ? `${prefix}/v1/events/` : "v1/events/";
  let continuationToken: string | undefined;
  do {
    const page = await client.list({ prefix: remotePrefix, ...(continuationToken ? { continuationToken } : {}) });
    const pageKeys = (page.contents ?? []).map(item => item.key).filter((key): key is string => Boolean(key));
    keys.push(...pageKeys);
    continuationToken = page.isTruncated ? page.nextContinuationToken : undefined;
  } while (continuationToken);
  return keys.sort();
}

function localPathForKey(cacheDir: string, prefix: string, remoteKey: string): string | null {
  const stripped = prefix ? (remoteKey.startsWith(`${prefix}/`) ? remoteKey.slice(prefix.length + 1) : null) : remoteKey;
  if (!stripped) return null;
  const match = EVENT_KEY_SUFFIX.exec(stripped);
  if (!match) return null;
  return path.join(cacheDir, "v1", match[1]!, match[2]!);
}

async function downloadOne(client: S3Client, item: { key: string; dest: string }): Promise<string | null> {
  try {
    writePrivateAtomic(item.dest, await client.file(item.key).text());
    return null;
  } catch (error) {
    return `${item.key}: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** Return a target-scoped cache subdirectory so switching buckets or prefixes never mixes events. */
export function scopedCacheDir(baseCacheDir: string, target: R2PullTarget): string {
  const hash = createHash("sha256").update(`${target.endpoint}\0${target.bucket}\0${target.prefix}`).digest("hex").slice(0, 16);
  return path.join(baseCacheDir, hash);
}

/** Incrementally download any uncached immutable v1 review event files from private R2. */
export async function pullReviewsFromR2(target: R2PullTarget, baseCacheDir: string): Promise<R2PullResult> {
  const cacheDir = scopedCacheDir(baseCacheDir, target);
  const client = makeClient(target);
  const remoteKeys = await listRemoteKeys(client, target.prefix);
  const missing: Array<{ key: string; dest: string }> = [];
  let cached = 0;
  for (const key of remoteKeys) {
    const dest = localPathForKey(cacheDir, target.prefix, key);
    if (!dest) continue;
    if (existsSync(dest)) cached += 1;
    else missing.push({ key, dest });
  }

  let downloaded = 0;
  const errors: string[] = [];
  let cursor = 0;
  async function worker(): Promise<void> {
    for (let item = missing[cursor++]; item; item = missing[cursor++]) {
      const err = await downloadOne(client, item);
      if (err) errors.push(err);
      else downloaded += 1;
    }
  }
  await Promise.all(Array.from({ length: Math.min(PULL_CONCURRENCY, missing.length) }, () => worker()));
  return { cacheDir, remoteKeys: remoteKeys.length, cached, downloaded, errors };
}

/** Upload the public `summary.json` mirror into private R2 (`<prefix>/v1/summary.json`). */
export async function mirrorSummaryToR2(target: R2PullTarget, summaryJson: string): Promise<string> {
  const client = makeClient(target);
  const key = target.prefix ? `${target.prefix}/v1/summary.json` : "v1/summary.json";
  await client.write(key, summaryJson, { type: "application/json" });
  return key;
}
