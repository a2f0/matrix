import { beforeEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ROOT } from "./cli";
import { gitIn, gitInit, SPAWNS, tempDir } from "./testFixtures";

const SOURCE = path.join(ROOT, "scripts", "cron");
const BUN_VERSION = "9.9.9";
let temporary: string, github: string, home: string, stubLog: string, tools: string;

interface Run {
  status: number | null;
  stdout: string;
}

function writeExecutable(file: string, lines: string[]): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o755 });
}

/**
 * A `bun` stub that records its cwd and arguments, prints the file of each
 * `pattern=file` rule in STUB_OUT that matches, and fails for each
 * `pattern=code` rule in STUB_FAIL.
 */
const BUN_STUB = [
  "#!/bin/bash",
  `printf '%s|%s\\n' "$(pwd -P)" "$*" >> "$STUB_LOG"`,
  `case " $* " in`,
  `  *" space --help "*) printf '%s\\n' "\${STUB_SPACE_HELP:---min-age}" ;;`,
  `  *" health "*) echo "HEALTH REPORT" ;;`,
  `  *" space "*) echo "Totals: 1 GB" ;;`,
  "esac",
  `IFS=';' read -r -a outputs <<< "\${STUB_OUT:-}"`,
  `for rule in \${outputs[@]+"\${outputs[@]}"}; do`,
  `  case "$*" in *"\${rule%=*}"*) cat "\${rule##*=}" ;; esac`,
  "done",
  `IFS=';' read -r -a rules <<< "\${STUB_FAIL:-}"`,
  `for rule in \${rules[@]+"\${rules[@]}"}; do`,
  `  case "$*" in *"\${rule%=*}"*) exit "\${rule##*=}" ;; esac`,
  "done",
];

/**
 * A `curl` stub for the live site: it records each URL, serves STUB_SITE's
 * files by path (the first STUB_STALE requests for / get stale.html), and
 * writes an SVG content type for -D.
 */
const CURL_STUB = [
  "#!/bin/bash",
  `headers=""; url=""`,
  `while [ $# -gt 0 ]; do case "$1" in -D) headers="$2"; shift 2 ;; https://*) url="$1"; shift ;; *) shift ;; esac; done`,
  `printf 'curl|%s\\n' "\${url%%\\?*}" >> "$STUB_LOG"`,
  `page="\${url#https://metrics.tearleads.com}"; page="\${page%%\\?*}"`,
  `if [ "$page" = "/" ]; then`,
  `  count=$(( $(cat "$STUB_SITE/.root" 2>/dev/null || echo 0) + 1 )); echo "$count" > "$STUB_SITE/.root"`,
  `  if [ "$count" -le "\${STUB_STALE:-0}" ]; then page="/stale.html"; else page="/index.html"; fi`,
  "fi",
  `[ -n "$headers" ] && printf 'content-type: image/svg+xml\\r\\n' > "$headers"`,
  `[ -f "$STUB_SITE$page" ] || exit 22`,
  `cat "$STUB_SITE$page"`,
];

/** `date +%u` answers STUB_DOW; every other call is the real date. */
const DATE_STUB = ["#!/bin/bash", `if [ "$1" = "+%u" ] && [ -n "\${STUB_DOW:-}" ]; then echo "$STUB_DOW"; exit 0; fi`, `exec /bin/date "$@"`];

/** A matrix workspace holding a copy of the cron scripts, as a committed repository with an origin. */
function workspace(name: string, bunVersion = BUN_VERSION): string {
  const root = path.join(github, name);
  mkdirSync(path.join(root, "scripts", "cron"), { recursive: true });
  for (const script of readdirSync(SOURCE).filter(file => file.endsWith(".sh"))) {
    copyFileSync(path.join(SOURCE, script), path.join(root, "scripts", "cron", script));
  }
  writeFileSync(path.join(root, ".mise.toml"), `[tools]\nbun = "${bunVersion}"\n`);
  return commit(root);
}

function commit(root: string): string {
  gitInit(root);
  gitIn(root, "add", "-A");
  gitIn(root, "commit", "-q", "-m", "fixture");
  const origin = path.join(temporary, "origins", `${path.basename(root)}.git`);
  mkdirSync(origin, { recursive: true });
  gitIn(origin, "init", "-q", "--bare");
  gitIn(root, "remote", "add", "origin", origin);
  gitIn(root, "push", "-q", "-u", "origin", "main");
  return root;
}

/** Runs a script the way Hermes does: a shim in ~/.hermes/scripts executes the tracked copy, from an unrelated cwd. */
function run(root: string, script: string, env: Record<string, string> = {}): Run {
  const shim = path.join(home, ".hermes", "scripts", script);
  writeExecutable(shim, ["#!/usr/bin/env bash", `exec "${path.join(root, "scripts", "cron", script)}" "$@"`]);
  const result = spawnSync(shim, [], {
    cwd: temporary,
    env: { HOME: home, PATH: `${tools}:/usr/bin:/bin`, TMPDIR: path.join(temporary, "tmp"), STUB_LOG: stubLog, GIT_CONFIG_NOSYSTEM: "1", ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 25_000,
  });
  return { status: result.status, stdout: result.stdout };
}

function calls(): string[] {
  try {
    return readFileSync(stubLog, "utf8").trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

function logs(name: string): string[] {
  const directory = path.join(home, ".hermes", "logs", name);
  return readdirSync(directory).map(file => path.join(directory, file));
}

beforeEach(() => {
  temporary = realpathSync(tempDir("matrix-cron"));
  github = path.join(temporary, "github");
  home = path.join(temporary, "home");
  stubLog = path.join(temporary, "calls.log");
  mkdirSync(github);
  mkdirSync(path.join(temporary, "tmp"));
  const bin = path.join(home, ".local", "share", "mise", "installs", "bun", BUN_VERSION, "bin");
  writeExecutable(path.join(bin, "bun"), BUN_STUB);
  writeExecutable(path.join(bin, "date"), DATE_STUB);
  tools = path.join(temporary, "tools");
  writeExecutable(path.join(tools, "curl"), CURL_STUB);
  writeExecutable(path.join(tools, "sleep"), ["#!/bin/bash", `printf 'sleep|%s\\n' "$*" >> "$STUB_LOG"`]);
});

describe("matrix-health.sh", () => {
  test(
    "syncs and prints the health report from the workspace that holds it",
    () => {
      const root = workspace("matrix-a");
      const result = run(root, "matrix-health.sh");
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("HEALTH REPORT\n");
      expect(calls()).toEqual([`${root}|run --silent sync`, `${root}|run --silent health --remote --markdown`]);
    },
    SPAWNS,
  );

  test(
    "notes a failed sync and still prints the report",
    () => {
      const root = workspace("matrix-a");
      const result = run(root, "matrix-health.sh", { STUB_FAIL: "run --silent sync=2" });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("> `bun run sync` reported errors; the not-ready checkouts below show which.\n\nHEALTH REPORT\n");
    },
    SPAWNS,
  );

  test(
    "refuses a pinned Bun that is not installed",
    () => {
      const root = workspace("matrix-a", "0.0.1");
      const result = run(root, "matrix-health.sh");
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("matrix health: pinned Bun '0.0.1'");
      expect(calls()).toEqual([]);
    },
    SPAWNS,
  );

  test(
    "fast-forwards a clean main workspace when origin advances and skips self-pull when dirty",
    () => {
      const root = workspace("matrix-a");
      const pusher = path.join(temporary, "pusher");
      gitIn(temporary, "clone", "-q", "-b", "main", path.join(temporary, "origins", "matrix-a.git"), pusher);
      writeFileSync(path.join(pusher, "README.md"), "updated\n");
      gitIn(pusher, "add", "README.md");
      gitIn(pusher, "commit", "-q", "-m", "advance");
      gitIn(pusher, "push", "-q", "origin", "main");
      const targetHead = gitIn(pusher, "rev-parse", "HEAD");

      const updated = run(root, "matrix-health.sh", { STUB_FAIL: "install --frozen-lockfile=1" });
      expect(updated.status).toBe(0);
      expect(gitIn(root, "rev-parse", "HEAD")).toBe(targetHead);
      expect(updated.stdout).toContain("Could not refresh dependencies");

      // Next run retries bun install even though HEAD is already current, then clears the pending marker.
      const retried = run(root, "matrix-health.sh");
      expect(retried.status).toBe(0);
      expect(retried.stdout).toBe("HEALTH REPORT\n");
      expect(calls()).toEqual([
        `${root}|install --frozen-lockfile`,
        `${root}|run --silent sync`,
        `${root}|run --silent health --remote --markdown`,
        `${root}|install --frozen-lockfile`,
        `${root}|run --silent sync`,
        `${root}|run --silent health --remote --markdown`,
      ]);

      // Advance origin again; a dirty workspace must not pull or reinstall, yet health still runs.
      writeFileSync(path.join(pusher, "README.md"), "second\n");
      gitIn(pusher, "add", "README.md");
      gitIn(pusher, "commit", "-q", "-m", "advance-2");
      gitIn(pusher, "push", "-q", "origin", "main");
      writeFileSync(path.join(root, "local.tmp"), "wip\n");
      const dirty = run(root, "matrix-health.sh");
      expect(dirty.status).toBe(0);
      expect(gitIn(root, "rev-parse", "HEAD")).toBe(targetHead);
      expect(readFileSync(path.join(root, "local.tmp"), "utf8")).toBe("wip\n");
      expect(calls().filter(entry => entry.includes("install --frozen-lockfile"))).toHaveLength(2);
    },
    SPAWNS,
  );

  test(
    "serializes concurrent jobs via the workspace lock and reclaims dead-PID and aged pidless locks",
    async () => {
      const root = workspace("matrix-a");
      const lockDir = path.join(home, ".hermes", "locks");
      const readyFile = path.join(temporary, "lock-ready");
      const holder = spawn(
        "bash",
        [
          "-c",
          `. "${path.join(root, "scripts", "cron", "lib.sh")}"; cron_acquire_lock "${root}" "holder-job" || exit 1; touch "${readyFile}"; exec /bin/sleep 30`,
        ],
        {
          env: { HOME: home, PATH: "/usr/bin:/bin", MATRIX_CRON_LOCK_DIR: lockDir },
          stdio: "ignore",
        },
      );
      let lockName = "";
      try {
        const deadline = Date.now() + 5_000;
        while (!existsSync(readyFile) && Date.now() < deadline) await Bun.sleep(25);
        expect(existsSync(readyFile)).toBe(true);
        lockName = readdirSync(lockDir).find(name => name.endsWith(".lock")) ?? "";
        expect(lockName).not.toBe("");

        const contended = run(root, "matrix-health.sh", { MATRIX_CRON_LOCK_DIR: lockDir, MATRIX_CRON_LOCK_WAIT: "0" });
        expect(contended.status).toBe(1);
        expect(contended.stdout).toContain("timed out after 0s waiting for workspace lock held by 'holder-job'");

        // Even an old lock (e.g. after machine sleep) is NOT reclaimed while its holder PID & start time match.
        const fourHoursAgo = Math.floor(Date.now() / 1000) - 4 * 3600;
        utimesSync(path.join(lockDir, lockName), fourHoursAgo, fourHoursAgo);
        const stillHeld = run(root, "matrix-health.sh", { MATRIX_CRON_LOCK_DIR: lockDir, MATRIX_CRON_LOCK_WAIT: "0" });
        expect(stillHeld.status).toBe(1);
        expect(stillHeld.stdout).toContain("held by 'holder-job'");
      } finally {
        holder.kill("SIGKILL");
        await new Promise(resolve => holder.once("close", resolve));
      }

      // Dead-PID lock is reclaimed automatically.
      const recovered = run(root, "matrix-health.sh", { MATRIX_CRON_LOCK_DIR: lockDir, MATRIX_CRON_LOCK_WAIT: "0" });
      expect(recovered.status).toBe(0);
      expect(recovered.stdout).toBe("HEALTH REPORT\n");
      expect(readdirSync(lockDir)).toEqual([]);

      // PID reuse (same live PID, mismatched recorded lstart) is also reclaimed automatically.
      const reusedLock = path.join(lockDir, lockName);
      mkdirSync(reusedLock, { recursive: true });
      writeFileSync(path.join(reusedLock, "pid"), `${process.pid}\n`);
      writeFileSync(path.join(reusedLock, "lstart"), "Mon Jan  1 00:00:00 2001\n");
      const fromReused = run(root, "matrix-health.sh", { MATRIX_CRON_LOCK_DIR: lockDir, MATRIX_CRON_LOCK_WAIT: "0" });
      expect(fromReused.status).toBe(0);
      expect(fromReused.stdout).toBe("HEALTH REPORT\n");
      expect(readdirSync(lockDir)).toEqual([]);

      // Aged pidless lock (simulating kill before writing pid or ENOSPC) is also reclaimed.
      const orphanLock = path.join(lockDir, lockName);
      mkdirSync(orphanLock, { recursive: true });
      const threeMinutesAgo = Math.floor(Date.now() / 1000) - 180;
      utimesSync(orphanLock, threeMinutesAgo, threeMinutesAgo);
      const fromPidless = run(root, "matrix-health.sh", { MATRIX_CRON_LOCK_DIR: lockDir, MATRIX_CRON_LOCK_WAIT: "0" });
      expect(fromPidless.status).toBe(0);
      expect(fromPidless.stdout).toBe("HEALTH REPORT\n");
      expect(readdirSync(lockDir)).toEqual([]);

      // Unwritable lock root fails fast instead of waiting.
      const blockerFile = path.join(temporary, "not-a-dir");
      writeFileSync(blockerFile, "file\n");
      const unwritable = run(root, "matrix-health.sh", { MATRIX_CRON_LOCK_DIR: blockerFile, MATRIX_CRON_LOCK_WAIT: "60" });
      expect(unwritable.status).toBe(1);
      expect(unwritable.stdout).toContain("not writable");
    },
    SPAWNS,
  );
});

describe("matrix-space-cleanup.sh", () => {
  const SPACE = "run --silent space --siblings --builds --min-age 8h";

  test(
    "cleans builds on weekdays, adds --machine on Sundays, and keeps the newest 30 reports",
    () => {
      const root = workspace("matrix-a");
      const reports = path.join(home, ".hermes", "logs", "matrix-space-cleanup");
      mkdirSync(reports, { recursive: true });
      for (let day = 1; day <= 31; day++) {
        const file = path.join(reports, `2026-01-${String(day).padStart(2, "0")}T030000.txt`);
        writeFileSync(file, "old\n");
        utimesSync(file, day * 86_400, day * 86_400);
      }
      const weekday = run(root, "matrix-space-cleanup.sh", { STUB_DOW: "3" });
      expect(weekday.status).toBe(0);
      expect(weekday.stdout.split("\n").slice(0, 2)).toEqual(["Matrix nightly space cleanup", "Totals: 1 GB"]);
      expect(logs("matrix-space-cleanup")).toHaveLength(30);
      expect(logs("matrix-space-cleanup")).not.toContain(path.join(reports, "2026-01-01T030000.txt"));
      const sunday = run(root, "matrix-space-cleanup.sh", { STUB_DOW: "7" });
      expect(sunday.stdout).toStartWith("Matrix nightly space cleanup (with --machine)\n");
      expect(calls()).toEqual([
        `${root}|run --silent space --help`,
        `${root}|${SPACE} --apply`,
        `${root}|run --silent space --help`,
        `${root}|${SPACE} --machine --apply`,
      ]);
    },
    SPAWNS,
  );

  test(
    "cleans nothing when the installed agent-tool lacks --min-age",
    () => {
      const root = workspace("matrix-a");
      const result = run(root, "matrix-space-cleanup.sh", { STUB_SPACE_HELP: "usage: space" });
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("lacks 'space --min-age'");
      expect(calls()).toEqual([`${root}|run --silent space --help`]);
    },
    SPAWNS,
  );

  test(
    "reports agent-tool's failure with its exit status",
    () => {
      const root = workspace("matrix-a");
      const result = run(root, "matrix-space-cleanup.sh", { STUB_DOW: "3", STUB_FAIL: `${SPACE}=3` });
      expect(result.status).toBe(3);
      expect(result.stdout).toContain("agent-tool space exited 3; last lines:");
    },
    SPAWNS,
  );

  test(
    "warns with sync output when self-pull or post-pull install fails and still cleans",
    () => {
      const root = workspace("matrix-a");
      gitIn(root, "remote", "set-url", "origin", path.join(temporary, "missing-origin.git"));
      const pullFail = run(root, "matrix-space-cleanup.sh", { STUB_DOW: "3" });
      expect(pullFail.status).toBe(0);
      expect(pullFail.stdout.split("\n").slice(0, 2)).toEqual(["Matrix nightly space cleanup", "Totals: 1 GB"]);
      expect(pullFail.stdout).toContain("WARN: could not fast-forward");

      // Restore origin, advance it, and fail bun install: cleanup runs first and warns about the post-cleanup install failure.
      gitIn(root, "remote", "set-url", "origin", path.join(temporary, "origins", "matrix-a.git"));
      const pusher = path.join(temporary, "space-pusher");
      gitIn(temporary, "clone", "-q", "-b", "main", path.join(temporary, "origins", "matrix-a.git"), pusher);
      writeFileSync(path.join(pusher, "README.md"), "space-advance\n");
      gitIn(pusher, "add", "README.md");
      gitIn(pusher, "commit", "-q", "-m", "advance");
      gitIn(pusher, "push", "-q", "origin", "main");
      const installFail = run(root, "matrix-space-cleanup.sh", {
        STUB_DOW: "3",
        STUB_FAIL: "install --frozen-lockfile=1",
      });
      expect(installFail.status).toBe(0);
      expect(installFail.stdout.split("\n").slice(0, 2)).toEqual(["Matrix nightly space cleanup", "Totals: 1 GB"]);
      expect(installFail.stdout).toContain("WARN: could not refresh dependencies");
    },
    SPAWNS,
  );

  test(
    "still cleans when the workspace lock cannot be acquired, but skips pull and install",
    async () => {
      const root = workspace("matrix-a");
      const beforeHead = gitIn(root, "rev-parse", "HEAD");
      const pusher = path.join(temporary, "space-locked-pusher");
      gitIn(temporary, "clone", "-q", "-b", "main", path.join(temporary, "origins", "matrix-a.git"), pusher);
      writeFileSync(path.join(pusher, "README.md"), "locked-advance\n");
      gitIn(pusher, "add", "README.md");
      gitIn(pusher, "commit", "-q", "-m", "advance");
      gitIn(pusher, "push", "-q", "origin", "main");

      const lockDir = path.join(home, ".hermes", "locks");
      const readyFile = path.join(temporary, "space-lock-ready");
      const holder = spawn(
        "bash",
        [
          "-c",
          `. "${path.join(root, "scripts", "cron", "lib.sh")}"; cron_acquire_lock "${root}" "metrics-job" || exit 1; touch "${readyFile}"; exec /bin/sleep 30`,
        ],
        {
          env: { HOME: home, PATH: "/usr/bin:/bin", MATRIX_CRON_LOCK_DIR: lockDir },
          stdio: "ignore",
        },
      );
      try {
        const deadline = Date.now() + 5_000;
        while (!existsSync(readyFile) && Date.now() < deadline) await Bun.sleep(25);
        expect(existsSync(readyFile)).toBe(true);

        const result = run(root, "matrix-space-cleanup.sh", {
          STUB_DOW: "3",
          MATRIX_CRON_LOCK_DIR: lockDir,
          MATRIX_CRON_LOCK_WAIT: "0",
        });
        expect(result.status).toBe(0);
        expect(result.stdout).toContain("WARN: proceeding with space cleanup without workspace lock.");
        expect(result.stdout).toContain("Totals: 1 GB");
        expect(result.stdout).toContain("WARN: skipped workspace refresh because workspace lock was not acquired.");
        expect(gitIn(root, "rev-parse", "HEAD")).toBe(beforeHead);
        expect(calls().filter(entry => entry.includes("install --frozen-lockfile"))).toEqual([]);
      } finally {
        holder.kill("SIGKILL");
        await new Promise(resolve => holder.once("close", resolve));
      }
    },
    SPAWNS,
  );
});

describe("tearleads-metrics-nightly.sh", () => {
  let root: string, tearleads: string, reader: string, writer: string;

  /** The matrix workspace and its sibling tearleads-hermes clone, with the reader credentials in place. */
  function clones(): void {
    root = workspace("matrix-a");
    tearleads = path.join(github, "tearleads-hermes");
    mkdirSync(tearleads);
    writeFileSync(path.join(tearleads, ".mise.toml"), `[tools]\nbun = "${BUN_VERSION}"\n`);
    writeFileSync(path.join(tearleads, ".gitignore"), ".secrets\n");
    writeExecutable(path.join(tearleads, "scripts", "deploy", "deployProductionMetrics.sh"), [
      "#!/bin/bash",
      `printf '%s|deploy %s\\n' "$(pwd -P)" "$*" >> "$STUB_LOG"`,
      `echo "Current Version ID: v1"`,
    ]);
    commit(tearleads);
    writeFileSync(path.join(tearleads, ".secrets"), "");
    const prod = path.join(github, "matrix-secrets", "tearleads", "prod");
    mkdirSync(prod, { recursive: true });
    reader = path.join(prod, "reviews-reader.env");
    writer = path.join(prod, "reviews-uploader.env");
    writeFileSync(reader, "FIXTURE=reader\n");
  }

  function failures(stdout: string): number {
    return stdout.split("\n").filter(line => line.includes("FAILED during")).length;
  }

  test(
    "stops in preflight when the sibling tearleads clone is missing",
    () => {
      root = workspace("matrix-a");
      const result = run(root, "tearleads-metrics-nightly.sh");
      expect(result.status).not.toBe(0);
      expect(failures(result.stdout)).toBe(1);
      expect(result.stdout).toContain("Tearleads nightly metrics FAILED during: preflight (exit 1)");
      expect(readFileSync(logs("tearleads-metrics-nightly")[0] ?? "", "utf8")).toContain(
        `ERROR: tearleads-hermes not found at ${path.join(github, "tearleads-hermes")}`,
      );
    },
    SPAWNS,
  );

  test(
    "soft-fails probes, deploys without them, and reports a failure inside a subshell once",
    () => {
      clones();
      const result = run(root, "tearleads-metrics-nightly.sh", { STUB_FAIL: "tearleads:probes=5;seo probe=4" });
      expect(result.status).toBe(4);
      expect(failures(result.stdout)).toBe(1);
      expect(result.stdout).toContain("Tearleads nightly metrics FAILED during: live verification (exit 4)");
      const log = readFileSync(logs("tearleads-metrics-nightly")[0] ?? "", "utf8");
      expect(log).not.toContain("FAILED during");
      expect(log).toContain("WARN: tearleads:probes failed (exit 5)");
      expect(calls()).toEqual([
        `${root}|install --frozen-lockfile`,
        `${tearleads}|install --frozen-lockfile`,
        `${root}|run --silent agent-tool reviews sync --json`,
        `${root}|run --silent reviews:report --r2-env-file ${reader}`,
        `${root}|run --silent ci:report --repo-dir ${tearleads}`,
        `${root}|run --silent delivery:report`,
        `${root}|run --silent tearleads:probes --repo-dir ${tearleads}`,
        `${tearleads}|deploy --skip-terraform --without-nightly-probes`,
        `${tearleads}|run --silent agent-tool seo probe --page metrics.tearleads.com /`,
      ]);
    },
    SPAWNS,
  );

  test.each([
    ["a dirty tearleads clone", () => writeFileSync(path.join(tearleads, "stray.txt"), "x\n"), "has local changes; refusing to touch it."],
    ["a workspace off main", () => gitIn(root, "checkout", "-q", "-b", "other"), "is on branch 'other', expected 'main'"],
    ["a missing .secrets link", () => rmSync(path.join(tearleads, ".secrets")), "tearleads-hermes/.secrets is missing"],
    ["missing reader credentials", () => rmSync(reader), "reviews-reader.env is missing or unreadable"],
  ])(
    "refuses %s before touching anything",
    (_name, breakIt, message) => {
      clones();
      breakIt();
      const result = run(root, "tearleads-metrics-nightly.sh");
      expect(result.status).toBe(1);
      expect(failures(result.stdout)).toBe(1);
      expect(result.stdout).toContain("FAILED during: preflight (exit 1)");
      expect(readFileSync(logs("tearleads-metrics-nightly")[0] ?? "", "utf8")).toContain(message);
      expect(calls().filter(call => call.includes("reviews sync") || call.includes("deploy"))).toEqual([]);
    },
    SPAWNS,
  );

  /** Report JSON for each stubbed generator, and the live site the curl stub serves. */
  function feeds(): Record<string, string> {
    const dir = path.join(temporary, "feeds");
    const site = path.join(temporary, "site");
    mkdirSync(path.join(site, "data"), { recursive: true });
    mkdirSync(path.join(site, "badges"));
    const json = {
      sync: { status: "synced", uploaded: 2, alreadyRemote: 1, alreadySynced: 3, totalLocal: 6 },
      reviews: { generatedAt: "2026-12-22T06:01:02Z", totals: { runs: 9, liveRuns: 7, backfillRuns: 2, matchedPrs: 5 }, repositories: [{}, {}] },
      ci: { workflows: [{ totalRuns: 4 }, { storedRuns: 3 }], mirroredKeys: ["a"] },
      delivery: { mergedPrs: 12, firstMergedDate: "2026-01-01", lastMergedDate: "2026-12-21", trafficDays: 14 },
      probes: { latestStatus: "passed", runCount: 3, latestDate: "2026-12-22", latestRevision: "0123456789abcdef", skipped: false, mirroredR2: true },
    };
    mkdirSync(dir);
    for (const [name, value] of Object.entries(json)) writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(value));
    const ids = ["pulse-overview", "ts-controls", "tab-epochs", "tab-core", "tab-codebase", "tab-api", "tab-formal", "tab-ci", "tab-reviews"]
      .concat(["view-lines", "view-health", "section-ci", "section-reviews", "cp-compare-controls", "nightly-probes"])
      .map(id => `<div id="${id}"></div>`)
      .join("");
    writeFileSync(path.join(site, "index.html"), `<p>Generated 2026-12-22 06:01 UTC</p>${ids}`);
    writeFileSync(path.join(site, "stale.html"), `<p>Generated 2026-12-21 06:01 UTC</p>${ids}`);
    const datasets = Array.from({ length: 8 }, (_, index) => ({ path: `/data/set${index}.json` }));
    writeFileSync(path.join(site, "data", "index.json"), JSON.stringify({ schemaVersion: 1, datasets }));
    for (const { path: dataset } of datasets) writeFileSync(path.join(site, dataset), "{}");
    for (const badge of ["endpoints", "tla-models", "lean-theorems", "engine-wasm", "ci-p50", "review-runs"]) {
      writeFileSync(path.join(site, "badges", `${badge}.svg`), "<svg></svg>");
    }
    const out = ["reviews sync=sync", "reviews:report=reviews", "ci:report=ci", "delivery:report=delivery", "tearleads:probes=probes"]
      .map(rule => rule.replace(/=(\w+)$/, (_, name) => `=${path.join(dir, `${name}.json`)}`))
      .join(";");
    return { STUB_OUT: out, STUB_SITE: site };
  }

  test(
    "publishes, retries a stale edge until the new build is live, and keeps the newest 30 logs",
    () => {
      clones();
      const reports = path.join(home, ".hermes", "logs", "tearleads-metrics-nightly");
      mkdirSync(reports, { recursive: true });
      for (let day = 1; day <= 30; day++) {
        const file = path.join(reports, `2026-01-${String(day).padStart(2, "0")}T010000.txt`);
        writeFileSync(file, "old\n");
        utimesSync(file, day * 86_400, day * 86_400);
      }
      const result = run(root, "tearleads-metrics-nightly.sh", { ...feeds(), STUB_STALE: "1" });
      expect(result.status).toBe(0);
      const report = result.stdout.split("\n");
      expect(report.slice(0, 8)).toEqual([
        "Tearleads nightly metrics",
        "Reviews sync: uploaded 2, alreadyRemote 1, alreadySynced 3, totalLocal 6",
        "Reviews report: 9 runs (7 live, 2 backfill), 5 PRs across 2 public repos",
        "CI report: 2 workflows, 7 runs, mirrored 1 R2 keys",
        "Delivery report: 12 merged PRs (2026-01-01..2026-12-21), 14 traffic days",
        "Nightly probes: passed (3 runs, latest 2026-12-22 @ 012345678, skipped=false, r2=true)",
        "Generated: 2026-12-22T06:01:02Z",
        "Deploy: https://metrics.tearleads.com/ (version v1, 15 sections, 8 datasets, 6 badges verified)",
      ]);
      const all = logs("tearleads-metrics-nightly");
      expect(all).toHaveLength(30);
      expect(all).not.toContain(path.join(reports, "2026-01-01T010000.txt"));
      const log = readFileSync(all.find(file => !file.includes("2026-01-")) ?? "", "utf8");
      expect(log).toContain("live verification attempt 1: missing expected 'Generated 2026-12-22 06:01 UTC'");
      expect(calls()).toContain("sleep|5");
      expect(calls().filter(call => call === "curl|https://metrics.tearleads.com/")).toHaveLength(2);
      expect(calls()).toContain(`${tearleads}|deploy --skip-terraform`);
    },
    SPAWNS,
  );

  test(
    "rejects a dataset path that is not site-relative",
    () => {
      clones();
      const env = feeds();
      writeFileSync(
        path.join(env.STUB_SITE ?? "", "data", "index.json"),
        JSON.stringify({ schemaVersion: 1, datasets: Array.from({ length: 8 }, () => ({ path: "@evil.example/x.json" })) }),
      );
      const result = run(root, "tearleads-metrics-nightly.sh", env);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("FAILED during: live verification (exit 1)");
      expect(calls().filter(call => call.includes("evil"))).toEqual([]);
      expect(calls().filter(call => call === "sleep|5")).toHaveLength(5);
    },
    SPAWNS,
  );

  test(
    "mirrors to R2 when the writer credentials are readable",
    () => {
      clones();
      writeFileSync(writer, "FIXTURE=writer\n");
      const result = run(root, "tearleads-metrics-nightly.sh", { STUB_FAIL: "seo probe=4" });
      expect(result.status).toBe(4);
      const mirror = `--mirror-r2 --r2-env-file ${writer}`;
      expect(calls()).toContain(`${root}|run --silent ci:report --repo-dir ${tearleads} ${mirror}`);
      expect(calls()).toContain(`${root}|run --silent tearleads:probes --repo-dir ${tearleads} ${mirror}`);
      expect(calls()).toContain(`${tearleads}|deploy --skip-terraform`);
    },
    SPAWNS,
  );

  /** Distinct bash binaries installed on this host (macOS bash 3.2 and Homebrew bash 5 when present). */
  function availableBashes(): string[] {
    const candidates = ["/bin/bash", "/opt/homebrew/bin/bash", "/usr/local/bin/bash"];
    const seen = new Set<string>();
    const found: string[] = [];
    for (const shell of candidates) {
      if (!existsSync(shell)) continue;
      const real = realpathSync(shell);
      if (seen.has(real)) continue;
      seen.add(real);
      found.push(shell);
    }
    return found;
  }

  function runWithBash(shell: string, scriptRoot: string, env: Record<string, string> = {}): Run {
    const result = spawnSync(shell, [path.join(scriptRoot, "scripts", "cron", "tearleads-metrics-nightly.sh")], {
      cwd: temporary,
      env: { HOME: home, PATH: `${tools}:/usr/bin:/bin`, TMPDIR: path.join(temporary, "tmp"), STUB_LOG: stubLog, GIT_CONFIG_NOSYSTEM: "1", ...env },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 25_000,
    });
    return { status: result.status, stdout: result.stdout };
  }

  test(
    "writes UTC timestamps and elapsed seconds on every step header and failure summary under bash 3.2 and bash 5",
    () => {
      const shells = availableBashes();
      expect(shells.length).toBeGreaterThan(0);
      clones();
      const feedEnv = feeds();
      for (const shell of shells) {
        const logDir = path.join(home, ".hermes", "logs", "tearleads-metrics-nightly");
        rmSync(logDir, { recursive: true, force: true });

        const ok = runWithBash(shell, root, feedEnv);
        expect(ok.status, `${shell} ok`).toBe(0);
        const okLog = readFileSync(logs("tearleads-metrics-nightly")[0] ?? "", "utf8");
        for (const step of [
          "preflight",
          "reviews sync",
          "reviews report",
          "ci report",
          "delivery report",
          "nightly hardware probes",
          "deploy production metrics",
          "live verification",
        ]) {
          expect(okLog, `${shell} start header for ${step}`).toMatch(
            new RegExp(`^=== ${step} \\(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z, \\+\\d+s\\) ===$`, "m"),
          );
          expect(okLog, `${shell} finish marker for ${step}`).toMatch(
            new RegExp(`^--- ${step} finished \\(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z, \\+\\d+s, step \\d+s\\) ---$`, "m"),
          );
        }

        // Failure writes the active step's start header before failing and includes UTC + elapsed + step seconds in stdout.
        rmSync(logDir, { recursive: true, force: true });
        const failed = runWithBash(shell, root, { ...feedEnv, STUB_FAIL: "ci:report=7" });
        expect(failed.status, `${shell} failed`).toBe(7);
        expect(failed.stdout, `${shell} failure summary`).toMatch(
          /Tearleads nightly metrics FAILED during: ci report \(exit 7\) at \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z \(elapsed \d+s, step \d+s\)/,
        );
        const failLog = readFileSync(logs("tearleads-metrics-nightly")[0] ?? "", "utf8");
        expect(failLog, `${shell} active step header recorded before failure`).toMatch(/^=== ci report \(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z, \+\d+s\) ===$/m);
        expect(failLog).not.toContain("--- ci report finished");
        expect(failLog).not.toContain("FAILED during");
      }
    },
    SPAWNS,
  );
});
