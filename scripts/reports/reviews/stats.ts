import type { ReviewVerdict } from "./schema";

export function isBlocking(verdict: ReviewVerdict): boolean {
  return verdict === "MAJOR" || verdict === "BLOCKER";
}

/** Nearest-rank percentile (ceil) of an ascending list; null when empty. */
export function percentile(sorted: readonly number[], ratio: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1));
  return sorted[idx]!;
}

/** Median of an unsorted list (mean of the middle pair for even lengths); null when empty. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function roundUsd(value: number | null): number | null {
  return value === null ? null : roundTo(value, 5);
}
