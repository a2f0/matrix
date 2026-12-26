import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { backfillReviews, extractTargetDir, matchRepoFromPath, parseTranscriptFile } from "../scripts/reports/reviews/backfill";
import { SPAWNS, tempDir } from "./testFixtures";

const SCRIPT = path.resolve(import.meta.dir, "../scripts/reports/reviewsBackfill.ts");
const BASE_OID = "1".repeat(40);
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const HEAD_C = "c".repeat(40);

function jsonl(entries: unknown[]): string {
  return `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`;
}

describe("reviews backfill", () => {
  test("extractTargetDir prefers review --repo, then last preceding cd (including newlines), then transcript cwd", () => {
    expect(extractTargetDir("agent-tool --repo ../other review claude", "/work/main")).toBe("/work/other");
    expect(extractTargetDir("cd /work/tearleads-wt/feat && agent-tool review agy", "/work/dotfiles")).toBe("/work/tearleads-wt/feat");
    expect(extractTargetDir("cd /Users/a2f0/github/tearleads8; agent-tool review claude", "/work/dotfiles")).toBe("/Users/a2f0/github/tearleads8");
    expect(extractTargetDir("export X=1\ncd /work/a\ncd /work/b\nagent-tool review claude", "/work/dotfiles")).toBe("/work/b");
    expect(extractTargetDir("(cd /work/sub && agent-tool review claude)", "/work/dotfiles")).toBe("/work/sub");
    expect(extractTargetDir('cd "$WT" && agent-tool review claude', "/work/dotfiles")).toBeNull();
    expect(extractTargetDir('cd "$WT" && cd relative-repo && agent-tool review claude', "/work/dotfiles")).toBeNull();
    expect(extractTargetDir('cd "$HOME"/github/tearleads && agent-tool review claude', "/work/dotfiles")).toBe(
      path.join(process.env.HOME ?? "", "github", "tearleads"),
    );
    expect(extractTargetDir("gh pr view 1 --repo a2f0/ct && agent-tool review claude", "/work/tearleads")).toBe("/work/tearleads");
    expect(extractTargetDir("agent-tool --repo=../pinned review claude", "/work/main")).toBe("/work/pinned");
    expect(extractTargetDir("cd /work/a && agent-tool review claude; cd /work/b && agent-tool review codex", "/work/dotfiles", "claude")).toBe("/work/a");
    expect(extractTargetDir("cd /work/a && agent-tool review claude; cd /work/b && agent-tool review codex", "/work/dotfiles", "codex")).toBe("/work/b");
    expect(extractTargetDir("bash -lc 'cd /work/a && agent-tool review claude'", "/work/dotfiles")).toBeNull();
    expect(extractTargetDir("pushd /work/a && agent-tool review claude", "/work/dotfiles")).toBeNull();
    expect(extractTargetDir("(cd /work/a && make); agent-tool review claude", "/work/dotfiles")).toBeNull();
    expect(extractTargetDir("bun run agent-tool review claude", "/work/matrix3")).toBe("/work/matrix3");
  });

  test("matchRepoFromPath resolves checkouts, worktrees, and numbered clones without matching /Users/<owner> or slice names", () => {
    const known = new Map([
      ["a2f0", "a2f0/a2f0"],
      ["balebase", "a2f0/balebase"],
      ["balebase-continuity", "a2f0/balebase-continuity"],
      ["tearleads", "a2f0/tearleads"],
      ["agent-tool", "a2f0/agent-tool"],
      ["matrix", "a2f0/matrix"],
    ]);
    expect(matchRepoFromPath("/Users/a2f0/tmp/unrelated", known)).toBeNull();
    expect(matchRepoFromPath(process.env.HOME ?? "/Users/a2f0", known)).toBeNull();
    expect(matchRepoFromPath("/Users/a2f0/github/matrix-secrets", known)).toBeNull();
    expect(matchRepoFromPath("/Users/a2f0/github/unmanaged-wt/agent-tool-bump", known)).toBeNull();
    expect(matchRepoFromPath("/Users/a2f0/github/a2f0", known)).toBe("a2f0/a2f0");
    expect(matchRepoFromPath("/Users/a2f0/github/tearleads-wt/fix-branch", known)).toBe("a2f0/tearleads");
    expect(matchRepoFromPath("/Users/a2f0/github/tearleads-wt/agent-tool-bump", known)).toBe("a2f0/tearleads");
    expect(matchRepoFromPath("/Users/a2f0/github/tearleads9-wt/bob-alice-native", known)).toBe("a2f0/tearleads");
    expect(matchRepoFromPath("/Users/a2f0/github/tearleads-issue3339", known)).toBe("a2f0/tearleads");
    expect(matchRepoFromPath("/Users/a2f0/github/balebase-continuity-fix", known)).toBe("a2f0/balebase-continuity");
    expect(matchRepoFromPath("/Users/a2f0/github/matrix3/checkouts/agent-tool", known)).toBe("a2f0/agent-tool");
    expect(matchRepoFromPath("/Users/a2f0/github/matrix3", known)).toBe("a2f0/matrix");
  });

  test("pairs foreground, trailing-period background, and TaskOutput receipts, preserves attempts, avoids live duplicates and rg false matches", () => {
    const root = tempDir("reviews-backfill");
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
      attempts: 3,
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
    const taskReceipt = JSON.stringify({
      event: "review-receipt",
      reviewer: "agy",
      model: null,
      effort: "high",
      baseCommit: BASE_OID,
      headCommit: HEAD_C,
      verdict: "CLEAN",
      durationMs: 120_000,
    });

    writeFileSync(
      path.join(sourceDir, "session.jsonl"),
      jsonl([
        // 1. Foreground review with attempts: 3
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
        // 2. Backgrounded review whose message has a trailing period after path, read 1 hour later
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
            content: [{ type: "tool_result", tool_use_id: "toolu_bg1", content: `Output is being written to: ${bgOutput}. You will be notified.` }],
          },
        },
        {
          type: "assistant",
          timestamp: "2026-12-12T13:05:00.000Z",
          message: {
            content: [{ type: "tool_use", id: "toolu_cat1", name: "Bash", input: { command: `cat ${bgOutput}` } }],
          },
        },
        {
          type: "user",
          timestamp: "2026-12-12T13:05:01.000Z",
          message: {
            content: [{ type: "tool_result", tool_use_id: "toolu_cat1", content: `foo.ts:429\nHTTP 401 unauthorized\n${bgReceipt}` }],
          },
        },
        {
          type: "assistant",
          timestamp: "2026-12-12T13:05:05.000Z",
          message: {
            content: [{ type: "tool_use", id: "toolu_read1", name: "Read", input: { file_path: bgOutput } }],
          },
        },
        {
          type: "user",
          timestamp: "2026-12-12T13:05:06.000Z",
          message: {
            content: [{ type: "tool_result", tool_use_id: "toolu_read1", content: [{ type: "text", text: `HTTP 401 unauthorized\n${bgReceipt}` }] }],
          },
        },
        // 3. Background review with receipt durationMs read 1h later -> finishedAt uses startedAt + durationMs,
        // and live dedup covers chained commands launching >10m into the window.
        {
          type: "assistant",
          timestamp: "2026-12-13T08:00:00.000Z",
          cwd: "/Users/a2f0/github/matrix3",
          message: {
            content: [{ type: "tool_use", id: "toolu_bg2", name: "Bash", input: { command: "agent-tool review agy" } }],
          },
        },
        {
          type: "user",
          timestamp: "2026-12-13T08:00:01.000Z",
          message: {
            content: [{ type: "tool_result", tool_use_id: "toolu_bg2", content: "Started task_id: task_987654" }],
          },
        },
        {
          type: "assistant",
          timestamp: "2026-12-13T09:05:00.000Z",
          message: {
            content: [{ type: "tool_use", id: "toolu_to1", name: "TaskOutput", input: { task_id: "task_987654" } }],
          },
        },
        {
          type: "user",
          timestamp: "2026-12-13T09:05:01.000Z",
          message: {
            content: [{ type: "tool_result", tool_use_id: "toolu_to1", content: `VERDICT: CLEAN\n${taskReceipt}` }],
          },
        },
        // 4. rg searching for "agent-tool review" must NOT match as a review command, and counts as unlinked
        {
          type: "assistant",
          timestamp: "2026-12-12T13:10:00.000Z",
          message: {
            content: [{ type: "tool_use", id: "toolu_rg", name: "Bash", input: { command: 'rg "agent-tool review" ~/.claude/projects' } }],
          },
        },
        {
          type: "user",
          timestamp: "2026-12-12T13:10:01.000Z",
          message: {
            content: [{ type: "tool_result", tool_use_id: "toolu_rg", content: fgReceipt }],
          },
        },
        // 5. Malformed receipt inside a real review result -> counted in skippedInvalid
        {
          type: "assistant",
          timestamp: "2026-12-12T13:20:00.000Z",
          message: {
            content: [{ type: "tool_use", id: "toolu_bad", name: "Bash", input: { command: "agent-tool review claude" } }],
          },
        },
        {
          type: "user",
          timestamp: "2026-12-12T13:20:01.000Z",
          message: {
            content: [{ type: "tool_result", tool_use_id: "toolu_bad", content: '{"event":"review-receipt","reviewer":"unknown"}' }],
          },
        },
      ]),
    );

    // Seed an existing live event matching #3 started 20 minutes after Bash launch (within launch-to-result window)
    const liveDir = path.join(ledgerDir, "v1", "2026-12-13");
    mkdirSync(liveDir, { recursive: true });
    writeFileSync(
      path.join(liveDir, "live-existing.started.json"),
      JSON.stringify({
        schemaVersion: 1,
        event: "started",
        id: "live-existing",
        at: "2026-12-13T08:20:00.000Z",
        source: "live",
        reviewer: "agy",
        headCommit: HEAD_C,
      }),
    );

    const parsed = parseTranscriptFile(path.join(sourceDir, "session.jsonl"), dir => (dir?.includes("tearleads") ? "a2f0/tearleads" : "a2f0/matrix"));
    expect(parsed.invalid).toBe(1);
    expect(parsed.unlinked).toBe(1);
    expect(parsed.reviews).toHaveLength(3);
    const fg = parsed.reviews.find(item => item.receipt.reviewer === "claude")!;
    const bg = parsed.reviews.find(item => item.receipt.reviewer === "codex")!;
    const taskBg = parsed.reviews.find(item => item.receipt.reviewer === "agy")!;
    expect(taskBg.finishedAt).toBe("2026-12-13T08:02:00.000Z");
    expect(taskBg.durationMs).toBe(120_000);
    expect(fg.durationMs).toBe(90_000);
    expect(fg.branch).toBe("feat/demo");
    expect(fg.outcome).toEqual({ status: "reviewed", verdict: "MINOR" });
    // Background review read 1h later records 0ms rather than bogus 3901s read delay, and foo.ts:429 did not misclassify HTTP 401 as quota!
    expect(bg.repo).toBe("a2f0/tearleads");
    expect(bg.branch).toBeNull();
    expect(bg.durationMs).toBe(0);
    expect(bg.finishedAt).toBe("2026-12-12T12:00:00.000Z");
    expect(bg.outcome).toEqual({ status: "failed", reason: "auth" });

    // Dry run writes nothing and detects the live duplicate
    const dry = backfillReviews({ sources: [path.join(root, "projects")], ledgerDir, dryRun: true });
    expect(dry.receiptsFound).toBe(3);
    expect(dry.written).toBe(2);
    expect(dry.skippedLiveDuplicate).toBe(1);
    expect(dry.skippedInvalid).toBe(1);
    expect(dry.unlinkedReceipts).toBe(1);
    expect(existsSync(path.join(ledgerDir, "v1", "2026-12-11"))).toBe(false);

    // Apply writes both non-duplicate pairs, preserving attempts.length === 3 on fg
    const first = backfillReviews({ sources: [path.join(root, "projects")], ledgerDir });
    expect(first.written).toBe(2);
    expect(first.skippedLiveDuplicate).toBe(1);
    const startedFile = path.join(ledgerDir, "v1", "2026-12-11", `${fg.id}.started.json`);
    const finishedFile = path.join(ledgerDir, "v1", "2026-12-11", `${fg.id}.finished.json`);
    expect(JSON.parse(readFileSync(startedFile, "utf8"))).toMatchObject({
      schemaVersion: 1,
      event: "started",
      id: fg.id,
      source: "backfill",
      reviewer: "claude",
      effort: "xhigh",
      headCommit: HEAD_A,
      baseCommit: BASE_OID,
      branch: "feat/demo",
      machineId: null,
    });
    const finishedPayload = JSON.parse(readFileSync(finishedFile, "utf8"));
    expect(finishedPayload).toMatchObject({
      schemaVersion: 1,
      event: "finished",
      id: fg.id,
      source: "backfill",
      durationMs: 90_000,
      outcome: { status: "reviewed", verdict: "MINOR" },
    });
    expect(finishedPayload.attempts).toHaveLength(3);

    // Second run is a clean idempotent no-op with empty written breakdowns
    const second = backfillReviews({ sources: [path.join(root, "projects")], ledgerDir });
    expect(second.written).toBe(0);
    expect(second.skippedExisting).toBe(2);
    expect(second.skippedLiveDuplicate).toBe(1);
    expect(second.byReviewer).toEqual({});
    expect(second.byRepo).toEqual({});
  });

  test("disambiguates multi-log cat commands by reviewer and skips ambiguous matches", () => {
    const root = tempDir("reviews-backfill-multi");
    const file = path.join(root, "multi.jsonl");
    const claudeLog = "/private/tmp/claude-501/s/tasks/claude.output";
    const codexLog = "/private/tmp/claude-501/s/tasks/codex.output";
    const claudeReceipt = JSON.stringify({
      event: "review-receipt",
      reviewer: "claude",
      model: null,
      effort: "xhigh",
      baseCommit: BASE_OID,
      headCommit: HEAD_A,
      verdict: "CLEAN",
    });
    const codexReceipt = JSON.stringify({
      event: "review-receipt",
      reviewer: "codex",
      model: null,
      effort: "high",
      baseCommit: BASE_OID,
      headCommit: HEAD_B,
      verdict: "MINOR",
    });
    writeFileSync(
      file,
      jsonl([
        {
          type: "assistant",
          timestamp: "2026-12-14T10:00:00.000Z",
          cwd: "/Users/a2f0/github/agent-tool",
          message: { content: [{ type: "tool_use", id: "tu_c1", name: "Bash", input: { command: "agent-tool review claude" } }] },
        },
        {
          type: "user",
          timestamp: "2026-12-14T10:00:01.000Z",
          message: { content: [{ type: "tool_result", tool_use_id: "tu_c1", content: `Output: ${claudeLog}` }] },
        },
        {
          type: "assistant",
          timestamp: "2026-12-14T10:05:00.000Z",
          cwd: "/Users/a2f0/github/tearleads",
          message: { content: [{ type: "tool_use", id: "tu_x1", name: "Bash", input: { command: "agent-tool review codex" } }] },
        },
        {
          type: "user",
          timestamp: "2026-12-14T10:05:01.000Z",
          message: { content: [{ type: "tool_result", tool_use_id: "tu_x1", content: `Output: ${codexLog}` }] },
        },
        {
          type: "assistant",
          timestamp: "2026-12-14T10:10:00.000Z",
          message: { content: [{ type: "tool_use", id: "tu_cat_both", name: "Bash", input: { command: `cat ${claudeLog} ${codexLog}` } }] },
        },
        {
          type: "user",
          timestamp: "2026-12-14T10:10:01.000Z",
          message: { content: [{ type: "tool_result", tool_use_id: "tu_cat_both", content: `${claudeReceipt}\n${codexReceipt}` }] },
        },
        // Later Read of codexLog produces the EXACT same origin ID -> deduplicated!
        {
          type: "assistant",
          timestamp: "2026-12-14T10:11:00.000Z",
          message: { content: [{ type: "tool_use", id: "tu_read_x", name: "Read", input: { file_path: codexLog } }] },
        },
        {
          type: "user",
          timestamp: "2026-12-14T10:11:01.000Z",
          message: { content: [{ type: "tool_result", tool_use_id: "tu_read_x", content: codexReceipt }] },
        },
      ]),
    );
    const parsed = parseTranscriptFile(file, dir => (dir?.includes("agent-tool") ? "a2f0/agent-tool" : "a2f0/tearleads"));
    expect(parsed.unlinked).toBe(0);
    expect(parsed.reviews).toHaveLength(2);
    expect(parsed.reviews.find(r => r.receipt.reviewer === "claude")).toMatchObject({
      repo: "a2f0/agent-tool",
      startedAt: "2026-12-14T10:00:00.000Z",
    });
    expect(parsed.reviews.find(r => r.receipt.reviewer === "codex")).toMatchObject({
      repo: "a2f0/tearleads",
      startedAt: "2026-12-14T10:05:00.000Z",
    });

    // Foreground redirect followed later by cat keeps the original command's finish duration!
    const redirFile = path.join(root, "redir.jsonl");
    const redirLog = "/private/tmp/claude-501/redir.md";
    writeFileSync(
      redirFile,
      jsonl([
        {
          type: "assistant",
          timestamp: "2026-12-14T11:00:00.000Z",
          cwd: "/Users/a2f0/github/agent-tool",
          message: { content: [{ type: "tool_use", id: "tu_redir", name: "Bash", input: { command: `agent-tool review claude > ${redirLog} 2>&1` } }] },
        },
        {
          type: "user",
          timestamp: "2026-12-14T11:01:30.000Z",
          message: { content: [{ type: "tool_result", tool_use_id: "tu_redir", content: "" }] },
        },
        {
          type: "assistant",
          timestamp: "2026-12-14T12:00:00.000Z",
          message: { content: [{ type: "tool_use", id: "tu_cat_redir", name: "Bash", input: { command: `cat ${redirLog}` } }] },
        },
        {
          type: "user",
          timestamp: "2026-12-14T12:00:01.000Z",
          message: { content: [{ type: "tool_result", tool_use_id: "tu_cat_redir", content: claudeReceipt }] },
        },
      ]),
    );
    const parsedRedir = parseTranscriptFile(redirFile, () => "a2f0/agent-tool");
    expect(parsedRedir.reviews).toHaveLength(1);
    expect(parsedRedir.reviews[0]).toMatchObject({
      startedAt: "2026-12-14T11:00:00.000Z",
      finishedAt: "2026-12-14T11:01:30.000Z",
      durationMs: 90_000,
    });

    // Reusing a tee log path on a retry attributes the retry to itself and updates the log path registration
    const retryFile = path.join(root, "retry.jsonl");
    const sharedLog = "/tmp/shared-review.md";
    writeFileSync(
      retryFile,
      jsonl([
        {
          type: "assistant",
          timestamp: "2026-12-14T13:00:00.000Z",
          cwd: "/Users/a2f0/github/agent-tool",
          message: { content: [{ type: "tool_use", id: "tu_try1", name: "Bash", input: { command: `agent-tool review claude 2>&1 | tee ${sharedLog}` } }] },
        },
        {
          type: "user",
          timestamp: "2026-12-14T13:10:00.000Z",
          message: { content: [{ type: "tool_result", tool_use_id: "tu_try1", content: "Timed out" }] },
        },
        {
          type: "assistant",
          timestamp: "2026-12-14T13:11:00.000Z",
          cwd: "/Users/a2f0/github/agent-tool",
          message: { content: [{ type: "tool_use", id: "tu_try2", name: "Bash", input: { command: `agent-tool review claude 2>&1 | tee ${sharedLog}` } }] },
        },
        {
          type: "user",
          timestamp: "2026-12-14T13:12:00.000Z",
          message: { content: [{ type: "tool_result", tool_use_id: "tu_try2", content: `VERDICT: CLEAN\n${claudeReceipt}` }] },
        },
        // Later cat of /private/tmp/shared-review.md maps to tu_try2 (same ID, no duplicate)
        {
          type: "assistant",
          timestamp: "2026-12-14T13:15:00.000Z",
          message: { content: [{ type: "tool_use", id: "tu_cat_retry", name: "Bash", input: { command: `cat /private${sharedLog}` } }] },
        },
        {
          type: "user",
          timestamp: "2026-12-14T13:15:01.000Z",
          message: { content: [{ type: "tool_result", tool_use_id: "tu_cat_retry", content: claudeReceipt }] },
        },
        // Ambiguous cat of two same-reviewer logs is skipped as unlinked
        {
          type: "assistant",
          timestamp: "2026-12-14T14:00:00.000Z",
          message: { content: [{ type: "tool_use", id: "tu_amb1", name: "Bash", input: { command: "agent-tool review claude > /tmp/amb1.log" } }] },
        },
        {
          type: "user",
          timestamp: "2026-12-14T14:01:00.000Z",
          message: { content: [{ type: "tool_result", tool_use_id: "tu_amb1", content: "" }] },
        },
        {
          type: "assistant",
          timestamp: "2026-12-14T14:02:00.000Z",
          message: { content: [{ type: "tool_use", id: "tu_amb2", name: "Bash", input: { command: "agent-tool review claude > /tmp/amb2.log" } }] },
        },
        {
          type: "user",
          timestamp: "2026-12-14T14:03:00.000Z",
          message: { content: [{ type: "tool_result", tool_use_id: "tu_amb2", content: "" }] },
        },
        {
          type: "assistant",
          timestamp: "2026-12-14T14:04:00.000Z",
          message: { content: [{ type: "tool_use", id: "tu_amb_cat", name: "Bash", input: { command: "cat /tmp/amb1.log /tmp/amb2.log" } }] },
        },
        {
          type: "user",
          timestamp: "2026-12-14T14:04:01.000Z",
          message: { content: [{ type: "tool_result", tool_use_id: "tu_amb_cat", content: claudeReceipt }] },
        },
      ]),
    );
    const parsedRetry = parseTranscriptFile(retryFile, () => "a2f0/agent-tool");
    expect(parsedRetry.reviews).toHaveLength(1);
    expect(parsedRetry.reviews[0]).toMatchObject({
      startedAt: "2026-12-14T13:11:00.000Z",
      finishedAt: "2026-12-14T13:12:00.000Z",
      durationMs: 60_000,
    });
    expect(parsedRetry.unlinked).toBe(1);

    // Shell-backgrounded `&` command without `wait` is treated as background, never 1s launch duration
    const bgAmpFile = path.join(root, "bg-amp.jsonl");
    const bgAmpLog = "/tmp/bg-amp.log";
    writeFileSync(
      bgAmpFile,
      jsonl([
        {
          type: "assistant",
          timestamp: "2026-12-14T15:00:00.000Z",
          cwd: "/Users/a2f0/github/agent-tool",
          message: { content: [{ type: "tool_use", id: "tu_amp", name: "Bash", input: { command: `agent-tool review claude > ${bgAmpLog} 2>&1 &` } }] },
        },
        {
          type: "user",
          timestamp: "2026-12-14T15:00:01.000Z",
          message: { content: [{ type: "tool_result", tool_use_id: "tu_amp", content: "" }] },
        },
        {
          type: "assistant",
          timestamp: "2026-12-14T15:03:00.000Z",
          message: { content: [{ type: "tool_use", id: "tu_amp_cat", name: "Bash", input: { command: `cat ${bgAmpLog}` } }] },
        },
        {
          type: "user",
          timestamp: "2026-12-14T15:03:01.000Z",
          message: { content: [{ type: "tool_result", tool_use_id: "tu_amp_cat", content: claudeReceipt }] },
        },
      ]),
    );
    const parsedAmp = parseTranscriptFile(bgAmpFile, () => "a2f0/agent-tool");
    expect(parsedAmp.reviews).toHaveLength(1);
    expect(parsedAmp.reviews[0]).toMatchObject({
      startedAt: "2026-12-14T15:00:00.000Z",
      finishedAt: "2026-12-14T15:00:00.000Z",
      durationMs: 0,
    });

    // Foreground `&>` redirect followed later by cat keeps the original command's finish duration!
    const ampRedirFile = path.join(root, "amp-redir.jsonl");
    const ampRedirLog = "/tmp/amp-redir.log";
    writeFileSync(
      ampRedirFile,
      jsonl([
        {
          type: "assistant",
          timestamp: "2026-12-14T16:00:00.000Z",
          cwd: "/Users/a2f0/github/agent-tool",
          message: { content: [{ type: "tool_use", id: "tu_amp_r", name: "Bash", input: { command: `agent-tool review claude &> ${ampRedirLog}` } }] },
        },
        {
          type: "user",
          timestamp: "2026-12-14T16:02:00.000Z",
          message: { content: [{ type: "tool_result", tool_use_id: "tu_amp_r", content: "" }] },
        },
        {
          type: "assistant",
          timestamp: "2026-12-14T16:10:00.000Z",
          message: { content: [{ type: "tool_use", id: "tu_amp_r_cat", name: "Bash", input: { command: `cat ${ampRedirLog}` } }] },
        },
        {
          type: "user",
          timestamp: "2026-12-14T16:10:01.000Z",
          message: { content: [{ type: "tool_result", tool_use_id: "tu_amp_r_cat", content: claudeReceipt }] },
        },
      ]),
    );
    const parsedAmpRedir = parseTranscriptFile(ampRedirFile, () => "a2f0/agent-tool");
    expect(parsedAmpRedir.reviews).toHaveLength(1);
    expect(parsedAmpRedir.reviews[0]).toMatchObject({
      startedAt: "2026-12-14T16:00:00.000Z",
      finishedAt: "2026-12-14T16:02:00.000Z",
      durationMs: 120_000,
    });
  });

  test("links review auto and --fallback multi-receipt runs while honoring exclusions, quotes/$(...), continuations, & boundaries, and sequential timing", () => {
    const root = tempDir("reviews-backfill-auto-fallback");
    const file = path.join(root, "fallback.jsonl");
    const bgLog = "/private/tmp/claude-501/s/tasks/bg-fallback.output";
    const agyFailedReceipt = JSON.stringify({
      event: "review-receipt",
      reviewer: "agy",
      model: null,
      effort: "xhigh",
      baseCommit: BASE_OID,
      headCommit: HEAD_A,
      verdict: null,
      reason: "quota",
      durationMs: 12_000,
    });
    const claudeOkReceipt = JSON.stringify({
      event: "review-receipt",
      reviewer: "claude",
      model: "claude-opus-5-6",
      effort: "xhigh",
      baseCommit: BASE_OID,
      headCommit: HEAD_A,
      verdict: "CLEAN",
      durationMs: 45_000,
    });
    const autoClaudeReceipt = JSON.stringify({
      event: "review-receipt",
      reviewer: "claude",
      model: "claude-opus-5-6",
      effort: "high",
      baseCommit: BASE_OID,
      headCommit: HEAD_B,
      verdict: "MINOR",
      durationMs: 30_000,
    });
    const excludedAgyReceipt = JSON.stringify({
      event: "review-receipt",
      reviewer: "agy",
      model: null,
      effort: "high",
      baseCommit: BASE_OID,
      headCommit: HEAD_B,
      verdict: "CLEAN",
      durationMs: 15_000,
    });
    const unrelatedCodexReceipt = JSON.stringify({
      event: "review-receipt",
      reviewer: "codex",
      model: null,
      effort: "high",
      baseCommit: BASE_OID,
      headCommit: HEAD_C,
      verdict: "CLEAN",
      durationMs: 25_000,
    });
    const parallelClaudeReceipt = JSON.stringify({
      event: "review-receipt",
      reviewer: "claude",
      model: "claude-opus-5-6",
      effort: "xhigh",
      baseCommit: BASE_OID,
      headCommit: HEAD_C,
      verdict: "CLEAN",
      durationMs: 22_000,
    });
    writeFileSync(
      file,
      jsonl([
        {
          type: "assistant",
          timestamp: "2026-12-26T10:00:00.000Z",
          cwd: "/Users/a2f0/github/matrix",
          gitBranch: "feat/fallback",
          message: {
            content: [
              {
                type: "tool_use",
                id: "tu_fb",
                name: "Bash",
                input: {
                  command:
                    'bun run agent-tool --repo checkouts/agent-tool review agy high --base "$(git merge-base HEAD origin/main)" \\\n  --fallback --exclude codex',
                  run_in_background: true,
                },
              },
            ],
          },
        },
        {
          type: "user",
          timestamp: "2026-12-26T10:00:01.000Z",
          message: { content: [{ type: "tool_result", tool_use_id: "tu_fb", content: `Background output: ${bgLog}` }] },
        },
        {
          type: "assistant",
          timestamp: "2026-12-26T10:10:00.000Z",
          message: { content: [{ type: "tool_use", id: "tu_fb_read", name: "Read", input: { file_path: bgLog } }] },
        },
        {
          type: "user",
          timestamp: "2026-12-26T10:10:01.000Z",
          message: {
            content: [{ type: "tool_result", tool_use_id: "tu_fb_read", content: `${agyFailedReceipt}\n${claudeOkReceipt}\n${unrelatedCodexReceipt}` }],
          },
        },
        {
          type: "assistant",
          timestamp: "2026-12-26T11:00:00.000Z",
          cwd: "/Users/a2f0/github/matrix",
          gitBranch: "feat/auto",
          message: {
            content: [{ type: "tool_use", id: "tu_auto", name: "Bash", input: { command: "bun run agent-tool review auto \\\n  high --exclude agy" } }],
          },
        },
        {
          type: "user",
          timestamp: "2026-12-26T11:00:35.000Z",
          message: { content: [{ type: "tool_result", tool_use_id: "tu_auto", content: `${autoClaudeReceipt}\n${excludedAgyReceipt}` }] },
        },
        {
          type: "assistant",
          timestamp: "2026-12-26T12:00:00.000Z",
          cwd: "/Users/a2f0/github/matrix",
          message: {
            content: [{ type: "tool_use", id: "tu_narrow", name: "Bash", input: { command: "bun run agent-tool review agy --fallback opencode" } }],
          },
        },
        {
          type: "user",
          timestamp: "2026-12-26T12:00:30.000Z",
          message: { content: [{ type: "tool_result", tool_use_id: "tu_narrow", content: unrelatedCodexReceipt }] },
        },
        {
          type: "assistant",
          timestamp: "2026-12-26T13:00:00.000Z",
          cwd: "/Users/a2f0/github/matrix",
          message: {
            content: [
              {
                type: "tool_use",
                id: "tu_par",
                name: "Bash",
                input: {
                  command:
                    "bun run agent-tool --repo checkouts/agent-tool review auto 2>&1 & bun run agent-tool --repo checkouts/tearleads review codex --fallback --exclude claude & wait",
                },
              },
            ],
          },
        },
        {
          type: "user",
          timestamp: "2026-12-26T13:00:30.000Z",
          message: { content: [{ type: "tool_result", tool_use_id: "tu_par", content: parallelClaudeReceipt }] },
        },
      ]),
    );

    expect(extractTargetDir("bun run agent-tool --repo checkouts/agent-tool review auto", "/Users/a2f0/github/matrix", "claude")).toBe(
      "/Users/a2f0/github/matrix/checkouts/agent-tool",
    );
    expect(
      extractTargetDir(
        'bun run agent-tool --repo checkouts/agent-tool review agy --base "$(git merge-base HEAD origin/main)" --fallback',
        "/Users/a2f0/github/matrix",
        "claude",
      ),
    ).toBe("/Users/a2f0/github/matrix/checkouts/agent-tool");
    expect(
      extractTargetDir(
        "bun run agent-tool --repo checkouts/agent-tool review auto 2>&1 & bun run agent-tool --repo checkouts/tearleads review codex --fallback --exclude claude & wait",
        "/Users/a2f0/github/matrix",
        "claude",
      ),
    ).toBe("/Users/a2f0/github/matrix/checkouts/agent-tool");

    const parsed = parseTranscriptFile(file, dir => (dir?.includes("agent-tool") ? "a2f0/agent-tool" : "a2f0/matrix"));
    // Excluded codex (tu_fb), excluded agy (tu_auto), and out-of-list codex (tu_narrow) stay unlinked.
    expect(parsed.unlinked).toBe(3);
    expect(parsed.invalid).toBe(0);
    expect(parsed.reviews).toHaveLength(4);
    const fbAgy = parsed.reviews.find(r => r.receipt.reviewer === "agy" && r.receipt.headCommit === HEAD_A)!;
    const fbClaude = parsed.reviews.find(r => r.receipt.reviewer === "claude" && r.receipt.headCommit === HEAD_A)!;
    const autoClaude = parsed.reviews.find(r => r.receipt.reviewer === "claude" && r.receipt.headCommit === HEAD_B)!;
    const parClaude = parsed.reviews.find(r => r.receipt.reviewer === "claude" && r.receipt.headCommit === HEAD_C)!;
    expect(fbAgy).toMatchObject({
      repo: "a2f0/agent-tool",
      startedAt: "2026-12-26T10:00:00.000Z",
      finishedAt: "2026-12-26T10:00:12.000Z",
      outcome: { status: "failed", reason: "quota" },
      durationMs: 12_000,
    });
    expect(fbClaude).toMatchObject({
      repo: "a2f0/agent-tool",
      startedAt: "2026-12-26T10:00:12.000Z",
      finishedAt: "2026-12-26T10:00:57.000Z",
      outcome: { status: "reviewed", verdict: "CLEAN" },
      durationMs: 45_000,
    });
    expect(autoClaude).toMatchObject({ repo: "a2f0/matrix", branch: "feat/auto", outcome: { status: "reviewed", verdict: "MINOR" }, durationMs: 30_000 });
    expect(parClaude).toMatchObject({ repo: "a2f0/agent-tool", outcome: { status: "reviewed", verdict: "CLEAN" }, durationMs: 22_000 });
  });

  test(
    "CLI honors AGENT_TOOL_REVIEWS_DIR and rejects missing or non-directory --source",
    () => {
      const root = tempDir("reviews-backfill-cli");
      const srcDir = path.join(root, "src");
      const ledgerDir = path.join(root, "ledger");
      const notDir = path.join(root, "file.txt");
      mkdirSync(srcDir, { recursive: true });
      writeFileSync(notDir, "hello");

      const ok = spawnSync(process.execPath, [SCRIPT, "--source", srcDir, "--dry-run"], {
        env: { ...process.env, AGENT_TOOL_REVIEWS_DIR: ledgerDir },
        encoding: "utf8",
      });
      expect(ok.status).toBe(0);
      expect(JSON.parse(ok.stdout)).toMatchObject({ dryRun: true, ledgerDir, filesScanned: 0, written: 0 });

      const missing = spawnSync(process.execPath, [SCRIPT, "--source", path.join(root, "nope")], { encoding: "utf8" });
      expect(missing.status).toBe(1);
      expect(missing.stderr).toContain("Source directory does not exist");

      const fileErr = spawnSync(process.execPath, [SCRIPT, "--source", notDir], { encoding: "utf8" });
      expect(fileErr.status).toBe(1);
      expect(fileErr.stderr).toContain("Source path is not a directory");

      const emptyHome = path.join(root, "empty-home");
      const customClaude = path.join(root, "custom-claude");
      mkdirSync(emptyHome, { recursive: true });
      mkdirSync(path.join(customClaude, "projects"), { recursive: true });
      const fromEnv = spawnSync(process.execPath, [SCRIPT, "--dry-run"], {
        env: { ...process.env, HOME: emptyHome, CLAUDE_CONFIG_DIR: customClaude, AGENT_TOOL_REVIEWS_DIR: ledgerDir },
        encoding: "utf8",
      });
      expect(fromEnv.status).toBe(0);
      expect(JSON.parse(fromEnv.stdout).sources).toEqual([realpathSync(path.join(customClaude, "projects"))]);
    },
    SPAWNS,
  );
});
