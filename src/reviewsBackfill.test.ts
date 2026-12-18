import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { backfillReviews, extractTargetDir, matchRepoFromPath, parseTranscriptFile } from "../scripts/reports/reviews/backfill";

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "reviews-backfill-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

const BASE_OID = "1".repeat(40);
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);

function jsonl(entries: unknown[]): string {
  return `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`;
}

describe("reviews backfill", () => {
  test("extractTargetDir prefers --repo, then leading cd, then transcript cwd", () => {
    expect(extractTargetDir("agent-tool --repo ../other review claude", "/work/main")).toBe("/work/other");
    expect(extractTargetDir("cd /work/tearleads-wt/feat && agent-tool review agy", "/work/dotfiles")).toBe("/work/tearleads-wt/feat");
    expect(extractTargetDir("cd /Users/a2f0/github/tearleads8; agent-tool review claude", "/work/dotfiles")).toBe("/Users/a2f0/github/tearleads8");
    expect(extractTargetDir("bun run agent-tool review claude", "/work/matrix3")).toBe("/work/matrix3");
  });

  test("matchRepoFromPath resolves checkouts, worktrees, and numbered clones without matching /Users/<owner>", () => {
    const known = new Map([
      ["a2f0", "a2f0/a2f0"],
      ["balebase", "a2f0/balebase"],
      ["balebase-continuity", "a2f0/balebase-continuity"],
      ["tearleads", "a2f0/tearleads"],
      ["agent-tool", "a2f0/agent-tool"],
      ["matrix", "a2f0/matrix"],
    ]);
    expect(matchRepoFromPath("/Users/a2f0/tmp/unrelated", known)).toBeNull();
    expect(matchRepoFromPath("/Users/a2f0/github/a2f0", known)).toBe("a2f0/a2f0");
    expect(matchRepoFromPath("/Users/a2f0/github/tearleads-wt/fix-branch", known)).toBe("a2f0/tearleads");
    expect(matchRepoFromPath("/Users/a2f0/github/tearleads9-wt/bob-alice-native", known)).toBe("a2f0/tearleads");
    expect(matchRepoFromPath("/Users/a2f0/github/tearleads-issue3339", known)).toBe("a2f0/tearleads");
    expect(matchRepoFromPath("/Users/a2f0/github/balebase-continuity-fix", known)).toBe("a2f0/balebase-continuity");
    expect(matchRepoFromPath("/Users/a2f0/github/matrix3/checkouts/agent-tool", known)).toBe("a2f0/agent-tool");
    expect(matchRepoFromPath("/Users/a2f0/github/matrix3", known)).toBe("a2f0/matrix");
  });

  test("pairs foreground and backgrounded review-receipts, ignores non-review reads, and stays idempotent", () => {
    const root = tempDir();
    const sourceDir = path.join(root, "projects", "subagents");
    const ledgerDir = path.join(root, "ledger");
    mkdirSync(sourceDir, { recursive: true });

    const bgOutput = "/private/tmp/claude-501/session/tasks/bg123.output";
    const fgReceipt = JSON.stringify({
      event: "review-receipt",
      reviewer: "claude",
      model: null,
      effort: "xhigh",
      baseCommit: BASE_OID,
      headCommit: HEAD_A,
      verdict: "MINOR",
    });
    const bgReceipt = JSON.stringify({
      event: "review-receipt",
      reviewer: "codex",
      model: "gpt-5",
      effort: "high",
      baseCommit: BASE_OID,
      headCommit: HEAD_B,
      verdict: null,
    });

    writeFileSync(
      path.join(sourceDir, "session.jsonl"),
      jsonl([
        // 1. Foreground review
        {
          type: "assistant",
          timestamp: "2026-12-11T10:00:00.000Z",
          cwd: "/Users/a2f0/github/matrix3",
          gitBranch: "feat/demo",
          message: {
            content: [{ type: "tool_use", id: "toolu_fg1", name: "Bash", input: { command: "bun run agent-tool review claude" } }],
          },
        },
        {
          type: "user",
          timestamp: "2026-12-11T10:01:30.000Z",
          cwd: "/Users/a2f0/github/matrix3",
          gitBranch: "feat/demo",
          message: {
            content: [{ type: "tool_result", tool_use_id: "toolu_fg1", content: `Looks good.\nVERDICT: MINOR\n${fgReceipt}` }],
          },
        },
        // 2. Backgrounded review launched, then read twice (cat + Read) -> must count ONCE
        {
          type: "assistant",
          timestamp: "2026-12-12T12:00:00.000Z",
          cwd: "/Users/a2f0/dotfiles",
          gitBranch: "main",
          message: {
            content: [
              {
                type: "tool_use",
                id: "toolu_bg1",
                name: "Bash",
                input: { command: "cd /Users/a2f0/github/tearleads-wt/fix-x && agent-tool review codex high" },
              },
            ],
          },
        },
        {
          type: "user",
          timestamp: "2026-12-12T12:00:01.000Z",
          message: {
            content: [{ type: "tool_result", tool_use_id: "toolu_bg1", content: `Command running in background. Output: ${bgOutput}` }],
          },
        },
        {
          type: "assistant",
          timestamp: "2026-12-12T12:02:00.000Z",
          message: {
            content: [{ type: "tool_use", id: "toolu_cat1", name: "Bash", input: { command: `cat ${bgOutput}` } }],
          },
        },
        {
          type: "user",
          timestamp: "2026-12-12T12:02:01.000Z",
          message: {
            content: [{ type: "tool_result", tool_use_id: "toolu_cat1", content: `HTTP 429 rate limit exceeded\n${bgReceipt}` }],
          },
        },
        {
          type: "assistant",
          timestamp: "2026-12-12T12:02:05.000Z",
          message: {
            content: [{ type: "tool_use", id: "toolu_read1", name: "Read", input: { file_path: bgOutput } }],
          },
        },
        {
          type: "user",
          timestamp: "2026-12-12T12:02:06.000Z",
          message: {
            content: [{ type: "tool_result", tool_use_id: "toolu_read1", content: [{ type: "text", text: `HTTP 429 rate limit exceeded\n${bgReceipt}` }] }],
          },
        },
        // 3. Unrelated bun test command printing a review-receipt -> must be ignored
        {
          type: "assistant",
          timestamp: "2026-12-12T13:00:00.000Z",
          message: {
            content: [{ type: "tool_use", id: "toolu_test", name: "Bash", input: { command: "bun test" } }],
          },
        },
        {
          type: "user",
          timestamp: "2026-12-12T13:00:05.000Z",
          message: {
            content: [{ type: "tool_result", tool_use_id: "toolu_test", content: fgReceipt }],
          },
        },
      ]),
    );

    const parsed = parseTranscriptFile(path.join(sourceDir, "session.jsonl"), dir => (dir?.includes("tearleads") ? "a2f0/tearleads" : "a2f0/matrix"));
    expect(parsed.invalid).toBe(0);
    expect(parsed.reviews).toHaveLength(2);
    const fg = parsed.reviews.find(item => item.receipt.reviewer === "claude")!;
    const bg = parsed.reviews.find(item => item.receipt.reviewer === "codex")!;
    expect(fg.durationMs).toBe(90_000);
    expect(fg.branch).toBe("feat/demo");
    expect(fg.outcome).toEqual({ status: "reviewed", verdict: "MINOR" });
    expect(bg.repo).toBe("a2f0/tearleads");
    expect(bg.branch).toBeNull();
    expect(bg.outcome).toEqual({ status: "failed", reason: "quota" });

    // Dry run writes nothing
    const dry = backfillReviews({ sources: [path.join(root, "projects")], ledgerDir, dryRun: true });
    expect(dry.receiptsFound).toBe(2);
    expect(dry.written).toBe(2);
    expect(existsSync(path.join(ledgerDir, "v1"))).toBe(false);

    // Apply writes both started + finished pairs
    const first = backfillReviews({ sources: [path.join(root, "projects")], ledgerDir });
    expect(first.written).toBe(2);
    expect(first.skippedExisting).toBe(0);
    const startedFile = path.join(ledgerDir, "v1", "2026-12-11", `${fg.id}.started.json`);
    const finishedFile = path.join(ledgerDir, "v1", "2026-12-11", `${fg.id}.finished.json`);
    expect(JSON.parse(readFileSync(startedFile, "utf8"))).toMatchObject({
      schemaVersion: 1,
      event: "started",
      source: "backfill",
      reviewer: "claude",
      effort: "xhigh",
      headCommit: HEAD_A,
      machineId: null,
    });
    expect(JSON.parse(readFileSync(finishedFile, "utf8"))).toMatchObject({
      schemaVersion: 1,
      event: "finished",
      source: "backfill",
      durationMs: 90_000,
      outcome: { status: "reviewed", verdict: "MINOR" },
    });

    // Second run is a clean idempotent no-op
    const second = backfillReviews({ sources: [path.join(root, "projects")], ledgerDir });
    expect(second.written).toBe(0);
    expect(second.skippedExisting).toBe(2);
  });
});
