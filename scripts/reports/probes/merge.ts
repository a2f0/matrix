import {
  assertNightlyProbesHistory,
  NIGHTLY_PROBE_NAMES,
  NIGHTLY_PROBES_SCHEMA_VERSION,
  type NightlyHardwareInfo,
  type NightlyProbeRun,
  type NightlyProbesHistory,
  type NightlyRunStatus,
} from "./schema";

const STATUS_RANK: Readonly<Record<NightlyRunStatus, number>> = {
  failed: 0,
  partial: 1,
  ok: 2,
};

function sameHardware(left: NightlyHardwareInfo, right: NightlyHardwareInfo): boolean {
  return left.platform === right.platform && left.arch === right.arch && left.cpuModel === right.cpuModel;
}

function formatHardware(hw: NightlyHardwareInfo): string {
  return `${hw.platform}/${hw.arch}/${hw.cpuModel ?? "unknown"}`;
}

function okProbeCount(run: NightlyProbeRun): number {
  let count = 0;
  for (const name of NIGHTLY_PROBE_NAMES) {
    if (run[name].status === "ok") count += 1;
  }
  return count;
}

function chooseOverlappingRun(remoteRun: NightlyProbeRun, localRun: NightlyProbeRun): NightlyProbeRun {
  if (remoteRun.revision !== localRun.revision) {
    throw new Error(`Conflicting revision at ${localRun.recordedAt}: remote '${remoteRun.revision}' vs local '${localRun.revision}'.`);
  }
  const remoteRank = STATUS_RANK[remoteRun.status];
  const localRank = STATUS_RANK[localRun.status];
  if (remoteRank !== localRank) return remoteRank > localRank ? remoteRun : localRun;
  if (okProbeCount(remoteRun) > okProbeCount(localRun)) return remoteRun;
  return localRun;
}

/**
 * Merge a remote R2 `NightlyProbesHistory` with a local one:
 * - Fail closed on repository or hardware mismatch.
 * - Deduplicate runs by `recordedAt` instant (fail closed on conflicting revision,
 *   prefer higher completeness `ok > partial > failed`, then more `ok` probes, then local).
 * - Sort ascending by `recordedAt` and take the later `generatedAt`.
 */
export function mergeNightlyProbesHistories(remote: NightlyProbesHistory, local: NightlyProbesHistory): NightlyProbesHistory {
  assertNightlyProbesHistory(remote);
  assertNightlyProbesHistory(local);
  if (remote.repo !== local.repo) {
    throw new Error(`Repository mismatch (${remote.repo} vs ${local.repo}); refusing to merge nightly probes histories.`);
  }
  if (!sameHardware(remote.hardware, local.hardware)) {
    throw new Error(`Hardware mismatch (${formatHardware(remote.hardware)} vs ${formatHardware(local.hardware)}); refusing to merge nightly probes histories.`);
  }

  const byInstant = new Map<number, NightlyProbeRun>();
  for (const run of remote.runs) byInstant.set(Date.parse(run.recordedAt), run);
  for (const localRun of local.runs) {
    const ms = Date.parse(localRun.recordedAt);
    const existing = byInstant.get(ms);
    byInstant.set(ms, existing ? chooseOverlappingRun(existing, localRun) : localRun);
  }

  const runs = [...byInstant.entries()].sort((a, b) => a[0] - b[0]).map(([, run]) => run);
  const generatedAt = Date.parse(remote.generatedAt) > Date.parse(local.generatedAt) ? remote.generatedAt : local.generatedAt;
  const merged: NightlyProbesHistory = {
    schemaVersion: NIGHTLY_PROBES_SCHEMA_VERSION,
    generatedAt,
    repo: local.repo,
    hardware: local.hardware,
    runs,
  };
  assertNightlyProbesHistory(merged);
  return merged;
}
