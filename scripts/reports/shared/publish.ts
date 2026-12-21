import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "../../..");

/** The shared artifacts folder: `$MATRIX_ARTIFACTS_DIR`, or `../matrix-artifacts` beside the workspace. */
export function artifactsRoot(env: NodeJS.ProcessEnv = process.env, root: string = ROOT): string {
  const configured = env.MATRIX_ARTIFACTS_DIR?.trim();
  return configured ? path.resolve(configured) : path.resolve(root, "..", "matrix-artifacts");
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
