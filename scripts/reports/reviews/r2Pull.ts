import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { S3Client } from "bun";
import { makeR2Client, type R2PullTarget, scopedCacheDir } from "../shared/r2";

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
    const text = await client.file(item.key).text();
    // Validate JSON object shape before caching so a corrupt response is never permanently cached.
    const parsed = JSON.parse(text);
    if (!isRecord(parsed) || parsed.schemaVersion !== 1) return `${item.key}: invalid v1 event payload`;
    writePrivateAtomic(item.dest, text);
    return null;
  } catch (error) {
    return `${item.key}: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** Incrementally download any uncached immutable v1 review event files from private R2. */
export async function pullReviewsFromR2(target: R2PullTarget, baseCacheDir: string): Promise<R2PullResult> {
  const cacheDir = scopedCacheDir(baseCacheDir, target);
  const client = makeR2Client(target);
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
  const client = makeR2Client(target);
  const key = target.prefix ? `${target.prefix}/v1/summary.json` : "v1/summary.json";
  await client.write(key, summaryJson, { type: "application/json" });
  return key;
}
