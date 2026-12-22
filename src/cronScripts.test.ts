import { beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ROOT } from "./cli";
import { gitIn, gitInit, SPAWNS, tempDir } from "./testFixtures";

const SOURCE = path.join(ROOT, "scripts", "cron");
const BUN_VERSION = "9.9.9";
let temporary: string, github: string, home: string, stubLog: string;

interface Run {
  status: number | null;
  stdout: string;
}

function writeExecutable(file: string, lines: string[]): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o755 });
}

/** A `bun` stub that records its cwd and arguments, and fails for each `pattern=code` rule in STUB_FAIL. */
const BUN_STUB = [
  "#!/bin/bash",
  `printf '%s|%s\\n' "$(pwd -P)" "$*" >> "$STUB_LOG"`,
  `case " $* " in`,
  `  *" space --help "*) printf '%s\\n' "\${STUB_SPACE_HELP:---min-age}" ;;`,
  `  *" health "*) echo "HEALTH REPORT" ;;`,
  `  *" space "*) echo "Totals: 1 GB" ;;`,
  "esac",
  `IFS=';' read -r -a rules <<< "\${STUB_FAIL:-}"`,
  `for rule in \${rules[@]+"\${rules[@]}"}; do`,
  `  case "$*" in *"\${rule%=*}"*) exit "\${rule##*=}" ;; esac`,
  "done",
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
    env: { HOME: home, PATH: "/usr/bin:/bin", TMPDIR: path.join(temporary, "tmp"), STUB_LOG: stubLog, GIT_CONFIG_NOSYSTEM: "1", ...env },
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
      expect(weekday.stdout).toStartWith("Matrix nightly space cleanup\n");
      expect(weekday.stdout).toContain("Totals: 1 GB\n");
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
});
