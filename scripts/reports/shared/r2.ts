import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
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

/** Read and write whole JSON objects in a private R2 mirror. */
export interface RemoteStore {
  read(key: string): Promise<string | null>;
  write(key: string, text: string): Promise<void>;
}

interface TelemetryR2Defaults {
  readonly configured: boolean;
  readonly bucket?: string;
  readonly endpoint?: string;
  readonly region?: string;
  readonly prefix?: string;
  readonly envFile?: string;
  readonly accessKeyIdEnv?: string;
  readonly secretAccessKeyEnv?: string;
}

const R2_ENV_KEYS = [
  "AGENT_TOOL_REVIEWS_R2_BUCKET",
  "AGENT_TOOL_REVIEWS_R2_ENDPOINT",
  "AGENT_TOOL_REVIEWS_R2_ACCESS_KEY_ID",
  "AGENT_TOOL_REVIEWS_R2_SECRET_ACCESS_KEY",
  "AGENT_TOOL_REVIEWS_R2_ENV_FILE",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
  if (!isRecord(raw) || raw.schemaVersion !== 1) {
    throw new Error(`Malformed telemetry config '${cfgPath}': expected schemaVersion 1.`);
  }
  if (raw.reviews === undefined) return { configured: false };
  if (!isRecord(raw.reviews)) throw new Error(`Malformed telemetry config '${cfgPath}': 'reviews' must be an object.`);
  if (raw.reviews.enabled !== true) return { configured: false };
  const creds = isRecord(raw.reviews.credentials) ? raw.reviews.credentials : undefined;
  return {
    configured: true,
    bucket: optTrim(raw.reviews.bucket),
    endpoint: optTrim(raw.reviews.endpoint),
    region: optTrim(raw.reviews.region),
    // Preserve an explicit empty string prefix ("") instead of falling back to "reviews".
    prefix: typeof raw.reviews.prefix === "string" ? raw.reviews.prefix.trim().replace(/^\/+|\/+$/g, "") : undefined,
    envFile: expandEnvFile(optTrim(creds?.envFile), cfgPath, env),
    accessKeyIdEnv: optTrim(creds?.accessKeyIdEnv),
    secretAccessKeyEnv: optTrim(creds?.secretAccessKeyEnv),
  };
}

function readTelemetryR2Defaults(env: NodeJS.ProcessEnv): TelemetryR2Defaults {
  const cfgPath = telemetryConfigPath(env);
  if (!existsSync(cfgPath)) return { configured: false };
  if (!lstatSync(cfgPath).isFile()) throw new Error(`Telemetry config '${cfgPath}' must be a regular file.`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(cfgPath, "utf8"));
  } catch {
    throw new Error(`Telemetry config '${cfgPath}' contains malformed JSON.`);
  }
  return parseTelemetryR2Defaults(raw, cfgPath, env);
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

function pickValue(primary: Record<string, string>, secondary: NodeJS.ProcessEnv, name: string, fallback = ""): string {
  return primary[name]?.trim() || secondary[name]?.trim() || fallback;
}

function pickPrefix(primary: Record<string, string>, secondary: NodeJS.ProcessEnv, fallback: string | undefined): string {
  const fromPrimary = primary.AGENT_TOOL_REVIEWS_R2_PREFIX;
  if (fromPrimary !== undefined) return fromPrimary.trim().replace(/^\/+|\/+$/g, "");
  const fromSecondary = secondary.AGENT_TOOL_REVIEWS_R2_PREFIX;
  if (fromSecondary !== undefined) return fromSecondary.trim().replace(/^\/+|\/+$/g, "");
  return fallback ?? "reviews";
}

function resolveCredentialSources(
  env: NodeJS.ProcessEnv,
  defaults: TelemetryR2Defaults,
  explicitFile: string | undefined,
): { first: Record<string, string>; second: Record<string, string | undefined> } {
  const explicitVals = readEnvFileValues(explicitFile, Boolean(explicitFile));
  const telemetryVals = explicitFile ? {} : readEnvFileValues(defaults.envFile, Boolean(defaults.envFile));
  if (explicitFile) return { first: explicitVals, second: env };
  return { first: env as Record<string, string>, second: { ...telemetryVals, ...explicitVals } };
}

function pickCredential(
  first: Record<string, string>,
  second: Record<string, string | undefined>,
  standardName: string,
  customName: string | undefined,
  explicitFile: boolean,
): string {
  if (explicitFile && first[standardName]?.trim()) return first[standardName]!.trim();
  const targetName = customName ?? standardName;
  return pickValue(first, second, targetName) || (customName ? pickValue(first, second, standardName) : "");
}

/**
 * Resolve R2 target from explicit `--r2-env-file`, environment variables,
 * or `telemetry.json`. Returns `null` only when no R2 config is enabled; throws
 * fail-closed when configuration is present but incomplete or malformed.
 */
export function resolveR2PullTarget(options: { env?: NodeJS.ProcessEnv; envFile?: string } = {}): R2PullTarget | null {
  const env = options.env ?? process.env;
  const defaults = readTelemetryR2Defaults(env);
  const explicitFile = options.envFile?.trim() || env.AGENT_TOOL_REVIEWS_R2_ENV_FILE?.trim();
  const hasAnyEnv = R2_ENV_KEYS.some(key => Boolean(env[key]?.trim()));
  if (!defaults.configured && !explicitFile && !hasAnyEnv) return null;

  const { first, second } = resolveCredentialSources(env, defaults, explicitFile);
  const bucket = pickValue(first, second, "AGENT_TOOL_REVIEWS_R2_BUCKET", defaults.bucket);
  const endpoint = pickValue(first, second, "AGENT_TOOL_REVIEWS_R2_ENDPOINT", defaults.endpoint).replace(/\/+$/, "");
  const accessKeyId = pickCredential(first, second, "AGENT_TOOL_REVIEWS_R2_ACCESS_KEY_ID", defaults.accessKeyIdEnv, Boolean(explicitFile));
  const secretAccessKey = pickCredential(first, second, "AGENT_TOOL_REVIEWS_R2_SECRET_ACCESS_KEY", defaults.secretAccessKeyEnv, Boolean(explicitFile));
  if (!bucket || !endpoint || !accessKeyId || !secretAccessKey) {
    throw new Error("Incomplete R2 review telemetry configuration: bucket, endpoint, and credentials are required when R2 sync is configured.");
  }
  if (!isSafeEndpoint(endpoint)) throw new Error(`Refusing unsafe R2 endpoint '${endpoint}'; expected https://.`);

  const prefix = pickPrefix(first, second, defaults.prefix);
  const region = pickValue(first, second, "AGENT_TOOL_REVIEWS_R2_REGION", defaults.region ?? "auto");
  return { bucket, endpoint, region, prefix, accessKeyId, secretAccessKey };
}

/** Create a configured Bun `S3Client` for an R2 target. */
export function makeR2Client(target: R2PullTarget): S3Client {
  return new S3Client({
    bucket: target.bucket,
    endpoint: target.endpoint,
    region: target.region,
    accessKeyId: target.accessKeyId,
    secretAccessKey: target.secretAccessKey,
  });
}

/** Return a target-scoped cache subdirectory so switching buckets or prefixes never mixes data. */
export function scopedCacheDir(baseCacheDir: string, target: R2PullTarget): string {
  const hash = createHash("sha256").update(`${target.endpoint}\0${target.bucket}\0${target.prefix}`).digest("hex").slice(0, 16);
  return path.join(baseCacheDir, hash);
}

/** Build a `RemoteStore` backed by an `R2PullTarget`. */
function createR2ObjectStore(target: R2PullTarget): RemoteStore {
  const client = makeR2Client(target);
  return {
    async read(key) {
      const file = client.file(key);
      return (await file.exists()) ? await file.text() : null;
    },
    async write(key, text) {
      await client.write(key, text, { type: "application/json" });
    },
  };
}

/** Resolve optional `--mirror-r2` + `--r2-env-file` flags into a `RemoteStore` target, rejecting `--r2-env-file` without `--mirror-r2`. */
export function resolveMirrorRemote(mirrorR2: boolean, envFile: string | undefined): { readonly store: RemoteStore; readonly prefix: string } | null {
  if (envFile && !mirrorR2) throw new Error("--r2-env-file requires --mirror-r2.");
  if (!mirrorR2) return null;
  const target = resolveR2PullTarget({ envFile });
  if (!target) throw new Error("R2 configuration is required with --mirror-r2.");
  return { store: createR2ObjectStore(target), prefix: target.prefix };
}
