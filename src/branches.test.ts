import { expect, test } from "bun:test";
import { readPruneRun, summarizePrune } from "./branches";

const REPORT = { repo: "a2f0/nc", deleteBranchOnMerge: false, prune: [{ name: "feat/a" }], keep: [] };

test("readPruneRun accepts a report after exit 0 or 1 and refuses every other run", () => {
  const run =
    (status: number | null, stdout: string, stderr = "", error?: Error) =>
    () =>
      readPruneRun({ status, stdout, stderr, error });
  expect(run(0, JSON.stringify(REPORT))()).toEqual(REPORT);
  // A failed deletion exits 1 with the same report.
  const failed = { ...REPORT, applied: true, results: [{ name: "feat/a", outcome: "failed", error: "HTTP 422" }] };
  expect(run(1, JSON.stringify(failed))()).toEqual(failed);
  expect(run(1, "", "Could not read the repository's default branch.")).toThrow("Could not read the repository's default branch.");
  expect(run(1, "")).toThrow("agent-tool branch prune exited 1");
  expect(run(2, JSON.stringify(REPORT), "error: unknown command")).toThrow("agent-tool branch prune failed: error: unknown command");
  // Only stderr explains a failure; stdout's JSON would end in a brace.
  expect(run(2, JSON.stringify(REPORT, null, 2))).toThrow("agent-tool branch prune failed: exit 2");
  expect(run(null, "", "", new Error("spawnSync agent-tool ETIMEDOUT"))).toThrow("agent-tool branch prune could not run: spawnSync agent-tool ETIMEDOUT");
  expect(() => readPruneRun({ status: null, stdout: "", stderr: "", error: new Error("spawnSync agent-tool ETIMEDOUT") }, true)).toThrow(
    "some deletions may have landed, so rerun the preview",
  );
});

test("summarizePrune refuses an --apply run that reports no results", () => {
  expect(summarizePrune("a2f0/nc", REPORT).prune).toEqual([{ name: "feat/a" }]);
  expect(() => summarizePrune("a2f0/nc", REPORT, true)).toThrow("branch prune --apply printed no results");
  expect(summarizePrune("a2f0/nc", { ...REPORT, applied: true, results: [{ name: "feat/a", outcome: "deleted" }] }, true).failed).toEqual([]);
  // agent-tool reports an --apply run with nothing to delete as applied, with an empty results list.
  expect(summarizePrune("a2f0/nc", { ...REPORT, prune: [], applied: true, results: [] }, true)).toMatchObject({ prune: [], failed: [] });
});
