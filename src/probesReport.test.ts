import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { mergeNightlyProbesHistories } from "../scripts/reports/probes/merge";
import {
  type CollectorRequest,
  defaultNightlyProbesPath,
  parseCollectorReceipt,
  probesRemoteKey,
  type RemoteStore,
  resolveMiseToolEnv,
  run as runCli,
  runProbesReport,
  runTearleadsCollector,
} from "../scripts/reports/probes/report";
import { assertNightlyProbesHistory, type NightlyProbeRun, type NightlyProbesHistory } from "../scripts/reports/probes/schema";
import { tempDir } from "./testFixtures";

const REV_A = "dcb2f560abc51e823895437601a8ccca104e03fe";
const REV_B = "1111111111111111111111111111111111111111";
const REV_C = "2222222222222222222222222222222222222222";

function makeRun(overrides: Partial<NightlyProbeRun> = {}): NightlyProbeRun {
  return {
    date: "2026-12-21",
    recordedAt: "2026-12-21T21:44:55.649Z",
    revision: REV_A,
    status: "ok",
    wasmSize: {
      status: "ok",
      crypto: {
        rawBytes: 1_381_252,
        gzipBytes: 482_908,
        topCrates: [
          { crate: "tearleads_core::keying", bytes: 319_527 },
          { crate: "tearleads_proto::v1", bytes: 107_201 },
          { crate: "core", bytes: 100_177 },
          { crate: "alloc", bytes: 95_704 },
          { crate: "tearleads_proto::client", bytes: 61_280 },
          { crate: "tearleads_core::handlers", bytes: 54_152 },
          { crate: "tearleads_proto::viewmodels", bytes: 50_462 },
          { crate: "prost", bytes: 35_986 },
        ],
      },
      engine: {
        rawBytes: 7_044_171,
        gzipBytes: 2_389_023,
        topCrates: [
          { crate: "tearleads_engine", bytes: 1_823_577 },
          { crate: "loro_internal", bytes: 784_069 },
        ],
      },
    },
    engineWorker: {
      status: "ok",
      bundleGzipBytes: 3_004_848,
      browsers: [
        {
          browser: "chromium",
          coldOpenMigrateMs: 199.5,
          warmFtsMs: 0.877,
          warmCrdtMs: 0.163,
          warmPkMs: 0.075,
          writeTxMs: 13.75,
          wasmMemoryBytes: 10_223_616,
          jsHeapBytes: 5_444_620,
        },
        {
          browser: "firefox",
          coldOpenMigrateMs: 213,
          warmFtsMs: 1.125,
          warmCrdtMs: 0.25,
          warmPkMs: 0.15,
          writeTxMs: 6,
          wasmMemoryBytes: 10_223_616,
          jsHeapBytes: null,
        },
        {
          browser: "webkit",
          coldOpenMigrateMs: 272,
          warmFtsMs: 0.85,
          warmCrdtMs: 0.225,
          warmPkMs: 0.125,
          writeTxMs: 3,
          wasmMemoryBytes: 10_223_616,
          jsHeapBytes: null,
        },
      ],
    },
    liveSites: {
      status: "ok",
      sites: [
        {
          url: "https://tearleads.com",
          readyMedianMs: 445,
          readyMinMs: 294,
          readyMaxMs: 6476,
          requests: 63,
          transferredBytes: 330_662,
          networkDoneMs: 6468,
          runs: 5,
        },
        {
          url: "https://app.tearleads.com",
          readyMedianMs: 1490,
          readyMinMs: 1388,
          readyMaxMs: 1990,
          requests: 4,
          transferredBytes: 2_213_604,
          networkDoneMs: 1286,
          runs: 5,
        },
      ],
    },
    inventory: {
      status: "ok",
      postgresTables: 58,
      postgresIndexes: 180,
      sqliteTables: 0,
      openApiOperations: 104,
      canaryBudgetsPassing: true,
      canaryBudgetViolations: 0,
    },
    canaries: {
      status: "ok",
      passedPhases: 36,
      failedPhases: 0,
      totalRequests: 208,
      totalRequestBytes: 2_471_255,
      totalResponseBytes: 3_151_704,
      totalStatements: 12_995,
      totalWallMs: 65_321,
    },
    ...overrides,
  };
}

function makeHistory(runs: readonly NightlyProbeRun[] = [makeRun()], overrides: Partial<NightlyProbesHistory> = {}): NightlyProbesHistory {
  return {
    schemaVersion: 1,
    generatedAt: "2026-12-21T21:44:55.710Z",
    repo: "a2f0/tearleads",
    hardware: {
      platform: "darwin",
      arch: "arm64",
      cpuModel: "Apple M2 Pro",
    },
    runs,
    ...overrides,
  };
}

function memoryRemote(initial: Record<string, string> = {}): RemoteStore & { objects: Map<string, string> } {
  const objects = new Map<string, string>(Object.entries(initial));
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

test("closed schema accepts realistic v1 fixture, empty runs, and safe cpuModel variants", () => {
  const history = makeHistory();
  expect(() => assertNightlyProbesHistory(history)).not.toThrow();
  expect(() => assertNightlyProbesHistory(makeHistory([]))).not.toThrow();
  expect(() =>
    assertNightlyProbesHistory(
      makeHistory([makeRun()], {
        hardware: { platform: "linux", arch: "x64", cpuModel: "Intel(R) Xeon(R) CPU @ 2.20GHz" },
      }),
    ),
  ).not.toThrow();
  expect(() =>
    assertNightlyProbesHistory(
      makeHistory([makeRun()], {
        hardware: { platform: "darwin", arch: "arm64", cpuModel: null },
      }),
    ),
  ).not.toThrow();
});

test("closed schema rejects extra keys, missing keys, private repos, and unsafe hardware/crate strings", () => {
  const history = makeHistory();
  const run0 = history.runs[0]!;

  expect(() => assertNightlyProbesHistory({ ...history, extra: true })).toThrow("Forbidden field 'nightly-probes.extra'");
  expect(() =>
    assertNightlyProbesHistory({
      ...history,
      runs: [{ ...run0, wasmSize: { ...run0.wasmSize, leaked: 1 } }],
    }),
  ).toThrow("Forbidden field 'nightly-probes.runs[0].wasmSize.leaked'");

  const withoutHw = structuredClone(history) as unknown as Record<string, unknown>;
  delete withoutHw.hardware;
  expect(() => assertNightlyProbesHistory(withoutHw)).toThrow("Missing field 'nightly-probes.hardware'");

  expect(() => assertNightlyProbesHistory({ ...history, schemaVersion: 2 })).toThrow("schemaVersion must be 1");
  expect(() => assertNightlyProbesHistory({ ...history, repo: "a2f0/private-repo" })).toThrow("not an allowed public repo");

  for (const badCpu of ["alice@macbook.local", "/Users/alice/host", "C:\\Users\\alice", "Apple M2 a1b2c3d4e5f6", "A".repeat(81)]) {
    expect(() =>
      assertNightlyProbesHistory({
        ...history,
        hardware: { ...history.hardware, cpuModel: badCpu },
      }),
    ).toThrow("nightly-probes.hardware.cpuModel");
  }

  expect(() =>
    assertNightlyProbesHistory(
      makeHistory([
        makeRun({
          wasmSize: {
            ...run0.wasmSize,
            crypto: { rawBytes: 1000, gzipBytes: 500, topCrates: [{ crate: "/Users/dev/secret", bytes: 100 }] },
          },
        }),
      ]),
    ),
  ).toThrow("topCrates[0].crate");
});

test("closed schema enforces byte, latency, uniqueness, date, and monotonic recordedAt invariants", () => {
  const run0 = makeRun();

  // gzipBytes > rawBytes
  expect(() =>
    assertNightlyProbesHistory(
      makeHistory([
        makeRun({
          wasmSize: {
            ...run0.wasmSize,
            crypto: { rawBytes: 500, gzipBytes: 600, topCrates: [] },
          },
        }),
      ]),
    ),
  ).toThrow("gzipBytes exceeds rawBytes");

  // > 8 topCrates
  const nineCrates = Array.from({ length: 9 }, (_, i) => ({ crate: `crate_${i}`, bytes: 10 }));
  expect(() =>
    assertNightlyProbesHistory(
      makeHistory([
        makeRun({
          wasmSize: {
            ...run0.wasmSize,
            crypto: { rawBytes: 1000, gzipBytes: 500, topCrates: nineCrates },
          },
        }),
      ]),
    ),
  ).toThrow("exceeds maximum of 8");

  // duplicate browser
  expect(() =>
    assertNightlyProbesHistory(
      makeHistory([
        makeRun({
          engineWorker: {
            ...run0.engineWorker,
            browsers: [run0.engineWorker.browsers[0]!, run0.engineWorker.browsers[0]!],
          },
        }),
      ]),
    ),
  ).toThrow("Duplicate browser 'chromium'");

  // readyMinMs > readyMedianMs
  expect(() =>
    assertNightlyProbesHistory(
      makeHistory([
        makeRun({
          liveSites: {
            status: "ok",
            sites: [{ ...run0.liveSites.sites[0]!, readyMinMs: 900, readyMedianMs: 400, readyMaxMs: 1200 }],
          },
        }),
      ]),
    ),
  ).toThrow("readyMinMs exceeds readyMedianMs");

  // negative value
  expect(() =>
    assertNightlyProbesHistory(
      makeHistory([
        makeRun({
          canaries: { ...run0.canaries, totalRequests: -1 },
        }),
      ]),
    ),
  ).toThrow("must be non-negative");

  // impossible calendar date and date/recordedAt mismatch
  expect(() => assertNightlyProbesHistory(makeHistory([makeRun({ date: "2026-02-30", recordedAt: "2026-02-30T10:00:00.000Z" })]))).toThrow(
    "Invalid YYYY-MM-DD date",
  );
  expect(() => assertNightlyProbesHistory(makeHistory([makeRun({ date: "2026-12-20", recordedAt: "2026-12-21T01:00:00.000Z" })]))).toThrow(
    "does not match recordedAt UTC date",
  );

  // out-of-order recordedAt
  const earlier = makeRun({ date: "2026-12-20", recordedAt: "2026-12-20T01:00:00.000Z", revision: REV_A });
  const later = makeRun({ date: "2026-12-21", recordedAt: "2026-12-21T01:00:00.000Z", revision: REV_B });
  expect(() => assertNightlyProbesHistory(makeHistory([later, earlier]))).toThrow("strictly ascending by recordedAt");
  expect(() => assertNightlyProbesHistory(makeHistory([earlier, earlier]))).toThrow("strictly ascending by recordedAt");
});

test("merges disjoint and overlapping runs, prefers higher completeness then local, and rejects conflicts or hardware mismatch", () => {
  const run1 = makeRun({ date: "2026-12-19", recordedAt: "2026-12-19T01:00:00.000Z", revision: REV_A });
  const run2RemotePartial = makeRun({
    date: "2026-12-20",
    recordedAt: "2026-12-20T01:00:00Z",
    revision: REV_B,
    status: "partial",
    canaries: { ...makeRun().canaries, status: "failed" },
  });
  const run2LocalOk = makeRun({
    date: "2026-12-20",
    recordedAt: "2026-12-20T01:00:00.000Z",
    revision: REV_B,
    status: "ok",
  });
  const run3 = makeRun({ date: "2026-12-21", recordedAt: "2026-12-21T01:00:00.000Z", revision: REV_C });

  const remote = makeHistory([run1, run2RemotePartial], { generatedAt: "2026-12-21T03:00:00.000Z" });
  const local = makeHistory([run2LocalOk, run3], { generatedAt: "2026-12-21T02:00:00.000Z" });
  const merged = mergeNightlyProbesHistories(remote, local);

  expect(merged.runs.map(r => r.date)).toEqual(["2026-12-19", "2026-12-20", "2026-12-21"]);
  expect(merged.runs[1]!.status).toBe("ok");
  expect(merged.generatedAt).toBe("2026-12-21T03:00:00.000Z");

  // Remote higher completeness beats local lower completeness.
  const mergedHigherRemote = mergeNightlyProbesHistories(makeHistory([run2LocalOk]), makeHistory([run2RemotePartial]));
  expect(mergedHigherRemote.runs[0]!.status).toBe("ok");

  // Equal partial status prefers the side with more `ok` probes.
  const partialOneOk = makeRun({
    date: "2026-12-20",
    recordedAt: "2026-12-20T01:00:00.000Z",
    revision: REV_B,
    status: "partial",
    engineWorker: { ...makeRun().engineWorker, status: "failed" },
    liveSites: { ...makeRun().liveSites, status: "failed" },
    inventory: { ...makeRun().inventory, status: "failed" },
    canaries: { ...makeRun().canaries, status: "failed" },
  });
  const partialFourOk = makeRun({
    date: "2026-12-20",
    recordedAt: "2026-12-20T01:00:00.000Z",
    revision: REV_B,
    status: "partial",
    canaries: { ...makeRun().canaries, status: "failed" },
  });
  expect(mergeNightlyProbesHistories(makeHistory([partialFourOk]), makeHistory([partialOneOk])).runs[0]!.inventory.status).toBe("ok");

  // Equal completeness prefers local copy.
  const remoteTagged = makeRun({
    date: "2026-12-20",
    recordedAt: "2026-12-20T01:00:00.000Z",
    revision: REV_B,
    inventory: { ...makeRun().inventory, postgresTables: 50 },
  });
  const localTagged = makeRun({
    date: "2026-12-20",
    recordedAt: "2026-12-20T01:00:00.000Z",
    revision: REV_B,
    inventory: { ...makeRun().inventory, postgresTables: 58 },
  });
  expect(mergeNightlyProbesHistories(makeHistory([remoteTagged]), makeHistory([localTagged])).runs[0]!.inventory.postgresTables).toBe(58);

  // Conflicting revision at identical recordedAt fails closed.
  expect(() =>
    mergeNightlyProbesHistories(
      makeHistory([makeRun({ recordedAt: "2026-12-20T01:00:00.000Z", date: "2026-12-20", revision: REV_A })]),
      makeHistory([makeRun({ recordedAt: "2026-12-20T01:00:00.000Z", date: "2026-12-20", revision: REV_B })]),
    ),
  ).toThrow("Conflicting revision");

  // Hardware mismatch fails closed.
  expect(() =>
    mergeNightlyProbesHistories(makeHistory([run1], { hardware: { platform: "linux", arch: "x64", cpuModel: "AMD EPYC" } }), makeHistory([run1])),
  ).toThrow("Hardware mismatch");
});

test("--mirror-only validates locally without modifying file, restores from R2, and merges/uploads with mocked R2", async () => {
  const dir = tempDir("probes-report-");
  const outPath = path.join(dir, "tearleads", "nightly-probes.json");
  mkdirSync(path.dirname(outPath), { recursive: true });

  // Read-only local validation leaves file untouched.
  const localRun = makeRun({ date: "2026-12-21", recordedAt: "2026-12-21T01:00:00.000Z", revision: REV_B });
  const localRaw = JSON.stringify(makeHistory([localRun], { generatedAt: "2026-12-21T01:05:00.000Z" }));
  writeFileSync(outPath, localRaw, "utf8");
  utimesSync(outPath, new Date("2026-12-21T01:05:00.000Z"), new Date("2026-12-21T01:05:00.000Z"));

  const readOnly = await runProbesReport({ outPath, repoDir: dir, mirrorOnly: true, remote: null });
  expect(readOnly).toEqual({
    outPath,
    repo: "a2f0/tearleads",
    runCount: 1,
    latestDate: "2026-12-21",
    latestRevision: REV_B,
    latestStatus: "ok",
    skipped: true,
    mirroredR2: false,
    mirroredR2Key: null,
    generatedAt: "2026-12-21T01:05:00.000Z",
  });
  expect(readFileSync(outPath, "utf8")).toBe(localRaw);

  // Merge remote older run into local and upload merged history.
  const key = probesRemoteKey("reviews");
  expect(key).toBe("reviews/nightly-probes/v1/a2f0/tearleads/nightly-probes.json");
  const remoteRun = makeRun({ date: "2026-12-20", recordedAt: "2026-12-20T01:00:00.000Z", revision: REV_A });
  const remote = memoryRemote({
    [key]: JSON.stringify(makeHistory([remoteRun], { generatedAt: "2026-12-20T01:05:00.000Z" })),
  });
  const mirrored = await runProbesReport({
    outPath,
    repoDir: dir,
    mirrorOnly: true,
    remote: { store: remote, prefix: "reviews" },
  });
  expect(mirrored).toMatchObject({
    runCount: 2,
    latestDate: "2026-12-21",
    latestRevision: REV_B,
    latestStatus: "ok",
    skipped: true,
    mirroredR2: true,
    mirroredR2Key: key,
  });
  const uploaded = JSON.parse(remote.objects.get(key)!) as NightlyProbesHistory;
  expect(uploaded.runs.map(r => r.date)).toEqual(["2026-12-20", "2026-12-21"]);

  // Restore missing local file from R2.
  const restoredPath = path.join(dir, "restored", "nightly-probes.json");
  const restored = await runProbesReport({
    outPath: restoredPath,
    repoDir: dir,
    mirrorOnly: true,
    remote: { store: remote, prefix: "reviews" },
  });
  expect(restored.runCount).toBe(2);
  expect(JSON.parse(readFileSync(restoredPath, "utf8")).runs).toHaveLength(2);
});

test("pulls remote R2 before invoking collector, forwards flags, validates output, and uploads to R2", async () => {
  const dir = tempDir("probes-orch-");
  const outPath = path.join(dir, "nightly-probes.json");
  const key = probesRemoteKey("reviews");
  const run1 = makeRun({ date: "2026-12-20", recordedAt: "2026-12-20T01:00:00.000Z", revision: REV_A });
  const run2 = makeRun({ date: "2026-12-21", recordedAt: "2026-12-21T01:00:00.000Z", revision: REV_B });
  const remote = memoryRemote({
    [key]: JSON.stringify(makeHistory([run1], { generatedAt: "2026-12-20T01:05:00.000Z" })),
  });

  const seenRequests: CollectorRequest[] = [];
  let preCollectRunCount = -1;
  const receipt = await runProbesReport({
    outPath,
    repoDir: dir,
    force: true,
    probes: ["wasmSize", "inventory"],
    timeoutMs: 45_000,
    remote: { store: remote, prefix: "reviews" },
    runCollector: req => {
      seenRequests.push(req);
      // Local file was seeded from R2 BEFORE the collector ran so its SHA gate sees full history.
      const existing = JSON.parse(readFileSync(req.outPath, "utf8")) as NightlyProbesHistory;
      preCollectRunCount = existing.runs.length;
      const updated = makeHistory([...existing.runs, run2], { generatedAt: "2026-12-21T01:10:00.000Z" });
      writeFileSync(req.outPath, `${JSON.stringify(updated, null, 2)}\n`, "utf8");
      return { skipped: false };
    },
  });

  expect(preCollectRunCount).toBe(1);
  expect(seenRequests).toEqual([{ repoDir: dir, outPath, force: true, probes: ["wasmSize", "inventory"], timeoutMs: 45_000 }]);
  expect(receipt).toEqual({
    outPath,
    repo: "a2f0/tearleads",
    runCount: 2,
    latestDate: "2026-12-21",
    latestRevision: REV_B,
    latestStatus: "ok",
    skipped: false,
    mirroredR2: true,
    mirroredR2Key: key,
    generatedAt: "2026-12-21T01:10:00.000Z",
  });
  expect((JSON.parse(remote.objects.get(key)!) as NightlyProbesHistory).runs).toHaveLength(2);

  // Re-merges concurrent remote updates before uploading so an overlapping writer's run is preserved.
  const run3 = makeRun({ date: "2026-12-22", recordedAt: "2026-12-22T01:00:00.000Z", revision: REV_C });
  const run4 = makeRun({ date: "2026-12-23", recordedAt: "2026-12-23T01:00:00.000Z", revision: REV_A });
  const concurrent = await runProbesReport({
    outPath,
    repoDir: dir,
    remote: { store: remote, prefix: "reviews" },
    runCollector: req => {
      const existing = JSON.parse(readFileSync(req.outPath, "utf8")) as NightlyProbesHistory;
      // Another writer publishes run3 to R2 while this collector runs and appends run4 locally.
      remote.objects.set(key, `${JSON.stringify(makeHistory([...existing.runs, run3], { generatedAt: "2026-12-22T01:05:00.000Z" }), null, 2)}\n`);
      writeFileSync(req.outPath, `${JSON.stringify(makeHistory([...existing.runs, run4], { generatedAt: "2026-12-23T01:05:00.000Z" }), null, 2)}\n`, "utf8");
      return { skipped: false };
    },
  });
  expect(concurrent.runCount).toBe(4);
  expect((JSON.parse(remote.objects.get(key)!) as NightlyProbesHistory).runs.map(r => r.date)).toEqual([
    "2026-12-20",
    "2026-12-21",
    "2026-12-22",
    "2026-12-23",
  ]);

  // Refuses to upload when collector produces an invalid payload.
  const badPath = path.join(dir, "bad.json");
  const badRemote = memoryRemote();
  await expect(
    runProbesReport({
      outPath: badPath,
      repoDir: dir,
      remote: { store: badRemote, prefix: "reviews" },
      runCollector: req => {
        writeFileSync(req.outPath, JSON.stringify({ ...makeHistory(), leaked: "secret" }), "utf8");
        return { skipped: false };
      },
    }),
  ).rejects.toThrow("Forbidden field");
  expect(badRemote.objects.size).toBe(0);
});

test("resolves pinned .mise.toml tools onto PATH with Bun first and exports RUSTUP_TOOLCHAIN without invoking mise", () => {
  const dir = tempDir("probes-mise-");
  const repoDir = path.join(dir, "tearleads");
  const miseData = path.join(dir, "mise-data");
  const bunBinDir = path.join(miseData, "installs", "bun", "1.4.3", "bin");
  const rustDir = path.join(miseData, "installs", "rust", "1.99.1");
  const binaryenBinDir = path.join(miseData, "installs", "aqua-web-assembly-binaryen", "133", "binaryen-version_133", "bin");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(bunBinDir, { recursive: true });
  mkdirSync(rustDir, { recursive: true });
  mkdirSync(binaryenBinDir, { recursive: true });
  writeFileSync(path.join(bunBinDir, "bun"), "#!/bin/sh\n", "utf8");
  writeFileSync(path.join(repoDir, ".mise.toml"), `[tools]\nrust = "1.99.1"\nbun = "1.4.3"\n"aqua:WebAssembly/binaryen" = "133"\n`, "utf8");

  const resolved = resolveMiseToolEnv(repoDir, {
    MISE_DATA_DIR: miseData,
    PATH: "/usr/bin:/bin",
    GIT_DIR: "/should/be/removed",
    AGENT_TOOL_REVIEWS_R2_SECRET_ACCESS_KEY: "should-not-leak",
  });
  expect(resolved.bunBin).toBe(path.join(bunBinDir, "bun"));
  expect(resolved.env.PATH?.split(path.delimiter).slice(0, 3)).toEqual([bunBinDir, rustDir, binaryenBinDir]);
  expect(resolved.env.RUSTUP_TOOLCHAIN).toBe("1.99.1");
  expect(resolved.env.GIT_DIR).toBeUndefined();
  expect(resolved.env.AGENT_TOOL_REVIEWS_R2_SECRET_ACCESS_KEY).toBeUndefined();

  // `<repoDir>/.mise.toml` rust pin overrides an inherited RUSTUP_TOOLCHAIN.
  const overridden = resolveMiseToolEnv(repoDir, {
    MISE_DATA_DIR: miseData,
    PATH: "/usr/bin:/bin",
    RUSTUP_TOOLCHAIN: "1.93.0",
  });
  expect(overridden.env.RUSTUP_TOOLCHAIN).toBe("1.99.1");

  // Table-form rust pin also exports RUSTUP_TOOLCHAIN.
  const tableRustRepo = path.join(dir, "table-rust");
  mkdirSync(tableRustRepo, { recursive: true });
  writeFileSync(path.join(tableRustRepo, ".mise.toml"), `[tools]\nrust = { version = "1.99.1", profile = "minimal" }\nbun = "1.4.3"\n`, "utf8");
  expect(resolveMiseToolEnv(tableRustRepo, { MISE_DATA_DIR: miseData, PATH: "/usr/bin" }).env.RUSTUP_TOOLCHAIN).toBe("1.99.1");

  // Fails closed when .mise.toml pins a Bun version that is not installed.
  const missingBunRepo = path.join(dir, "missing-bun");
  mkdirSync(missingBunRepo, { recursive: true });
  writeFileSync(path.join(missingBunRepo, ".mise.toml"), `[tools]\nbun = "9.9.9"\n`, "utf8");
  expect(() => resolveMiseToolEnv(missingBunRepo, { MISE_DATA_DIR: miseData, PATH: "/usr/bin" })).toThrow("Pinned bun 9.9.9");

  // Falls back cleanly when no .mise.toml exists and preserves inherited RUSTUP_TOOLCHAIN when rust is not pinned.
  const fallback = resolveMiseToolEnv(path.join(dir, "missing"), { PATH: "/usr/bin" });
  expect(fallback.bunBin).toBe("bun");
  expect(fallback.env.PATH).toBe("/usr/bin");
  expect(fallback.env.RUSTUP_TOOLCHAIN).toBeUndefined();
  expect(resolveMiseToolEnv(path.join(dir, "missing"), { PATH: "/usr/bin", RUSTUP_TOOLCHAIN: "1.93.0" }).env.RUSTUP_TOOLCHAIN).toBe("1.93.0");
});

test("parses collector receipts and exercises runTearleadsCollector subprocess contract", () => {
  expect(parseCollectorReceipt('banner line\n{"skipped":true,"reason":"revision-unchanged"}\n')).toEqual({ skipped: true });
  expect(parseCollectorReceipt('{\n  "skipped": false,\n  "status": "ok"\n}\n')).toEqual({ skipped: false });
  expect(() => parseCollectorReceipt("not json at all")).toThrow("JSON receipt");
  expect(() => parseCollectorReceipt('{"skipped":"yes"}')).toThrow("JSON receipt");

  const dir = tempDir("probes-subproc-");
  const repoDir = path.join(dir, "tearleads");
  const miseData = path.join(dir, "mise-data");
  const bunBinDir = path.join(miseData, "installs", "bun", "1.4.3", "bin");
  const argsLog = path.join(dir, "args.txt");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(bunBinDir, { recursive: true });
  writeFileSync(path.join(repoDir, ".mise.toml"), `[tools]\nbun = "1.4.3"\n`, "utf8");
  const fakeBun = path.join(bunBinDir, "bun");
  writeFileSync(
    fakeBun,
    `#!/bin/sh
printf '%s\\n' "$@" > "${argsLog}"
if [ "\${FAKE_FAIL:-0}" = "1" ]; then
  exit 2
fi
echo '$ bun scripts/collectNightlyProbes.ts'
echo '{"skipped":false,"status":"ok"}'
`,
    "utf8",
  );
  chmodSync(fakeBun, 0o755);

  const outPath = path.join(dir, "nightly-probes.json");
  const env = { MISE_DATA_DIR: miseData, PATH: process.env.PATH ?? "/usr/bin:/bin" };
  const ok = runTearleadsCollector({ repoDir, outPath, force: true, probes: ["wasmSize", "canaries"], timeoutMs: 12_000 }, env);
  expect(ok).toEqual({ skipped: false });
  expect(readFileSync(argsLog, "utf8").trim().split("\n")).toEqual([
    "run",
    "--silent",
    "metrics:nightly-probes",
    "--out",
    outPath,
    "--json",
    "--force",
    "--probes",
    "wasmSize,canaries",
    "--timeout-ms",
    "12000",
  ]);
  expect(() => runTearleadsCollector({ repoDir, outPath, force: false }, { ...env, FAKE_FAIL: "1" })).toThrow("exited 2");
  expect(() => runTearleadsCollector({ repoDir: path.join(dir, "nope"), outPath, force: false }, env)).toThrow("checkout not found");
});

test("validates CLI arguments, defaults, and --mirror-only execution", async () => {
  expect(defaultNightlyProbesPath({ MATRIX_ARTIFACTS_DIR: "/tmp/store" })).toBe("/tmp/store/tearleads/nightly-probes.json");
  expect(defaultNightlyProbesPath({}).endsWith(path.join("matrix-artifacts", "tearleads", "nightly-probes.json"))).toBe(true);
  expect(probesRemoteKey("")).toBe("nightly-probes/v1/a2f0/tearleads/nightly-probes.json");

  expect(await runCli(["--help"])).toBe(0);
  expect(await runCli(["unexpected"])).toBe(1);
  expect(await runCli(["--mirror-only", "--force"])).toBe(1);
  expect(await runCli(["--mirror-only", "--probes", "wasmSize"])).toBe(1);
  expect(await runCli(["--mirror-only", "--timeout-ms", "1000"])).toBe(1);
  expect(await runCli(["--r2-env-file", "/tmp/does-not-exist.env"])).toBe(1);
  expect(await runCli(["--mirror-r2", "--r2-env-file", "/tmp/does-not-exist.env"])).toBe(1);
  expect(await runCli(["--probes", "bogus"])).toBe(1);
  expect(await runCli(["--probes", ""])).toBe(1);
  expect(await runCli(["--timeout-ms", "0"])).toBe(1);
  expect(await runCli(["--timeout-ms", "fast"])).toBe(1);

  const dir = tempDir("probes-cli-");
  const validPath = path.join(dir, "nightly-probes.json");
  writeFileSync(validPath, `${JSON.stringify(makeHistory(), null, 2)}\n`, "utf8");
  expect(await runCli(["--mirror-only", "--out", validPath])).toBe(0);
  expect(await runCli(["--mirror-only", "--out", path.join(dir, "missing.json")])).toBe(1);
});
