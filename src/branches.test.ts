import { expect, test } from "bun:test";
import { readPruneRun, summarizePrune } from "./branches";

const REPORT = { repo: "a2f0/nc", deleteBranchOnMerge: false, prune: [{ name: "feat/a" }], keep: [] };

interface Run {
  stderr?: string;
  error?: Error;
  signal?: NodeJS.Signals;
  apply?: boolean;
}

const run =
  (status: number | null, stdout: string, { stderr = "", error, signal, apply = false }: Run = {}) =>
  () =>
    readPruneRun({ status, stdout, stderr, error, signal }, apply);

test("readPruneRun accepts a preview after exit 0, an --apply report after 0 or 1, and refuses every other run", () => {
  expect(run(0, JSON.stringify(REPORT))()).toEqual(REPORT);
  // A failed deletion exits 1 with the same report.
  const failed = { ...REPORT, applied: true, results: [{ name: "feat/a", outcome: "failed", error: "HTTP 422" }] };
  expect(run(1, JSON.stringify(failed), { apply: true })()).toEqual(failed);
  // A preview deletes nothing, so its exit 1 is an error even with a report.
  expect(run(1, JSON.stringify(REPORT), { stderr: "Could not read the repository's default branch." })).toThrow(
    "agent-tool branch prune failed: Could not read the repository's default branch.",
  );
  expect(run(1, "")).toThrow("agent-tool branch prune failed: exit 1");
  expect(run(0, "Usage: agent-tool ...")).toThrow("agent-tool branch prune printed no report");
  expect(run(2, JSON.stringify(REPORT), { stderr: "error: unknown command" })).toThrow("agent-tool branch prune failed: error: unknown command");
  // Only stderr explains a failure; stdout's JSON would end in a brace.
  expect(run(2, JSON.stringify(REPORT, null, 2))).toThrow("agent-tool branch prune failed: exit 2");
  // A run that never started has no output, only its error.
  expect(() => readPruneRun({ status: null, stdout: null, stderr: null, error: new Error("spawnSync agent-tool ENOENT") })).toThrow(
    "agent-tool branch prune could not run: spawnSync agent-tool ENOENT",
  );
  expect(run(null, "", { error: new Error("spawnSync agent-tool ETIMEDOUT") })).toThrow(
    "agent-tool branch prune could not run: spawnSync agent-tool ETIMEDOUT",
  );
  // An error object on stdout explains a failed run.
  expect(run(1, JSON.stringify({ error: "Could not resolve to a Repository" }))).toThrow("agent-tool branch prune failed: Could not resolve to a Repository");
  expect(run(1, JSON.stringify({ error: "Could not resolve to a Repository" }), { apply: true })).toThrow(
    "exited 1 without naming a failed deletion (Could not resolve to a Repository)",
  );
  // An --apply exit 1 must name the deletion that failed.
  expect(run(1, JSON.stringify({ ...REPORT, applied: true, results: [{ name: "feat/a", outcome: "deleted" }] }), { apply: true })).toThrow(
    "exited 1 without naming a failed deletion",
  );
  // However --apply ends abnormally, deletions may have landed.
  for (const stopped of [
    run(null, "", { error: new Error("spawnSync agent-tool ETIMEDOUT"), apply: true }),
    run(null, "", { signal: "SIGKILL", apply: true }),
    run(2, "", { stderr: "panic", apply: true }),
  ])
    expect(stopped).toThrow("some deletions may have landed, so rerun the preview");
});

test("summarizePrune refuses an --apply run without results and counts unreported branches as failed", () => {
  expect(summarizePrune("a2f0/nc", REPORT).prune).toEqual([{ name: "feat/a" }]);
  expect(() => summarizePrune("a2f0/nc", REPORT, true)).toThrow("branch prune --apply printed no results");
  expect(summarizePrune("a2f0/nc", { ...REPORT, applied: true, results: [{ name: "feat/a", outcome: "deleted" }] }, true).failed).toEqual([]);
  // agent-tool reports an --apply run with nothing to delete as applied, with an empty results list.
  expect(summarizePrune("a2f0/nc", { ...REPORT, prune: [], applied: true, results: [] }, true)).toMatchObject({ prune: [], failed: [] });
  // A branch listed for deletion with no outcome was not deleted.
  expect(summarizePrune("a2f0/nc", { ...REPORT, applied: true, results: [] }, true).failed).toEqual(["feat/a"]);
  // A branch that moved or vanished meanwhile is kept or gone on purpose; an outcome agent-tool does not define is not.
  const outcomes = (outcome: string) => summarizePrune("a2f0/nc", { ...REPORT, applied: true, results: [{ name: "feat/a", outcome }] }, true).failed;
  expect([outcomes("moved"), outcomes("absent"), outcomes("skipped")]).toEqual([[], [], ["feat/a"]]);
});
