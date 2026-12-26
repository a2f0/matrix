import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fillWindow, parseTraffic, parseViews, recordTraffic, serializeTraffic, type Traffic } from "../scripts/reports/traffic/history";
import { loadManifest } from "./manifest";
import { SPAWNS, tempDir } from "./testFixtures";

const ROOT = path.resolve(import.meta.dir, "..");

function views(days: [string, number, number][]) {
  return { count: 0, uniques: 0, views: days.map(([date, count, uniques]) => ({ timestamp: `${date}T00:00:00Z`, count, uniques })) };
}

test("reads GitHub's daily views by UTC date, rejecting a response it does not expect", () => {
  expect(parseViews("a2f0/app", views([["2026-12-04", 136, 7]]))).toEqual(new Map([["2026-12-04", { views: 136, uniques: 7 }]]));
  expect(() => parseViews("a2f0/app", { message: "Must have push access" })).toThrow("GitHub returned no daily views for a2f0/app");
  for (const day of [
    { timestamp: "2026-12-04T05:00:00Z", count: 1, uniques: 1 },
    { timestamp: "2026-02-30T00:00:00Z", count: 1, uniques: 1 },
    { timestamp: "2026-12-04T00:00:00Z", count: -1, uniques: 1 },
    { timestamp: "2026-12-04T00:00:00Z", count: 1 },
    null,
  ]) {
    expect(() => parseViews("a2f0/app", { views: [day] })).toThrow("GitHub returned an unexpected day of views for a2f0/app");
  }
});

test("a day GitHub leaves out between the days it reports counts as no views; days beyond them stay untouched", () => {
  const filled = fillWindow(
    new Map([
      ["2026-12-10", { views: 3, uniques: 1 }],
      ["2026-12-07", { views: 1, uniques: 1 }],
    ]),
  );
  expect([...filled]).toEqual([
    ["2026-12-07", { views: 1, uniques: 1 }],
    ["2026-12-08", { views: 0, uniques: 0 }],
    ["2026-12-09", { views: 0, uniques: 0 }],
    ["2026-12-10", { views: 3, uniques: 1 }],
  ]);
  expect(fillWindow(new Map()).size).toBe(0);
  // A stored day just before what GitHub reported, at its window's edge, keeps its count.
  const stored: Traffic = { schemaVersion: 1, asOf: "2026-12-11T00:00:00.000Z", days: { "2026-12-06": { "a2f0/app": { views: 4, uniques: 2 } } } };
  const next = recordTraffic(stored, "2026-12-11T12:00:00.000Z", new Map([["a2f0/app", filled]]));
  expect(next.days["2026-12-06"]).toEqual({ "a2f0/app": { views: 4, uniques: 2 } });
});

test("recording replaces each repository's fetched days and keeps every other day and repository", () => {
  const stored: Traffic = {
    schemaVersion: 1,
    asOf: "2026-12-10T12:00:00.000Z",
    days: {
      "2026-11-01": { "a2f0/app": { views: 5, uniques: 2 } },
      "2026-12-09": { "a2f0/app": { views: 3, uniques: 1 }, "a2f0/web": { views: 9, uniques: 4 }, "a2f0/old": { views: 1, uniques: 1 } },
    },
  };
  const fetched = new Map([
    [
      "a2f0/web",
      new Map([
        ["2026-12-09", { views: 0, uniques: 0 }],
        ["2026-12-10", { views: 2, uniques: 2 }],
      ]),
    ],
    [
      "a2f0/app",
      new Map([
        ["2026-12-09", { views: 4, uniques: 2 }],
        ["2026-12-10", { views: 0, uniques: 0 }],
        ["2026-12-11", { views: 0, uniques: 0 }],
      ]),
    ],
  ]);
  const next = recordTraffic(stored, "2026-12-11T13:00:00.000Z", fetched);
  expect(next).toEqual({
    schemaVersion: 1,
    asOf: "2026-12-11T13:00:00.000Z",
    days: {
      "2026-11-01": { "a2f0/app": { views: 5, uniques: 2 } },
      // GitHub's later count wins, a repository with no views that day drops out, and one not fetched stays.
      "2026-12-09": { "a2f0/app": { views: 4, uniques: 2 }, "a2f0/old": { views: 1, uniques: 1 } },
      "2026-12-10": { "a2f0/web": { views: 2, uniques: 2 } },
      "2026-12-11": {},
    },
  });
  expect(Object.keys(next.days["2026-12-09"]!)).toEqual(["a2f0/app", "a2f0/old"]);
  // The stored history is not changed in place.
  expect(stored.days["2026-12-09"]!["a2f0/web"]).toEqual({ views: 9, uniques: 4 });
  expect(() => recordTraffic(null, "2026-12-11T13:00:00.000Z", new Map([["a2f0/app", new Map([["2026-12-12", { views: 1, uniques: 1 }]])]]))).toThrow(
    "after the fetch's UTC date (2026-12-11)",
  );
});

test("serializes one line per day and parses back", () => {
  const traffic: Traffic = {
    schemaVersion: 1,
    asOf: "2026-12-11T13:00:00.000Z",
    days: { "2026-12-10": { "a2f0/app": { views: 4, uniques: 2 }, "a2f0/web": { views: 2, uniques: 1 } }, "2026-12-11": {} },
  };
  const text = serializeTraffic(traffic);
  expect(text).toBe(`{
  "schemaVersion": 1,
  "asOf": "2026-12-11T13:00:00.000Z",
  "days": {
    "2026-12-10": { "a2f0/app": { "views": 4, "uniques": 2 }, "a2f0/web": { "views": 2, "uniques": 1 } },
    "2026-12-11": {}
  }
}
`);
  expect(parseTraffic(text, "views.json")).toEqual(traffic);
  expect(serializeTraffic({ ...traffic, days: {} })).toContain('"days": {}\n}');
});

test.each([
  ["{", "is not JSON"],
  ["[]", "it must be a JSON object"],
  ['{"schemaVersion":2,"asOf":"2026-12-11T00:00:00Z","days":{}}', "schemaVersion must be 1"],
  ['{"schemaVersion":1,"asOf":"soon","days":{}}', "asOf must be an ISO 8601 instant"],
  ['{"schemaVersion":1,"asOf":"2026-02-30T00:00:00Z","days":{}}', "asOf must be an ISO 8601 instant"],
  ['{"schemaVersion":1,"asOf":"2026-12-11T00:00:00Z","days":[]}', "days must be an object"],
  ['{"schemaVersion":1,"asOf":"2026-12-11T00:00:00Z","days":{"2026-12-12":{}}}', "days.2026-12-12 is after the UTC date of asOf (2026-12-11)"],
  ['{"schemaVersion":1,"asOf":"2026-12-11T00:00:00Z","days":{"2026-02-30":{}}}', "invalid date '2026-02-30'"],
  ['{"schemaVersion":1,"asOf":"2026-12-11T00:00:00Z","days":{"2026-12-10":[]}}', "days.2026-12-10 must be an object of repositories"],
  ['{"schemaVersion":1,"asOf":"2026-12-11T00:00:00Z","days":{"2026-12-10":{"../..":{"views":1,"uniques":1}}}}', "invalid repository '../..'"],
  [
    '{"schemaVersion":1,"asOf":"2026-12-11T00:00:00Z","days":{"2026-12-10":{"a2f0/app":{"views":1.5,"uniques":1}}}}',
    "needs non-negative integer views and uniques",
  ],
])("rejects an invalid traffic history: %s", (text, message) => {
  expect(() => parseTraffic(text, "views.json")).toThrow(message);
});

/** An empty profile directory, and a gh that answers every traffic request with `body`. */
function workspace(body: string) {
  const dir = tempDir("traffic");
  const bin = path.join(dir, "bin");
  const profile = path.join(dir, "profile");
  mkdirSync(bin);
  mkdirSync(profile);
  writeFileSync(
    path.join(bin, "gh"),
    `#!/bin/sh
if [ "$1" = repo ]; then echo fixture/workspace; exit 0; fi
case "$2" in
  repos/*/traffic/views\\?per=day) echo '${body}' ;;
  *) echo "unexpected gh $*" >&2; exit 1 ;;
esac
`,
  );
  chmodSync(path.join(bin, "gh"), 0o755);
  const run = (...args: string[]) =>
    spawnSync(path.join(ROOT, "scripts/reports/updateTraffic.ts"), ["--profile", profile, ...args], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, PATH: [bin, path.dirname(process.execPath), process.env.PATH].join(path.delimiter) },
    });
  return { profile, run };
}

test("the script records every repository's traffic and keeps days GitHub no longer reports", SPAWNS, () => {
  const { profile, run } = workspace(
    JSON.stringify(
      views([
        ["2024-06-01", 10, 3],
        ["2024-06-02", 0, 0],
      ]),
    ),
  );
  const file = path.join(profile, "traffic/views.json");
  mkdirSync(path.dirname(file));
  writeFileSync(
    file,
    serializeTraffic({ schemaVersion: 1, asOf: "2024-05-31T12:00:00.000Z", days: { "2024-05-20": { "a2f0/app": { views: 1, uniques: 1 } } } }),
  );
  const result = run();
  expect(result.status).toBe(0);
  expect(result.stderr).toContain("fixture/workspace: 3 daily unique visitors over 2 days");
  const scope = [...loadManifest(ROOT).repos, "fixture/workspace"];
  const report = JSON.parse(result.stdout);
  expect(report).toMatchObject({
    profile,
    repositories: scope.length,
    fetched: { first: "2024-06-01", last: "2024-06-02", days: 2, views: 10 * scope.length, uniques: 3 * scope.length },
  });
  const stored = parseTraffic(readFileSync(file, "utf8"), "views.json");
  expect(stored.days["2024-05-20"]).toEqual({ "a2f0/app": { views: 1, uniques: 1 } });
  expect(stored.days["2024-06-01"]).toEqual(Object.fromEntries(scope.sort().map(repo => [repo, { views: 10, uniques: 3 }])));
  expect(stored.days["2024-06-02"]).toEqual({});
  // The history is the only file a run writes, leaving no atomic-write temp files behind.
  expect(readdirSync(profile, { recursive: true }).sort()).toEqual(["traffic", path.join("traffic", "views.json")]);
  expect(readdirSync(path.dirname(file)).filter(name => name.endsWith(".tmp"))).toEqual([]);

  // A history fetched later than now, from a clock that has since moved back, is left alone.
  const skewed = readFileSync(file, "utf8").replace(/"asOf": "[^"]+"/, '"asOf": "2999-01-01T00:00:00.000Z"');
  writeFileSync(file, skewed);
  const behind = run();
  expect(behind.status).toBe(1);
  expect(behind.stderr).toContain("after now");
  expect(readFileSync(file, "utf8")).toBe(skewed);
});

test("the script fails without writing when GitHub refuses the traffic", SPAWNS, () => {
  const { profile, run } = workspace('{"message":"Must have push access to repository"}');
  const result = run();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("GitHub returned no daily views for");
  expect(readdirSync(profile)).toEqual([]);
});
