import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { bucketStats, jobStreak, laneShares } from "../scripts/reports/ci/aggregate";
import {
  CI_WORKFLOWS,
  defaultCiTimingsPath,
  type ExportRequest,
  generateCiReport,
  LOOKBACK_DAYS,
  parseWorkflowFlags,
  type RemoteStore,
  run as runCli,
} from "../scripts/reports/ci/report";
import { assertCiTimingsSummary } from "../scripts/reports/ci/schema";
import {
  latestAttempts,
  mergeRuns,
  nextSince,
  parseTimingsExport,
  parseTimingsJsonlLine,
  pendingAfter,
  readRunStore,
  type StoredRun,
  serializeKnownRuns,
} from "../scripts/reports/ci/store";
import { assertMatches, int, obj, str } from "../scripts/reports/shared/closedSchema";
import { gitInit, SPAWNS, tempDir } from "./testFixtures";

const REPO = "a2f0/tearleads";
const NOW = new Date("2026-12-21T17:00:00Z");

// Recorded from `agent-tool ci timings --json --workflow core.yml --since 2026-09-22`
// against a2f0/tearleads (agent-tool 0.1.105); job ids and times kept as GitHub returned them.
const RECORDED_CORE_RUN = {
  id: 50598912412,
  attempt: 1,
  event: "workflow_dispatch",
  conclusion: "success",
  createdAt: "2026-12-20T07:55:29Z",
  startedAt: "2026-12-20T07:55:29Z",
  updatedAt: "2026-12-20T08:22:05Z",
  wallMs: 1595000,
  startLagMs: 100000,
  lastToFinish: "OSS billing isolation",
  jobs: [
    {
      id: 156129155024,
      name: "OSS billing isolation",
      lane: "OSS billing isolation",
      conclusion: "success",
      startedAt: "2026-12-20T07:57:09Z",
      completedAt: "2026-12-20T08:22:04Z",
      durationMs: 1495000,
      queueMs: 99000,
    },
    {
      id: 156129155407,
      name: "Rust and WASM core",
      lane: "Rust and WASM core",
      conclusion: "success",
      startedAt: "2026-12-20T07:58:16Z",
      completedAt: "2026-12-20T08:20:50Z",
      durationMs: 1354000,
      queueMs: 166000,
    },
  ],
};

function exportOf(workflow: string, runs: unknown[], extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schemaVersion: 1,
    repo: REPO,
    workflow,
    branch: null,
    event: null,
    gate: null,
    since: "2026-09-22",
    limit: 20000,
    turboCache: false,
    listed: runs.length,
    complete: true,
    summary: {},
    runs,
    ...extra,
  });
}

function ciRun(id: number, createdAt: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    attempt: 1,
    event: "pull_request",
    conclusion: "success",
    createdAt,
    startedAt: createdAt,
    updatedAt: createdAt,
    wallMs: 600_000,
    startLagMs: 5_000,
    lastToFinish: "Build and test",
    jobs: [{ id: id * 10, name: "Build and test", lane: "Build and test", conclusion: "success", durationMs: 500_000, queueMs: 4_000 }],
    ...overrides,
  };
}

function nightly(id: number, createdAt: string, kani: string, fuzz: string): Record<string, unknown> {
  return ciRun(id, createdAt, {
    event: "schedule",
    conclusion: kani === "success" && fuzz === "success" ? "success" : "failure",
    lastToFinish: "Nightly libFuzzer",
    jobs: [
      { id: id * 10, name: "Kani proofs", lane: "Kani proofs", conclusion: kani, durationMs: 900_000, queueMs: 3_000 },
      { id: id * 10 + 1, name: "Nightly libFuzzer", lane: "Nightly libFuzzer", conclusion: fuzz, durationMs: 1_200_000, queueMs: 3_000 },
    ],
  });
}

const stored = (text: string): StoredRun[] => [...parseTimingsExport(text, REPO, "fixture").runs];

test("parses a recorded export and keeps only aggregate inputs, never job ids or job timestamps", () => {
  const parsed = parseTimingsExport(exportOf("core.yml", [RECORDED_CORE_RUN]), REPO, "fixture");
  expect(parsed.complete).toBe(true);
  expect(parsed.runs[0]).toEqual({
    id: 50598912412,
    attempt: 1,
    event: "workflow_dispatch",
    conclusion: "success",
    createdAt: "2026-12-20T07:55:29Z",
    updatedAt: "2026-12-20T08:22:05Z",
    gate: null,
    wallMs: 1595000,
    startLagMs: 100000,
    lastToFinish: "OSS billing isolation",
    turbo: null,
    jobs: [
      { name: "OSS billing isolation", lane: "OSS billing isolation", conclusion: "success", durationMs: 1495000 },
      { name: "Rust and WASM core", lane: "Rust and WASM core", conclusion: "success", durationMs: 1354000 },
    ],
  });
  expect(() => parseTimingsExport(exportOf("core.yml", []).replace(REPO, "a2f0/other"), REPO, "fixture")).toThrow("describes a2f0/other");
  expect(() => parseTimingsExport(JSON.stringify({ schemaVersion: 2, repo: REPO }), REPO, "fixture")).toThrow("schemaVersion 1");
  expect(() => parseTimingsExport(exportOf("core.yml", [{ id: 1 }]), REPO, "fixture")).toThrow("numeric id and attempt");
});

test("merges runs by id and attempt, keeps Turbo counts a later export lacks, and reads each run at its latest attempt", () => {
  const first = stored(exportOf("ci.yml", [ciRun(1, "2026-12-01T10:00:00Z", { turbo: { hit: 3, miss: 1, bypass: 0 } }), ciRun(2, "2026-12-02T10:00:00Z")]));
  const second = stored(
    exportOf("ci.yml", [
      ciRun(1, "2026-12-01T10:00:00Z", { wallMs: 700_000 }),
      ciRun(2, "2026-12-02T10:00:00Z", { attempt: 2, conclusion: "success" }),
      ciRun(3, "2026-12-03T10:00:00Z", { conclusion: "failure" }),
    ]),
  );
  const merged = mergeRuns(first, second);
  expect(merged.map(item => `${item.id}:${item.attempt}`)).toEqual(["3:1", "2:2", "2:1", "1:1"]);
  expect(merged.find(item => item.id === 1)).toMatchObject({ wallMs: 700_000, turbo: { hit: 3, miss: 1, bypass: 0 } });
  expect(latestAttempts(merged).map(item => `${item.id}:${item.attempt}`)).toEqual(["3:1", "2:2", "1:1"]);
});

test("keeps the newer copy of one attempt whichever side it comes from", () => {
  const inProgress = stored(exportOf("ci.yml", [ciRun(9, "2026-12-20T10:00:00Z", { conclusion: null, updatedAt: "2026-12-20T10:05:00Z" })]));
  const finished = stored(exportOf("ci.yml", [ciRun(9, "2026-12-20T10:00:00Z", { conclusion: "success", updatedAt: "2026-12-20T10:40:00Z" })]));
  expect(mergeRuns(finished, inProgress)[0]!.conclusion).toBe("success");
  expect(mergeRuns(inProgress, finished)[0]!.conclusion).toBe("success");
  const untimedOld = stored(exportOf("ci.yml", [ciRun(9, "2026-12-20T10:00:00Z", { conclusion: null, updatedAt: undefined })]));
  const untimedDone = stored(exportOf("ci.yml", [ciRun(9, "2026-12-20T10:00:00Z", { conclusion: "failure", updatedAt: undefined })]));
  expect(mergeRuns(untimedDone, untimedOld)[0]!.conclusion).toBe("failure");
  expect(mergeRuns(untimedOld, untimedDone)[0]!.conclusion).toBe("failure");
  expect(mergeRuns(finished, untimedDone)[0]!.updatedAt).toBe("2026-12-20T10:40:00Z");
  expect(mergeRuns(untimedDone, finished)[0]!.updatedAt).toBe("2026-12-20T10:40:00Z");
});

test("reads the retention window first, then LOOKBACK_DAYS (2 days) before the newest stored run, or an earlier window an export left pending", () => {
  expect(LOOKBACK_DAYS).toBe(2);
  expect(nextSince({ runs: [], pendingSince: null }, NOW, 90, LOOKBACK_DAYS)).toBe("2026-09-22");
  const runs = stored(exportOf("ci.yml", [ciRun(1, "2026-12-20T23:00:00Z"), ciRun(2, "2026-11-01T00:00:00Z")]));
  expect(nextSince({ runs, pendingSince: null }, NOW, 90, LOOKBACK_DAYS)).toBe("2026-12-18");
  expect(nextSince({ runs, pendingSince: "2026-10-01" }, NOW, 90, LOOKBACK_DAYS)).toBe("2026-10-01");
  expect(nextSince({ runs, pendingSince: "2026-01-01" }, NOW, 90, LOOKBACK_DAYS)).toBe("2026-09-22");
  const old = stored(exportOf("ci.yml", [ciRun(1, "2026-01-01T00:00:00Z")]));
  expect(nextSince({ runs: old, pendingSince: null }, NOW, 90, LOOKBACK_DAYS)).toBe("2026-09-22");
  expect(pendingAfter(null, "2026-09-22", false)).toBe("2026-09-22");
  expect(pendingAfter("2026-09-22", "2026-12-18", false)).toBe("2026-09-22");
  expect(pendingAfter("2026-09-22", "2026-09-22", true)).toBeNull();
  expect(pendingAfter("2026-09-22", "2026-12-18", true)).toBe("2026-09-22");
  expect(pendingAfter("2026-09-22", null, true)).toBe("2026-09-22");
});

test("an incomplete backfill is read again from its start until an export covers it", async () => {
  const dir = tempDir("ci-report-");
  const requests: ExportRequest[] = [];
  let complete = false;
  const runExport = (request: ExportRequest): string => {
    requests.push(request);
    const runs = request.workflow === "ci.yml" ? [ciRun(requests.length, "2026-12-20T10:00:00Z")] : [];
    return exportOf(request.workflow, runs, { since: request.since, complete: request.workflow !== "ci.yml" || complete });
  };
  const base = { outPath: path.join(dir, "out.json"), cacheDir: path.join(dir, "cache"), repoDir: dir, isPublic: () => true, runExport };
  const first = await generateCiReport({ ...base, now: NOW });
  expect(first.workflows[0]).toMatchObject({ since: "2026-09-22", complete: false });
  requests.length = 0;
  await generateCiReport({ ...base, now: new Date("2026-12-22T17:00:00Z") });
  expect(requests[0]).toMatchObject({ workflow: "ci.yml", since: "2026-09-23" });
  complete = true;
  requests.length = 0;
  await generateCiReport({ ...base, now: new Date("2026-12-22T18:00:00Z") });
  expect(requests[0]!.since).toBe("2026-09-23");
  requests.length = 0;
  await generateCiReport({ ...base, now: new Date("2026-12-22T19:00:00Z") });
  expect(requests[0]!.since).toBe("2026-12-18");
});

test("computes wall-clock and start-lag percentiles over successful first attempts, rerun and flaky rates, and Turbo hit rates", () => {
  const runs = latestAttempts(
    stored(
      exportOf("ci.yml", [
        ciRun(1, "2026-12-14T10:00:00Z", { wallMs: 100_000, startLagMs: 1_000, turbo: { hit: 8, miss: 2, bypass: 1 } }),
        ciRun(2, "2026-12-14T11:00:00Z", { wallMs: 300_000, startLagMs: 3_000, turbo: { hit: 2, miss: 8, bypass: 0 } }),
        ciRun(3, "2026-12-14T12:00:00Z", { wallMs: 200_000, startLagMs: 2_000 }),
        ciRun(4, "2026-12-14T13:00:00Z", { attempt: 2, wallMs: 50_000 }),
        ciRun(5, "2026-12-14T14:00:00Z", { conclusion: "failure", wallMs: 10_000 }),
        ciRun(6, "2026-12-14T15:00:00Z", { conclusion: "cancelled", wallMs: null, startLagMs: null }),
        ciRun(7, "2026-12-14T16:00:00Z", { conclusion: null, wallMs: null, startLagMs: null }),
      ]),
    ),
  );
  expect(bucketStats(runs)).toEqual({
    runs: 7,
    success: 4,
    failure: 1,
    cancelled: 1,
    other: 1,
    reruns: 1,
    rerunRate: 0.1429,
    flakyPasses: 1,
    timedRuns: 3,
    wallP50Ms: 200_000,
    wallP90Ms: 300_000,
    startLagP50Ms: 2_000,
    startLagP90Ms: 3_000,
    turbo: { hit: 10, miss: 10, bypass: 1, hitRate: 0.5 },
  });
  expect(bucketStats([]).wallP50Ms).toBeNull();
});

test("shares critical-path lanes over timed runs and publishes unsafe lane names as other", () => {
  const runs = stored(
    exportOf("ci.yml", [
      ciRun(1, "2026-12-14T10:00:00Z", { lastToFinish: "core / Rust and WASM core" }),
      ciRun(2, "2026-12-14T11:00:00Z", { lastToFinish: "core / Rust and WASM core" }),
      ciRun(3, "2026-12-14T12:00:00Z", { lastToFinish: "Test (unit)" }),
      ciRun(4, "2026-12-14T13:00:00Z", { lastToFinish: "<script>alert(1)</script>" }),
      ciRun(5, "2026-12-14T14:00:00Z", { conclusion: "failure", lastToFinish: "Lint" }),
      ciRun(6, "2026-12-14T15:00:00Z", { lastToFinish: "deploy (feat/secret-branch)" }),
      ciRun(7, "2026-12-14T16:00:00Z", { lastToFinish: "build 3023ea60a211a5e6" }),
    ]),
  );
  expect(laneShares(runs)).toEqual([
    { lane: "other", runs: 3, share: 0.5 },
    { lane: "core / Rust and WASM core", runs: 2, share: 0.3333 },
    { lane: "Test (unit)", runs: 1, share: 0.1667 },
  ]);
});

test("counts nightly pass streaks from scheduled runs only; skipped jobs neither extend nor break a streak", () => {
  const runs = stored(
    exportOf("kani-and-fuzz.yml", [
      nightly(1, "2026-12-10T08:23:00Z", "success", "success"),
      nightly(2, "2026-12-11T08:23:00Z", "success", "failure"),
      nightly(3, "2026-12-12T08:23:00Z", "success", "success"),
      nightly(4, "2026-12-13T08:23:00Z", "success", "skipped"),
      nightly(5, "2026-12-14T08:23:00Z", "failure", "success"),
      nightly(6, "2026-12-15T08:23:00Z", "success", "success"),
      ciRun(7, "2026-12-16T08:23:00Z", { jobs: [{ name: "Kani proofs", lane: "Kani proofs", conclusion: "failure", durationMs: 1 }] }),
    ]),
  );
  expect(jobStreak(runs, "Kani proofs")).toEqual({
    job: "Kani proofs",
    runs: 6,
    passes: 5,
    failures: 1,
    current: 1,
    longest: 4,
    lastConclusion: "success",
    lastRunDate: "2026-12-15",
  });
  expect(jobStreak(runs, "Nightly libFuzzer")).toMatchObject({ runs: 5, passes: 4, failures: 1, current: 3, longest: 3 });
  expect(jobStreak([], "Kani proofs")).toMatchObject({ runs: 0, current: 0, longest: 0, lastConclusion: null, lastRunDate: null });
  const sharded = stored(
    exportOf("kani-and-fuzz.yml", [
      ciRun(8, "2026-12-16T08:23:00Z", {
        event: "schedule",
        jobs: [
          { name: "Nightly libFuzzer (1/2)", lane: "Nightly libFuzzer", conclusion: "success", durationMs: 1 },
          { name: "Nightly libFuzzer (2/2)", lane: "Nightly libFuzzer", conclusion: "timed_out", durationMs: 1 },
        ],
      }),
    ]),
  );
  expect(jobStreak(sharded, "Nightly libFuzzer")).toMatchObject({ runs: 1, failures: 1, current: 0, lastConclusion: "timed_out" });
});

function fakeExports(byWorkflow: Record<string, unknown[]>, requests: ExportRequest[]) {
  return (request: ExportRequest): string => {
    requests.push(request);
    return exportOf(request.workflow, byWorkflow[request.workflow] ?? [], { gate: request.gate });
  };
}

function memoryRemote(): RemoteStore & { objects: Map<string, string> } {
  const objects = new Map<string, string>();
  return {
    objects,
    async read(key) {
      return objects.get(key) ?? null;
    },
    async write(key, text) {
      objects.set(key, text);
    },
  };
}

test("backfills the retention window, then merges incrementally so runs GitHub no longer lists survive", async () => {
  const dir = tempDir("ci-report-");
  const outPath = path.join(dir, "artifacts", "tearleads", "ci-timings.json");
  const cacheDir = path.join(dir, "cache");
  const requests: ExportRequest[] = [];
  const base = { outPath, cacheDir, repoDir: dir, isPublic: () => true };
  await generateCiReport({
    ...base,
    now: NOW,
    runExport: fakeExports(
      {
        "ci.yml": [ciRun(1, "2026-10-01T10:00:00Z"), ciRun(2, "2026-12-20T10:00:00Z")],
        "core.yml": [RECORDED_CORE_RUN],
        "kani-and-fuzz.yml": [nightly(3, "2026-12-19T08:23:00Z", "success", "success")],
      },
      requests,
    ),
  });
  expect(requests.map(item => [item.workflow, item.since, item.gate])).toEqual([
    ["ci.yml", "2026-09-22", "CI gate"],
    ["core.yml", "2026-09-22", null],
    ["protocol-models.yml", "2026-09-22", null],
    ["kani-and-fuzz.yml", "2026-09-22", null],
  ]);
  const storeFile = path.join(cacheDir, REPO, "ci.yml.json");
  expect(statSync(storeFile).mode & 0o777).toBe(0o600);

  requests.length = 0;
  const knownSnapshots: Record<string, string | null> = {};
  const receipt = await generateCiReport({
    ...base,
    now: new Date("2026-12-22T17:00:00Z"),
    runExport: request => {
      requests.push(request);
      knownSnapshots[request.workflow] = request.knownFile ? readFileSync(request.knownFile, "utf8") : null;
      const runs =
        request.workflow === "ci.yml" ? [ciRun(2, "2026-12-20T10:00:00Z", { attempt: 2, conclusion: "success" }), ciRun(4, "2026-12-22T10:00:00Z")] : [];
      return exportOf(request.workflow, runs, { skipped: request.workflow === "ci.yml" ? 2 : 0 });
    },
  });
  expect(requests[0]).toMatchObject({ workflow: "ci.yml", since: "2026-12-18" });
  expect(JSON.parse(knownSnapshots["ci.yml"]!)).toEqual({
    repo: REPO,
    workflow: "ci.yml",
    gate: "CI gate",
    runs: [
      { id: 2, attempt: 1, conclusion: "success" },
      { id: 1, attempt: 1, conclusion: "success" },
    ],
  });
  // Ungated workflows preserve explicit `gate: null` across disk reload so their stored runs are also passed via --known.
  expect(JSON.parse(knownSnapshots["core.yml"]!)).toEqual({
    repo: REPO,
    workflow: "core.yml",
    gate: null,
    runs: [{ id: 50598912412, attempt: 1, conclusion: "success" }],
  });
  expect(JSON.parse(knownSnapshots["kani-and-fuzz.yml"]!)).toEqual({
    repo: REPO,
    workflow: "kani-and-fuzz.yml",
    gate: null,
    runs: [{ id: 3, attempt: 1, conclusion: "success" }],
  });
  expect(knownSnapshots["protocol-models.yml"]).toBeNull();
  expect(receipt.workflows[0]).toEqual({ workflow: "ci.yml", since: "2026-12-18", fetchedRuns: 2, skippedRuns: 2, complete: true, storedRuns: 4 });

  const summary = JSON.parse(readFileSync(outPath, "utf8"));
  assertCiTimingsSummary(summary);
  const ci = summary.workflows[0]!;
  expect(ci).toMatchObject({ workflow: "ci.yml", gate: "CI gate", firstRunDate: "2026-10-01", lastRunDate: "2026-12-22" });
  expect(ci.totals).toMatchObject({ runs: 3, reruns: 1, flakyPasses: 1, timedRuns: 2 });
  expect(ci.daily.map(day => day.date)).toEqual(["2026-10-01", "2026-12-20", "2026-12-22"]);
  expect(ci.weekly.map(week => week.week)).toEqual(["2026-09-28", "2026-12-14", "2026-12-21"]);
  expect(summary.workflows.map(item => item.workflow)).toEqual(CI_WORKFLOWS.map(item => item.workflow));
  expect(summary.workflows[3]!.streaks.map(streak => [streak.job, streak.current])).toEqual([
    ["Kani proofs", 1],
    ["Nightly libFuzzer", 1],
  ]);
  const text = readFileSync(outPath, "utf8");
  for (const forbidden of ["50598912412", "156129155024", "startedAt", "pull_request", "workflow_dispatch"]) expect(text).not.toContain(forbidden);
});

test("imports saved exports offline, mirrors stores and summary to a remote, and seeds a fresh cache from it", async () => {
  const dir = tempDir("ci-report-");
  const exportFile = path.join(dir, "core.json");
  writeFileSync(exportFile, exportOf("core.yml", [RECORDED_CORE_RUN]));
  const remote = memoryRemote();
  const offline = () => {
    throw new Error("must not read GitHub");
  };
  const receipt = await generateCiReport({
    outPath: path.join(dir, "out.json"),
    cacheDir: path.join(dir, "cache-a"),
    repoDir: dir,
    imports: [exportFile],
    remote: { store: remote, prefix: "reviews" },
    isPublic: () => true,
    runExport: offline,
    now: NOW,
  });
  expect(receipt.mirroredKeys).toEqual([
    "reviews/ci-timings/v1/a2f0/tearleads/ci.yml.json",
    "reviews/ci-timings/v1/a2f0/tearleads/core.yml.json",
    "reviews/ci-timings/v1/a2f0/tearleads/protocol-models.yml.json",
    "reviews/ci-timings/v1/a2f0/tearleads/kani-and-fuzz.yml.json",
    "reviews/ci-timings/v1/a2f0/tearleads/ci-timings.json",
  ]);
  const seeded = await generateCiReport({
    outPath: path.join(dir, "out2.json"),
    cacheDir: path.join(dir, "cache-b"),
    repoDir: dir,
    remote: { store: remote, prefix: "reviews" },
    isPublic: () => true,
    runExport: request => exportOf(request.workflow, []),
    now: NOW,
  });
  expect(seeded.workflows[1]).toMatchObject({ workflow: "core.yml", since: "2026-12-18", fetchedRuns: 0, skippedRuns: 0, storedRuns: 1 });

  const unknown = path.join(dir, "other.json");
  writeFileSync(unknown, exportOf("deploy.yml", []));
  await expect(
    generateCiReport({ outPath: path.join(dir, "x.json"), cacheDir: dir, repoDir: dir, imports: [unknown], isPublic: () => true, runExport: offline }),
  ).rejects.toThrow("does not track");
});

test("refuses to publish for a repository GitHub does not report as public, and leaves the old summary", async () => {
  const dir = tempDir("ci-report-");
  const outPath = path.join(dir, "out.json");
  writeFileSync(outPath, "previous\n");
  await expect(
    generateCiReport({ outPath, cacheDir: dir, repoDir: dir, isPublic: () => false, runExport: request => exportOf(request.workflow, []) }),
  ).rejects.toThrow("not report a2f0/tearleads as public");
  expect(readFileSync(outPath, "utf8")).toBe("previous\n");
});

test("the closed schema rejects added, missing, and retyped fields at every depth", async () => {
  const dir = tempDir("ci-report-");
  const outPath = path.join(dir, "out.json");
  await generateCiReport({
    outPath,
    cacheDir: dir,
    repoDir: dir,
    isPublic: () => true,
    now: NOW,
    runExport: request => exportOf(request.workflow, request.workflow === "ci.yml" ? [ciRun(1, "2026-12-14T10:00:00Z")] : []),
  });
  const summary = JSON.parse(readFileSync(outPath, "utf8"));
  expect(() => assertCiTimingsSummary(summary)).not.toThrow();
  expect(() => assertCiTimingsSummary({ ...summary, branch: "main" })).toThrow("Forbidden field 'ci-timings.branch'");
  const extraDay = structuredClone(summary);
  extraDay.workflows[0].daily[0].headSha = "abc";
  expect(() => assertCiTimingsSummary(extraDay)).toThrow("Forbidden field 'ci-timings.workflows[0].daily[0].headSha'");
  const missing = structuredClone(summary);
  delete missing.workflows[0].totals.reruns;
  expect(() => assertCiTimingsSummary(missing)).toThrow("Missing field 'ci-timings.workflows[0].totals.reruns'");
  const retyped = structuredClone(summary);
  retyped.workflows[0].totals.wallP50Ms = "fast";
  expect(() => assertCiTimingsSummary(retyped)).toThrow("must be an integer");
  expect(() => assertCiTimingsSummary({ ...summary, schemaVersion: 2 })).toThrow("schemaVersion must be 1");
  expect(() => assertMatches(obj({ name: str(/^a+$/), count: int }), { name: "b", count: 1 })).toThrow("matching");
});

test("defaults to the shared artifacts folder and rejects bad arguments", async () => {
  expect(defaultCiTimingsPath({ MATRIX_ARTIFACTS_DIR: "/tmp/store" })).toBe("/tmp/store/tearleads/ci-timings.json");
  expect(defaultCiTimingsPath({ MATRIX_ARTIFACTS_DIR: "/tmp/store" }, "a2f0/balebase")).toBe("/tmp/store/balebase/ci-timings.json");
  expect(() => defaultCiTimingsPath({ MATRIX_ARTIFACTS_DIR: "/tmp/store" }, "someone/tearleads")).toThrow("--out is required");
  expect(() => defaultCiTimingsPath({ MATRIX_ARTIFACTS_DIR: "/tmp/store" }, "A2F0/tearleads")).toThrow("--out is required");
  expect(() => defaultCiTimingsPath({ MATRIX_ARTIFACTS_DIR: "/tmp/store" }, "a2f0/..")).toThrow("--repo must be owner/name");
  const ownedStore = tempDir("ci-owner-store-");
  mkdirSync(path.join(ownedStore, "balebase"), { recursive: true });
  writeFileSync(path.join(ownedStore, "balebase", "repository.json"), JSON.stringify({ repo: "a2f0/other" }));
  expect(() => defaultCiTimingsPath({ MATRIX_ARTIFACTS_DIR: ownedStore }, "a2f0/balebase")).toThrow("belongs to 'a2f0/other'");
  writeFileSync(path.join(ownedStore, "balebase", "repository.json"), "{broken");
  expect(() => defaultCiTimingsPath({ MATRIX_ARTIFACTS_DIR: ownedStore }, "a2f0/balebase")).toThrow("Invalid '");
  writeFileSync(path.join(ownedStore, "balebase", "repository.json"), JSON.stringify({}));
  expect(() => defaultCiTimingsPath({ MATRIX_ARTIFACTS_DIR: ownedStore }, "a2f0/balebase")).toThrow("missing valid 'repo' field");

  expect(defaultCiTimingsPath({}).endsWith(path.join("matrix-artifacts", "tearleads", "ci-timings.json"))).toBe(true);
  expect(parseWorkflowFlags(["ci.yml"], "a2f0/tearleads")).toEqual([{ workflow: "ci.yml", gate: "CI gate", streakJobs: [] }]);
  expect(parseWorkflowFlags(["ci.yml"], "a2f0/balebase")).toEqual([{ workflow: "ci.yml", gate: null, streakJobs: [] }]);
  expect(await runCli(["--since", "yesterday"])).toBe(1);
  expect(await runCli(["--repo", "bad-slug"])).toBe(1);
  expect(await runCli(["--repo", "a2f0/.."])).toBe(1);
  expect(await runCli(["--workflow", "../evil.yml"])).toBe(1);
  expect(await runCli(["extra"])).toBe(1);
  expect(await runCli(["--import", "x.json", "--since", "2026-12-01"])).toBe(1);
  expect(await runCli(["--import", path.join(tempDir("ci-report-"), "missing.json")])).toBe(1);

  const captureCliStderr = async (argv: string[]): Promise<{ code: number; stderr: string }> => {
    const errors: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      errors.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;
    try {
      return { code: await runCli(argv), stderr: errors.join("") };
    } finally {
      process.stderr.write = origWrite;
    }
  };

  const missingMirror = await captureCliStderr(["--r2-env-file", path.join(tempDir("ci-report-"), "r2.env")]);
  expect(missingMirror.code).toBe(1);
  expect(missingMirror.stderr).toContain("--r2-env-file requires --mirror-r2.");

  const subsetNoOut = await captureCliStderr(["--workflow", "ci.yml"]);
  expect(subsetNoOut.code).toBe(1);
  expect(subsetNoOut.stderr).toContain("--workflow selects a subset");

  const subsetMirror = await captureCliStderr(["--workflow", "ci.yml", "--out", path.join(tempDir("ci-sub-"), "out.json"), "--mirror-r2"]);
  expect(subsetMirror.code).toBe(1);
  expect(subsetMirror.stderr).toContain("--mirror-r2 cannot be combined with a partial or unverified --workflow set");

  // Unverified --workflow set (no local .github/workflows in --repo-dir) must also require --out and refuse --mirror-r2.
  const emptyCheckout = tempDir("ci-empty-");
  const unverifiedNoOut = await captureCliStderr(["--repo", "a2f0/balebase", "--repo-dir", emptyCheckout, "--workflow", "ci.yml"]);
  expect(unverifiedNoOut.code).toBe(1);
  expect(unverifiedNoOut.stderr).toContain("--workflow selects a subset (or unverified set)");

  const unverifiedMirror = await captureCliStderr([
    "--repo",
    "a2f0/balebase",
    "--repo-dir",
    emptyCheckout,
    "--workflow",
    "ci.yml",
    "--out",
    path.join(emptyCheckout, "out.json"),
    "--mirror-r2",
  ]);
  expect(unverifiedMirror.code).toBe(1);
  expect(unverifiedMirror.stderr).toContain("--mirror-r2 cannot be combined with a partial or unverified --workflow set");

  const foreignNoRepoDir = await captureCliStderr(["--repo", "someone/tearleads", "--out", path.join(emptyCheckout, "foreign.json")]);
  expect(foreignNoRepoDir.code).toBe(1);
  expect(foreignNoRepoDir.stderr).toContain("--repo-dir is required for repositories outside 'a2f0/'");

  // Generalizing to another public repository discovers .github/workflows/*.yml and scopes R2 keys.
  const otherDir = tempDir("ci-report-other-");
  mkdirSync(path.join(otherDir, ".github", "workflows"), { recursive: true });
  writeFileSync(path.join(otherDir, ".github", "workflows", "ci.yml"), "name: CI\n");
  const writtenKeys: string[] = [];
  const otherOut = path.join(otherDir, "ci-timings.json");
  const otherReceipt = await generateCiReport({
    repo: "a2f0/balebase",
    outPath: otherOut,
    cacheDir: path.join(otherDir, "cache"),
    repoDir: otherDir,
    now: NOW,
    isPublic: repo => repo === "a2f0/balebase",
    runExport: request => exportOf(request.workflow, [ciRun(1, "2026-12-14T10:00:00Z")], { repo: "a2f0/balebase" }),
    remote: {
      prefix: "metrics",
      store: {
        read: async () => null,
        write: async key => {
          writtenKeys.push(key);
        },
      },
    },
  });
  expect(otherReceipt.workflows.map(item => item.workflow)).toEqual(["ci.yml"]);
  expect(writtenKeys).toEqual(["metrics/ci-timings/v1/a2f0/balebase/ci.yml.json", "metrics/ci-timings/v1/a2f0/balebase/ci-timings.json"]);
  expect(JSON.parse(readFileSync(otherOut, "utf8")).repo).toBe("a2f0/balebase");

  // Explicit --workflow ci.yml for a non-tearleads repository must not inherit Tearleads' "CI gate" preset.
  const otherRequests: ExportRequest[] = [];
  await generateCiReport({
    repo: "a2f0/balebase",
    workflows: parseWorkflowFlags(["ci.yml"], "a2f0/balebase"),
    outPath: path.join(otherDir, "explicit.json"),
    cacheDir: path.join(otherDir, "cache-explicit"),
    repoDir: otherDir,
    now: NOW,
    isPublic: repo => repo === "a2f0/balebase",
    runExport: request => {
      otherRequests.push(request);
      return exportOf(request.workflow, [ciRun(1, "2026-12-14T10:00:00Z")], { repo: "a2f0/balebase" });
    },
  });
  expect(otherRequests).toMatchObject([{ workflow: "ci.yml", gate: null, since: "2026-09-22", turboCache: false, repoDir: otherDir, knownFile: null }]);
});

test("checkpoints streamed runs with pendingSince when an export fails mid-stream and parses JSONL records", async () => {
  const dir = tempDir("ci-checkpoint-");
  const cacheDir = path.join(dir, "cache");
  const outPath = path.join(dir, "out.json");
  const gatedRun = stored(exportOf("ci.yml", [ciRun(1, "2026-12-20T10:00:00Z", { turbo: { hit: 2, miss: 1, bypass: 0 } })], { gate: "CI gate" }))[0]!;
  const legacyRun: StoredRun = { ...gatedRun, id: 3, gate: undefined };
  const oldGateRun: StoredRun = { ...gatedRun, id: 4, gate: "Old gate" };
  const unfinishedRun = stored(exportOf("ci.yml", [ciRun(2, "2026-12-20T11:00:00Z", { conclusion: null })], { gate: "CI gate" }))[0]!;
  // Legacy runs (no gate), other-gate runs, and unfinished runs are excluded from --known; matching-gate finished runs are kept.
  expect(serializeKnownRuns({ schemaVersion: 1, repo: REPO, workflow: "ci.yml", pendingSince: null, runs: [legacyRun, oldGateRun] }, "CI gate")).toBeNull();
  const knownPayload = serializeKnownRuns(
    { schemaVersion: 1, repo: REPO, workflow: "ci.yml", pendingSince: null, runs: [gatedRun, legacyRun, oldGateRun, unfinishedRun] },
    "CI gate",
  );
  expect(JSON.parse(knownPayload!)).toEqual({
    repo: REPO,
    workflow: "ci.yml",
    gate: "CI gate",
    runs: [{ id: 1, attempt: 1, conclusion: "success", turbo: { hit: 2, miss: 1, bypass: 0 } }],
  });

  // Merging a gated run with a legacy ungated copy of equal timestamp keeps gate provenance.
  expect(mergeRuns([gatedRun], [legacyRun.id === gatedRun.id ? legacyRun : { ...gatedRun, gate: undefined }])[0]!.gate).toBe("CI gate");
  expect(mergeRuns([oldGateRun], [{ ...oldGateRun, gate: "Merge gate" }])[0]!.gate).toBe("Merge gate");

  // JSONL line parsing validates repo/workflow, attaches per-run gate, and extracts summary metadata.
  const parsedRun = parseTimingsJsonlLine(
    JSON.stringify({ type: "run", repo: REPO, workflow: "ci.yml", gate: "CI gate", run: ciRun(9, "2026-12-21T10:00:00Z") }),
    REPO,
    "ci.yml",
    "stream",
  );
  expect(parsedRun).toMatchObject({ type: "run", run: { id: 9, attempt: 1, conclusion: "success", gate: "CI gate" } });
  const parsedSummary = parseTimingsJsonlLine(
    JSON.stringify({ type: "summary", schemaVersion: 1, repo: REPO, workflow: "ci.yml", since: "2026-12-18", complete: true, skipped: 5 }),
    REPO,
    "ci.yml",
    "stream",
  );
  expect(parsedSummary).toEqual({ type: "summary", since: "2026-12-18", complete: true, skipped: 5 });
  expect(() =>
    parseTimingsJsonlLine(
      JSON.stringify({ type: "run", repo: "a2f0/other", workflow: "ci.yml", run: ciRun(9, "2026-12-21T10:00:00Z") }),
      REPO,
      "ci.yml",
      "stream",
    ),
  ).toThrow("describes a2f0/other");

  // Mid-stream failure persists received runs with their per-run gate and marks pendingSince so retries skip saved runs.
  const streamed = stored(exportOf("ci.yml", [ciRun(10, "2026-12-21T12:00:00Z"), ciRun(11, "2026-12-21T13:00:00Z")], { gate: "CI gate" }));
  await expect(
    generateCiReport({
      outPath,
      cacheDir,
      repoDir: dir,
      workflows: [{ workflow: "ci.yml", gate: "CI gate", streakJobs: [] }],
      now: NOW,
      isPublic: () => true,
      runExport: request => {
        request.onRun?.(streamed[0]!);
        request.onRun?.(streamed[1]!);
        throw new Error("simulated timeout");
      },
    }),
  ).rejects.toThrow("simulated timeout");

  const checkpointed = readRunStore(path.join(cacheDir, REPO, "ci.yml.json"), REPO, "ci.yml");
  expect(checkpointed.pendingSince).toBe("2026-09-22");
  expect(checkpointed.runs.map(item => [item.id, item.gate])).toEqual([
    [11, "CI gate"],
    [10, "CI gate"],
  ]);

  // A subsequent successful run resumes from pendingSince and passes the checkpointed runs in knownFile.
  let resumedSince = "";
  let resumedKnown: { runs: { id: number; attempt: number }[] } | null = null;
  await generateCiReport({
    outPath,
    cacheDir,
    repoDir: dir,
    workflows: [{ workflow: "ci.yml", gate: "CI gate", streakJobs: [] }],
    now: NOW,
    isPublic: () => true,
    runExport: request => {
      resumedSince = request.since;
      resumedKnown = request.knownFile ? JSON.parse(readFileSync(request.knownFile, "utf8")) : null;
      return exportOf("ci.yml", [ciRun(12, "2026-12-21T14:00:00Z")], { gate: request.gate, since: request.since, complete: true, skipped: 2 });
    },
  });
  expect(resumedSince).toBe("2026-09-22");
  expect(resumedKnown!.runs.map(item => item.id)).toEqual([11, 10]);
  const finished = readRunStore(path.join(cacheDir, REPO, "ci.yml.json"), REPO, "ci.yml");
  expect(finished.pendingSince).toBeNull();
  expect(finished.runs.map(item => [item.id, item.gate])).toEqual([
    [12, "CI gate"],
    [11, "CI gate"],
    [10, "CI gate"],
  ]);

  // Explicit --since bypasses --known so callers can re-fetch and repair stored timings.
  let forcedKnown: string | null = "unset";
  await generateCiReport({
    outPath,
    cacheDir,
    repoDir: dir,
    workflows: [{ workflow: "ci.yml", gate: "CI gate", streakJobs: [] }],
    since: "2026-12-20",
    now: NOW,
    isPublic: () => true,
    runExport: request => {
      forcedKnown = request.knownFile;
      return exportOf("ci.yml", [], { gate: request.gate, since: request.since, complete: true });
    },
  });
  expect(forcedKnown).toBeNull();

  // Gate change followed by an incomplete export refreshes only the returned run; untouched runs keep their old gate and are NOT skipped on resume.
  let gateChangeKnown: string | null = "unset";
  await generateCiReport({
    outPath,
    cacheDir,
    repoDir: dir,
    workflows: [{ workflow: "ci.yml", gate: "Merge gate", streakJobs: [] }],
    now: NOW,
    isPublic: () => true,
    runExport: request => {
      gateChangeKnown = request.knownFile;
      return exportOf("ci.yml", [ciRun(12, "2026-12-21T14:00:00Z", { wallMs: 420_000 })], { gate: request.gate, since: request.since, complete: false });
    },
  });
  expect(gateChangeKnown).toBeNull();
  const afterPartialGateChange = readRunStore(path.join(cacheDir, REPO, "ci.yml.json"), REPO, "ci.yml");
  expect(afterPartialGateChange.pendingSince).toBe("2026-12-19");
  expect(afterPartialGateChange.runs.map(item => [item.id, item.gate])).toEqual([
    [12, "Merge gate"],
    [11, "CI gate"],
    [10, "CI gate"],
  ]);
  let resumeGateKnown: { runs: { id: number }[] } | null = null;
  await generateCiReport({
    outPath,
    cacheDir,
    repoDir: dir,
    workflows: [{ workflow: "ci.yml", gate: "Merge gate", streakJobs: [] }],
    now: NOW,
    isPublic: () => true,
    runExport: request => {
      resumeGateKnown = request.knownFile ? JSON.parse(readFileSync(request.knownFile, "utf8")) : null;
      return exportOf("ci.yml", [ciRun(11, "2026-12-21T13:00:00Z"), ciRun(10, "2026-12-21T12:00:00Z")], {
        gate: request.gate,
        since: request.since,
        complete: true,
        skipped: 1,
      });
    },
  });
  // Only run 12 (already refreshed under "Merge gate") is passed in --known; old-gate runs 11 and 10 are NOT skipped.
  expect(resumeGateKnown!.runs.map(item => item.id)).toEqual([12]);

  // Periodic checkpoint flushes to disk once 25 streamed runs arrive, before the export returns.
  const batchDir = tempDir("ci-periodic-");
  const batchCache = path.join(batchDir, "cache");
  let midRunStoreCount = 0;
  let midRunPending: string | null = null;
  const batchRuns = stored(
    exportOf(
      "ci.yml",
      Array.from({ length: 25 }, (_, index) => ciRun(200 + index, "2026-12-21T10:00:00Z")),
      { gate: "CI gate" },
    ),
  );
  await generateCiReport({
    outPath: path.join(batchDir, "out.json"),
    cacheDir: batchCache,
    repoDir: batchDir,
    workflows: [{ workflow: "ci.yml", gate: "CI gate", streakJobs: [] }],
    now: NOW,
    isPublic: () => true,
    runExport: request => {
      for (const item of batchRuns) request.onRun?.(item);
      const mid = readRunStore(path.join(batchCache, REPO, "ci.yml.json"), REPO, "ci.yml");
      midRunStoreCount = mid.runs.length;
      midRunPending = mid.pendingSince;
      return exportOf("ci.yml", [], { gate: request.gate, since: request.since, complete: true });
    },
  });
  expect(midRunStoreCount).toBe(25);
  expect(midRunPending as string | null).toBe("2026-09-22");
});

test(
  "checkpoints progress, removes temp known file, and exits cleanly on SIGTERM mid-stream",
  async () => {
    const dir = tempDir("ci-sigterm-");
    const repoDir = path.join(dir, "repo");
    const cacheDir = path.join(dir, "cache");
    const outPath = path.join(dir, "ci-timings.json");
    const binDir = path.join(dir, "bin");
    const childTmp = path.join(dir, "tmp");
    const readyFile = path.join(dir, "blocked-on-126");
    mkdirSync(repoDir);
    mkdirSync(binDir);
    mkdirSync(childTmp);
    gitInit(repoDir);

    // Derive run dates from the real clock so the test stays inside the 90-day retention window on any future date.
    const todayMs = Date.now();
    const yesterday = new Date(todayMs - 86_400_000);
    const seedTime = `${yesterday.toISOString().slice(0, 10)}T10:00:00Z`;
    const freshTime = `${new Date(todayMs).toISOString().slice(0, 10)}T10:00:00Z`;
    const expectedPending = new Date(Date.parse(seedTime) - LOOKBACK_DAYS * 86_400_000).toISOString().slice(0, 10);

    // Seed an existing run with matching gate so ci:report creates a temporary ci-report-known-* directory.
    mkdirSync(path.join(cacheDir, REPO), { recursive: true });
    const seedRun = stored(exportOf("ci.yml", [ciRun(100, seedTime)], { gate: "CI gate" }))[0]!;
    writeFileSync(
      path.join(cacheDir, REPO, "ci.yml.json"),
      JSON.stringify({ schemaVersion: 1, repo: REPO, workflow: "ci.yml", pendingSince: null, runs: [seedRun] }),
    );

    const listed = (id: number, createdAt: string) => ({
      id,
      status: "completed",
      event: "pull_request",
      attempt: 1,
      conclusion: "success",
      createdAt,
      startedAt: createdAt,
      updatedAt: createdAt,
    });
    const gateJobs = (id: number, start: string, end: string) => [
      { id: id * 10, name: "Lint", conclusion: "success", startedAt: start, completedAt: end, createdAt: start },
      { id: id * 10 + 1, name: "CI gate", conclusion: "success", startedAt: end, completedAt: end, createdAt: start },
    ];
    // Stream 25 runs (225..201) to trigger a deterministic periodic checkpoint, then block on run 126.
    const freshIds = Array.from({ length: 25 }, (_, index) => 225 - index);
    const endTime = new Date(Date.parse(freshTime) + 300_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const jobs: Record<string, unknown[]> = Object.fromEntries(freshIds.map(id => [`${id}/attempts/1`, gateJobs(id, freshTime, endTime)]));
    const stateFile = path.join(dir, "gh-state.json");
    writeFileSync(
      stateFile,
      JSON.stringify({
        runs: [...freshIds.map(id => listed(id, freshTime)), listed(126, freshTime), listed(100, seedTime)],
        jobs,
      }),
    );

    writeFileSync(
      path.join(binDir, "gh"),
      `#!${process.execPath}
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const state = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, "utf8"));
const target = args.find(arg => arg.startsWith("repos/")) ?? "";
if (args[0] === "repo") {
  console.log(JSON.stringify({ nameWithOwner: ${JSON.stringify(REPO)}, isPrivate: false, defaultBranchRef: { name: "main" }, url: "https://github.com/a2f0/tearleads", sshUrl: "git@github.com:a2f0/tearleads.git" }));
} else if (/\\/actions\\/workflows\\/[^/]+\\/runs\\?/.test(target)) {
  const page = new URLSearchParams(target.split("?")[1]).get("page");
  console.log(JSON.stringify(page === "1" ? { total: state.runs.length, runs: state.runs } : { total: state.runs.length, runs: [] }));
} else if (/\\/actions\\/runs\\/126\\/attempts\\/1\\/jobs/.test(target)) {
  writeFileSync(${JSON.stringify(readyFile)}, "ready\\n");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
} else if (/\\/actions\\/runs\\/\\d+\\/attempts\\/\\d+\\/jobs/.test(target)) {
  const key = target.match(/runs\\/(\\d+\\/attempts\\/\\d+)\\/jobs/)[1];
  for (const job of state.jobs[key] ?? []) console.log(JSON.stringify(job));
} else {
  console.error("unexpected gh call: " + args.join(" "));
  process.exit(1);
}
`,
    );
    chmodSync(path.join(binDir, "gh"), 0o755);

    const storePath = path.join(cacheDir, REPO, "ci.yml.json");
    const cliScript = path.resolve(import.meta.dir, "..", "scripts", "reports", "ciReport.ts");
    const child = spawn(process.execPath, [cliScript, "--workflow", "ci.yml", "--repo-dir", repoDir, "--cache-dir", cacheDir, "--out", outPath], {
      env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}`, TMPDIR: childTmp },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    try {
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        if (existsSync(readyFile) && readRunStore(storePath, REPO, "ci.yml").runs.length >= 26) break;
        await Bun.sleep(25);
      }
      expect(existsSync(readyFile)).toBe(true);
      expect(readdirSync(childTmp).filter(name => name.startsWith("ci-report-known-"))).toHaveLength(1);
      child.kill("SIGTERM");
      const result = await closed;
      expect(result.signal).toBe("SIGTERM");
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }

    const saved = readRunStore(storePath, REPO, "ci.yml");
    expect(saved.runs.map(item => item.id)).toEqual([...freshIds, 100]);
    expect(saved.runs.every(item => item.gate === "CI gate")).toBe(true);
    expect(saved.pendingSince).toBe(expectedPending);
    expect(readdirSync(childTmp).filter(name => name.startsWith("ci-report-known-"))).toEqual([]);
  },
  SPAWNS,
);

test(
  "flushes fewer than 25 buffered runs and cleans temp known dir on SIGTERM",
  async () => {
    const dir = tempDir("ci-sigterm-unflushed-");
    const cacheDir = path.join(dir, "cache");
    const childTmp = path.join(dir, "tmp");
    const readyFile = path.join(dir, "buffered-ready");
    mkdirSync(path.join(cacheDir, REPO), { recursive: true });
    mkdirSync(childTmp);

    const todayMs = Date.now();
    const seedTime = `${new Date(todayMs - 86_400_000).toISOString().slice(0, 10)}T10:00:00Z`;
    const freshTime = `${new Date(todayMs).toISOString().slice(0, 10)}T10:00:00Z`;
    const expectedPending = new Date(Date.parse(seedTime) - LOOKBACK_DAYS * 86_400_000).toISOString().slice(0, 10);
    const seedRun = stored(exportOf("ci.yml", [ciRun(100, seedTime)], { gate: "CI gate" }))[0]!;
    writeFileSync(
      path.join(cacheDir, REPO, "ci.yml.json"),
      JSON.stringify({ schemaVersion: 1, repo: REPO, workflow: "ci.yml", pendingSince: null, runs: [seedRun] }),
    );

    const driver = path.join(dir, "driver.ts");
    const reportModule = path.resolve(import.meta.dir, "..", "scripts", "reports", "ci", "report.ts");
    writeFileSync(
      driver,
      `import { writeFileSync } from "node:fs";
import { generateCiReport } from ${JSON.stringify(reportModule)};
setInterval(() => {}, 60_000);
await generateCiReport({
  outPath: ${JSON.stringify(path.join(dir, "out.json"))},
  cacheDir: ${JSON.stringify(cacheDir)},
  repoDir: ${JSON.stringify(dir)},
  workflows: [{ workflow: "ci.yml", gate: "CI gate", streakJobs: [] }],
  isPublic: () => true,
  runExport: async request => {
    request.onRun?.({
      id: 901, attempt: 1, event: "pull_request", conclusion: "success",
      createdAt: ${JSON.stringify(freshTime)}, updatedAt: ${JSON.stringify(freshTime)}, gate: "CI gate",
      wallMs: 60000, startLagMs: 1000, lastToFinish: "Lint", turbo: null, jobs: [],
    });
    writeFileSync(${JSON.stringify(readyFile)}, "ready\\n");
    await new Promise(() => {});
    return "";
  },
});
`,
    );
    const child = spawn(process.execPath, [driver], { env: { ...process.env, TMPDIR: childTmp }, stdio: ["ignore", "pipe", "pipe"] });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    try {
      const deadline = Date.now() + 15_000;
      while (!existsSync(readyFile) && Date.now() < deadline) await Bun.sleep(20);
      expect(existsSync(readyFile)).toBe(true);
      // Confirm periodic flush has NOT written run 901 yet; only SIGTERM's onInterrupt flush will save it.
      expect(readRunStore(path.join(cacheDir, REPO, "ci.yml.json"), REPO, "ci.yml").runs.map(item => item.id)).toEqual([100]);
      expect(readdirSync(childTmp).filter(name => name.startsWith("ci-report-known-"))).toHaveLength(1);
      child.kill("SIGTERM");
      expect((await closed).signal).toBe("SIGTERM");
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    const saved = readRunStore(path.join(cacheDir, REPO, "ci.yml.json"), REPO, "ci.yml");
    expect(saved.runs.map(item => item.id)).toEqual([901, 100]);
    expect(saved.pendingSince).toBe(expectedPending);
    expect(readdirSync(childTmp).filter(name => name.startsWith("ci-report-known-"))).toEqual([]);
  },
  SPAWNS,
);

test(
  "streams from real agent-tool --jsonl, skips known runs on refresh, and checkpoints progress on mid-stream failure",
  async () => {
    const dir = tempDir("ci-e2e-");
    const repoDir = path.join(dir, "repo");
    const cacheDir = path.join(dir, "cache");
    const outPath = path.join(dir, "ci-timings.json");
    const binDir = path.join(dir, "bin");
    mkdirSync(repoDir);
    mkdirSync(binDir);
    gitInit(repoDir);

    const stateFile = path.join(dir, "gh-state.json");
    const callsFile = path.join(dir, "gh-calls.log");
    const saveState = (state: Record<string, unknown>) => writeFileSync(stateFile, JSON.stringify(state));
    const readJobCalls = (): string[] =>
      readFileSync(callsFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .flatMap(line => JSON.parse(line) as string[])
        .filter(arg => /\/attempts\/\d+\/jobs/.test(arg));

    writeFileSync(
      path.join(binDir, "gh"),
      `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const state = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, "utf8"));
appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(args) + "\\n");
const target = args.find(arg => arg.startsWith("repos/")) ?? "";
if (args[0] === "repo") {
  console.log(JSON.stringify({ nameWithOwner: ${JSON.stringify(REPO)}, isPrivate: false, defaultBranchRef: { name: "main" }, url: "https://github.com/a2f0/tearleads", sshUrl: "git@github.com:a2f0/tearleads.git" }));
} else if (/\\/actions\\/workflows\\/[^/]+\\/runs\\?/.test(target)) {
  const page = new URLSearchParams(target.split("?")[1]).get("page");
  console.log(JSON.stringify(page === "1" ? { total: state.runs.length, runs: state.runs } : { total: state.runs.length, runs: [] }));
} else if (/\\/actions\\/runs\\/\\d+\\/attempts\\/\\d+\\/jobs/.test(target)) {
  const key = target.match(/runs\\/(\\d+\\/attempts\\/\\d+)\\/jobs/)[1];
  if (state.failKey === key) { console.error("gh: HTTP 403 forbidden"); process.exit(1); }
  for (const job of state.jobs[key] ?? []) console.log(JSON.stringify(job));
} else {
  console.error("unexpected gh call: " + args.join(" "));
  process.exit(1);
}
`,
    );
    chmodSync(path.join(binDir, "gh"), 0o755);

    const listed = (id: number, createdAt: string) => ({
      id,
      status: "completed",
      event: "pull_request",
      attempt: 1,
      conclusion: "success",
      createdAt,
      startedAt: createdAt,
      updatedAt: createdAt,
    });
    const gateJobs = (id: number, start: string, end: string) => [
      { id: id * 10, name: "Lint", conclusion: "success", startedAt: start, completedAt: end, createdAt: start },
      { id: id * 10 + 1, name: "CI gate", conclusion: "success", startedAt: end, completedAt: end, createdAt: start },
    ];

    const savedPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${savedPath}`;
    try {
      // First run: fails on older run 101 after newer run 102 already streamed, checkpointing 102 + pendingSince.
      saveState({
        runs: [listed(102, "2026-12-21T12:00:00Z"), listed(101, "2026-12-20T12:00:00Z")],
        jobs: { "102/attempts/1": gateJobs(102, "2026-12-21T12:00:00Z", "2026-12-21T12:05:00Z") },
        failKey: "101/attempts/1",
      });
      await expect(
        generateCiReport({
          outPath,
          cacheDir,
          repoDir,
          workflows: [{ workflow: "ci.yml", gate: "CI gate", streakJobs: [] }],
          now: NOW,
        }),
      ).rejects.toThrow("exited 1");

      const midStore = readRunStore(path.join(cacheDir, REPO, "ci.yml.json"), REPO, "ci.yml");
      expect(midStore.runs.map(item => item.id)).toEqual([102]);
      expect(midStore.pendingSince).toBe("2026-09-22");

      // Second run: skips 102 via --known, fetches only 101, clears pendingSince, and writes ci-timings.json.
      writeFileSync(callsFile, "");
      saveState({
        runs: [listed(102, "2026-12-21T12:00:00Z"), listed(101, "2026-12-20T12:00:00Z")],
        jobs: {
          "101/attempts/1": gateJobs(101, "2026-12-20T12:00:00Z", "2026-12-20T12:04:00Z"),
          "102/attempts/1": gateJobs(102, "2026-12-21T12:00:00Z", "2026-12-21T12:05:00Z"),
        },
      });
      const receipt = await generateCiReport({
        outPath,
        cacheDir,
        repoDir,
        workflows: [{ workflow: "ci.yml", gate: "CI gate", streakJobs: [] }],
        now: NOW,
      });
      expect(receipt.workflows[0]).toEqual({
        workflow: "ci.yml",
        since: "2026-09-22",
        fetchedRuns: 1,
        skippedRuns: 1,
        complete: true,
        storedRuns: 2,
      });
      expect(readJobCalls()).toEqual([`repos/${REPO}/actions/runs/101/attempts/1/jobs?per_page=100`]);
      expect(readRunStore(path.join(cacheDir, REPO, "ci.yml.json"), REPO, "ci.yml").pendingSince).toBeNull();
    } finally {
      process.env.PATH = savedPath;
    }
  },
  SPAWNS,
);
