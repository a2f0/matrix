import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { buildDeliverySummary, commitType, deliveryStats, sizeBucket, trafficTrend } from "../scripts/reports/delivery/aggregate";
import { fetchMergedPrs, type MergedPr } from "../scripts/reports/delivery/prs";
import { defaultDeliveryPath, generateDeliveryReport, run as runCli } from "../scripts/reports/delivery/report";
import { assertDeliverySummary } from "../scripts/reports/delivery/schema";
import { parseTraffic, serializeTraffic } from "../scripts/reports/traffic/history";
import { tempDir } from "./testFixtures";

const REPO = "a2f0/tearleads";
const NOW = new Date("2026-12-21T17:00:00Z");

// Recorded from GitHub's GraphQL API for a2f0/tearleads' newest merged pull requests (first: 6).
const RECORDED_PAGE = {
  repository: {
    isPrivate: false,
    pullRequests: {
      pageInfo: { hasNextPage: true, endCursor: "Y3Vyc29yOnYyOpK0MjAyNi0xMi0yMVQxMzoxMjozNVrPAAAAAWLNVuI=" },
      nodes: [
        {
          title: "feat(metrics): reviews summary v2 and run filters",
          createdAt: "2026-12-21T15:52:10Z",
          mergedAt: "2026-12-21T16:12:58Z",
          additions: 2680,
          deletions: 234,
        },
        {
          title: "feat(metrics): chart languages and epoch hotspots",
          createdAt: "2026-12-21T15:16:48Z",
          mergedAt: "2026-12-21T15:25:16Z",
          additions: 977,
          deletions: 11,
        },
        {
          title: "fix: wake 2FA writes and retry device enrollment",
          createdAt: "2026-12-21T15:05:54Z",
          mergedAt: "2026-12-21T15:51:34Z",
          additions: 2363,
          deletions: 139,
        },
        {
          title: "fix(core): preserve open note edits on purge",
          createdAt: "2026-12-21T14:52:35Z",
          mergedAt: "2026-12-21T16:13:18Z",
          additions: 965,
          deletions: 161,
        },
        {
          title: "fix: warn access remains when revoke fails",
          createdAt: "2026-12-21T13:43:13Z",
          mergedAt: "2026-12-21T15:03:40Z",
          additions: 1395,
          deletions: 14,
        },
        {
          title: "perf(core): shrink engine WASM in pass 2",
          createdAt: "2026-12-21T13:12:35Z",
          mergedAt: "2026-12-21T13:44:46Z",
          additions: 3706,
          deletions: 2967,
        },
      ],
    },
  },
};

const OLDER_PAGE = {
  repository: {
    isPrivate: false,
    pullRequests: {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        { title: "refactor!: split the engine", createdAt: "2026-12-14T10:00:00Z", mergedAt: "2026-12-15T10:00:00Z", additions: 40, deletions: 9 },
        { title: "Test (e2e): cover sync", createdAt: "2026-12-14T09:00:00Z", mergedAt: "2026-12-14T09:30:00Z", additions: 5, deletions: 0 },
        { title: "Bump vite from 7 to 8", createdAt: "2026-12-13T09:00:00Z", mergedAt: "2026-12-13T09:10:00Z", additions: 100, deletions: 100 },
      ],
    },
  },
};

// Recorded from GitHub's traffic API for a2f0/tearleads (`repos/a2f0/tearleads/traffic/views?per=day`), cut to three days.
const RECORDED_VIEWS = {
  count: 530,
  uniques: 20,
  views: [
    { timestamp: "2026-12-07T00:00:00Z", count: 202, uniques: 4 },
    { timestamp: "2026-12-08T00:00:00Z", count: 201, uniques: 5 },
    { timestamp: "2026-12-09T00:00:00Z", count: 129, uniques: 14 },
  ],
};

function pagedGraphql(queries: string[]) {
  return (query: string): unknown => {
    queries.push(query);
    return query.includes("after:") ? OLDER_PAGE : RECORDED_PAGE;
  };
}

function allPrs(): MergedPr[] {
  return [...fetchMergedPrs(REPO, null, pagedGraphql([])).prs];
}

test("pages every merged pull request, keeping only aggregate inputs, and stops at --since", () => {
  const queries: string[] = [];
  const fetched = fetchMergedPrs(REPO, null, pagedGraphql(queries));
  expect(fetched.isPrivate).toBe(false);
  expect(fetched.prs).toHaveLength(9);
  expect(Object.keys(fetched.prs[0]!).sort()).toEqual(["additions", "createdAt", "deletions", "mergedAt", "title"]);
  expect(queries).toHaveLength(2);
  expect(queries[1]).toContain('after: "Y3Vyc29yOnYyOpK0MjAyNi0xMi0yMVQxMzoxMjozNVrPAAAAAWLNVuI="');

  const sinceQueries: string[] = [];
  expect(fetchMergedPrs(REPO, "2026-12-21", pagedGraphql(sinceQueries)).prs).toHaveLength(6);
  expect(sinceQueries).toHaveLength(2);
  const recent = fetchMergedPrs(REPO, "2026-12-14", pagedGraphql([])).prs;
  expect(recent.map(pr => pr.title.slice(0, 4))).toEqual(["feat", "feat", "fix:", "fix(", "fix:", "perf", "refa", "Test"]);
  const hidden = { repository: { ...RECORDED_PAGE.repository, isPrivate: true } };
  expect(fetchMergedPrs(REPO, null, () => hidden)).toEqual({ isPrivate: true, prs: [] });
  expect(() => fetchMergedPrs(REPO, null, () => ({ repository: null }))).toThrow("no repository");
  expect(() =>
    fetchMergedPrs("a2f0/Tearleads", null, () => ({
      repository: { ...RECORDED_PAGE.repository, nameWithOwner: "a2f0/tearleads" },
    })),
  ).toThrow("does not match GitHub's canonical 'a2f0/tearleads'");
});

test("classifies Conventional Commit types and size buckets", () => {
  expect(commitType("feat(metrics): x")).toBe("feat");
  expect(commitType("refactor!: x")).toBe("refactor");
  expect(commitType("Test (e2e): x")).toBe("other");
  expect(commitType("FIX: shout")).toBe("fix");
  expect(commitType("docs: readme")).toBe("other");
  expect(commitType("Bump vite")).toBe("other");
  expect([0, 9, 10, 49, 50, 249, 250, 999, 1000, 10_000].map(sizeBucket)).toEqual(["xs", "xs", "s", "s", "m", "m", "l", "l", "xl", "xl"]);
});

test("aggregates lead time, sizes, and types for the recorded pull requests", () => {
  expect(deliveryStats(allPrs().slice(0, 6))).toEqual({
    mergedPrs: 6,
    medianLeadTimeMs: 2_335_500,
    p90LeadTimeMs: 4_843_000,
    medianLinesChanged: 1_956,
    sizes: { xs: 0, s: 0, m: 0, l: 1, xl: 5 },
    types: { feat: 2, fix: 3, perf: 1, refactor: 0, test: 0, chore: 0, other: 0 },
  });
  expect(deliveryStats([])).toMatchObject({ mergedPrs: 0, medianLeadTimeMs: null, p90LeadTimeMs: null, medianLinesChanged: null });
});

test("builds daily and weekly series by merge day and a traffic trend that counts fetched days without views as zero", () => {
  const traffic = parseTraffic(
    serializeTraffic({
      schemaVersion: 1,
      asOf: "2026-12-16T05:00:00.000Z",
      days: {
        "2026-12-13": { [REPO]: { views: 10, uniques: 2 }, "a2f0/other": { views: 99, uniques: 9 } },
        "2026-12-14": {},
        "2026-12-15": { [REPO]: { views: 5, uniques: 1 } },
      },
    }),
    "fixture",
  );
  const summary = buildDeliverySummary({ repo: REPO, since: null, prs: allPrs(), traffic, now: NOW });
  assertDeliverySummary(summary);
  expect(summary).toMatchObject({ firstMergedDate: "2026-12-13", lastMergedDate: "2026-12-21" });
  expect(summary.daily.map(day => [day.date, day.mergedPrs])).toEqual([
    ["2026-12-13", 1],
    ["2026-12-14", 1],
    ["2026-12-15", 1],
    ["2026-12-21", 6],
  ]);
  expect(summary.weekly.map(week => [week.week, week.mergedPrs])).toEqual([
    ["2026-12-07", 1],
    ["2026-12-14", 2],
    ["2026-12-21", 6],
  ]);
  expect(summary.totals.types).toEqual({ feat: 2, fix: 3, perf: 1, refactor: 1, test: 0, chore: 0, other: 2 });
  expect(summary.traffic).toEqual({
    asOf: "2026-12-16T05:00:00.000Z",
    firstDate: "2026-12-13",
    lastDate: "2026-12-15",
    daily: [
      { date: "2026-12-13", views: 10, uniques: 2 },
      { date: "2026-12-14", views: 0, uniques: 0 },
      { date: "2026-12-15", views: 5, uniques: 1 },
    ],
    weekly: [
      { week: "2026-12-07", days: 1, views: 10, uniques: 2 },
      { week: "2026-12-14", days: 2, views: 5, uniques: 1 },
    ],
  });
  expect(trafficTrend(null, REPO)).toBeNull();
});

test("writes delivery.json from GitHub and the stored traffic history merged with the live window, with no titles or PR numbers", () => {
  const dir = tempDir("delivery-report-");
  const trafficFile = path.join(dir, "views.json");
  writeFileSync(
    trafficFile,
    serializeTraffic({ schemaVersion: 1, asOf: "2026-12-08T12:00:00.000Z", days: { "2026-12-01": { [REPO]: { views: 3, uniques: 1 } }, "2026-12-07": {} } }),
  );
  const outPath = path.join(dir, "tearleads", "delivery.json");
  const receipt = generateDeliveryReport({
    outPath,
    trafficFile,
    liveTraffic: true,
    now: NOW,
    fetchPrs: (repo, since) => fetchMergedPrs(repo, since, pagedGraphql([])),
    fetchViews: () => RECORDED_VIEWS,
  });
  expect(receipt).toMatchObject({ mergedPrs: 9, trafficDays: 4, liveTrafficDays: 3 });
  const text = readFileSync(outPath, "utf8");
  const summary = JSON.parse(text);
  assertDeliverySummary(summary);
  expect(summary.traffic?.daily).toEqual([
    { date: "2026-12-01", views: 3, uniques: 1 },
    { date: "2026-12-07", views: 202, uniques: 4 },
    { date: "2026-12-08", views: 201, uniques: 5 },
    { date: "2026-12-09", views: 129, uniques: 14 },
  ]);
  for (const forbidden of ["reviews summary", "Y3Vyc29y", "a2f0/other", "/pull/"]) expect(text).not.toContain(forbidden);
  expect(readFileSync(trafficFile, "utf8")).toContain('"asOf": "2026-12-08T12:00:00.000Z"');
});

test("falls back to the stored history when GitHub refuses the live traffic window", () => {
  const dir = tempDir("delivery-report-");
  const trafficFile = path.join(dir, "views.json");
  writeFileSync(
    trafficFile,
    serializeTraffic({ schemaVersion: 1, asOf: "2026-12-08T12:00:00.000Z", days: { "2026-12-01": { [REPO]: { views: 3, uniques: 1 } } } }),
  );
  const receipt = generateDeliveryReport({
    outPath: path.join(dir, "d.json"),
    trafficFile,
    liveTraffic: true,
    fetchPrs: () => ({ isPrivate: false, prs: [] }),
    fetchViews: () => {
      throw new Error("gh api failed (gh: Must have push access to repository (HTTP 403)).");
    },
  });
  expect(receipt).toMatchObject({ trafficDays: 1, liveTrafficDays: 0 });
});

test("reads only the stored history without live traffic, and none when the file is missing", () => {
  const dir = tempDir("delivery-report-");
  const fetchPrs = () => ({ isPrivate: false, prs: [] });
  const failViews = () => {
    throw new Error("must not read GitHub traffic");
  };
  const receipt = generateDeliveryReport({ outPath: path.join(dir, "d.json"), trafficFile: path.join(dir, "missing.json"), fetchPrs, fetchViews: failViews });
  expect(receipt).toMatchObject({ mergedPrs: 0, trafficDays: 0, liveTrafficDays: 0 });
  expect(JSON.parse(readFileSync(path.join(dir, "d.json"), "utf8")).traffic).toBeNull();
});

test("refuses a repository GitHub does not report as public and a summary outside the closed schema", () => {
  const dir = tempDir("delivery-report-");
  const outPath = path.join(dir, "d.json");
  expect(() => generateDeliveryReport({ outPath, fetchPrs: () => ({ isPrivate: true, prs: [] }) })).toThrow("not report a2f0/tearleads as public");
  const summary = buildDeliverySummary({ repo: REPO, since: null, prs: allPrs(), traffic: null, now: NOW });
  expect(() => assertDeliverySummary({ ...summary, prs: [] })).toThrow("Forbidden field 'delivery.prs'");
  const withTitle = structuredClone(summary) as unknown as { weekly: Array<Record<string, unknown>> };
  withTitle.weekly[0]!.title = "feat: x";
  expect(() => assertDeliverySummary(withTitle)).toThrow("Forbidden field 'delivery.weekly[0].title'");
  const missingType = structuredClone(summary) as unknown as { totals: { types: Record<string, number> } };
  delete missingType.totals.types.chore;
  expect(() => assertDeliverySummary(missingType)).toThrow("Missing field 'delivery.totals.types.chore'");
});

test("defaults to the shared artifacts folder, supports --repo, omits untracked stored traffic, and rejects bad arguments", () => {
  expect(defaultDeliveryPath({ MATRIX_ARTIFACTS_DIR: "/tmp/store" })).toBe("/tmp/store/tearleads/delivery.json");
  expect(defaultDeliveryPath({ MATRIX_ARTIFACTS_DIR: "/tmp/store" }, "a2f0/balebase")).toBe("/tmp/store/balebase/delivery.json");
  expect(() => defaultDeliveryPath({ MATRIX_ARTIFACTS_DIR: "/tmp/store" }, "someone/tearleads")).toThrow("--out is required");
  expect(() => defaultDeliveryPath({ MATRIX_ARTIFACTS_DIR: "/tmp/store" }, "a2f0/..")).toThrow("--repo must be owner/name");
  expect(runCli(["--since", "2026-13-45"])).toBe(1);
  expect(runCli(["--repo", "not-a-repo"])).toBe(1);
  expect(runCli(["--repo", "a2f0/.."])).toBe(1);
  expect(runCli(["extra"])).toBe(1);

  const dir = tempDir("delivery-other-repo-");
  const trafficFile = path.join(dir, "views.json");
  writeFileSync(
    trafficFile,
    serializeTraffic({ schemaVersion: 1, asOf: "2026-12-08T12:00:00.000Z", days: { "2026-12-01": { [REPO]: { views: 10, uniques: 2 } } } }),
  );
  const outPath = path.join(dir, "out.json");
  const receipt = generateDeliveryReport({
    repo: "someone/untracked",
    outPath,
    trafficFile,
    liveTraffic: true,
    now: NOW,
    fetchPrs: repo => ({ isPrivate: false, prs: repo === "someone/untracked" ? allPrs().slice(0, 1) : [] }),
    fetchViews: () => {
      throw new Error("HTTP 403");
    },
  });
  expect(receipt).toMatchObject({ mergedPrs: 1, trafficDays: 0, liveTrafficDays: 0 });
  const summary = JSON.parse(readFileSync(outPath, "utf8"));
  expect(summary.repo).toBe("someone/untracked");
  expect(summary.traffic).toBeNull();

  // When live traffic succeeds for an untracked repository, only live days appear (no synthetic zero-view stored days).
  const liveOut = path.join(dir, "live.json");
  const liveReceipt = generateDeliveryReport({
    repo: "someone/untracked",
    outPath: liveOut,
    trafficFile,
    liveTraffic: true,
    now: NOW,
    fetchPrs: () => ({ isPrivate: false, prs: [] }),
    fetchViews: () => RECORDED_VIEWS,
  });
  expect(liveReceipt).toMatchObject({ trafficDays: 3, liveTrafficDays: 3 });
  expect(JSON.parse(readFileSync(liveOut, "utf8")).traffic.daily.map((d: { date: string }) => d.date)).toEqual(["2026-12-07", "2026-12-08", "2026-12-09"]);

  // A repository added partway through views.json drops earlier stored days instead of fabricating zero-view history, while keeping quiet days after its first appearance.
  const partialTrafficFile = path.join(dir, "partial-views.json");
  writeFileSync(
    partialTrafficFile,
    serializeTraffic({
      schemaVersion: 1,
      asOf: "2026-12-12T12:00:00.000Z",
      days: {
        "2026-12-01": { [REPO]: { views: 10, uniques: 2 } },
        "2026-12-02": { [REPO]: { views: 8, uniques: 2 } },
        "2026-12-10": { "a2f0/balebase": { views: 7, uniques: 3 } },
        "2026-12-11": {},
        "2026-12-12": { "a2f0/balebase": { views: 4, uniques: 2 } },
      },
    }),
  );
  const partialOut = path.join(dir, "partial.json");
  const partialReceipt = generateDeliveryReport({
    repo: "a2f0/balebase",
    outPath: partialOut,
    trafficFile: partialTrafficFile,
    liveTraffic: false,
    now: NOW,
    fetchPrs: () => ({ isPrivate: false, prs: [] }),
  });
  expect(partialReceipt).toMatchObject({ trafficDays: 3, liveTrafficDays: 0 });
  expect(JSON.parse(readFileSync(partialOut, "utf8")).traffic.daily).toEqual([
    { date: "2026-12-10", views: 7, uniques: 3 },
    { date: "2026-12-11", views: 0, uniques: 0 },
    { date: "2026-12-12", views: 4, uniques: 2 },
  ]);
});
