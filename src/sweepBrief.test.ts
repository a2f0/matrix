import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CheckoutStatus } from "./checkouts";
import { inspectDeps } from "./deps";
import { buildSweepBriefs, markdownBriefs } from "./sweepBrief";
import { startSweep } from "./sweeps";
import { gitInit, tempDir } from "./testFixtures";

const HEAD = "a".repeat(40);

function executable(file: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "#!/bin/sh\nexit 0\n");
  chmodSync(file, 0o755);
}

describe("buildSweepBriefs", () => {
  test("extracts pinned mise tools, rust toolchain, policy, commitlint limits, ledger notes, deps, and base-health", () => {
    const root = tempDir("matrix-brief");
    gitInit(root);
    const home = tempDir("matrix-home");

    // Simulate real mise install layouts: bin/ (bun), nested subdir (shellcheck), kebab aqua slug (binaryen).
    executable(path.join(home, ".local/share/mise/installs/bun/1.5.0/bin/bun"));
    executable(path.join(home, ".local/share/mise/installs/shellcheck/0.12.0/shellcheck-v0.12.0/shellcheck"));
    executable(path.join(home, ".local/share/mise/installs/aqua-web-assembly-binaryen/134.a/bin/wasm-opt"));

    const checkoutDir = path.join(root, "checkouts", "dnbm");
    mkdirSync(checkoutDir, { recursive: true });
    writeFileSync(
      path.join(checkoutDir, ".mise.toml"),
      `[tools]\nbun = "1.5.0"\nshellcheck = "0.12.0"\n"aqua:WebAssembly/binaryen" = "134.a"\nmissingtool = "1.0.0"\n`,
    );
    writeFileSync(path.join(checkoutDir, "rust-toolchain.toml"), `[toolchain]\nchannel = "1.101.0"\n`);
    writeFileSync(
      path.join(checkoutDir, "agent-tool.json"),
      JSON.stringify({
        branch: { maxLength: 50, types: ["feat", "fix", "chore"] },
        commits: { signatures: "present", subjects: true, rejectCoauthors: true },
        merge: { checksTimeoutSeconds: 1800, requireStrictBaseFreshness: false, requiredChecks: [{ workflow: "CI", name: "verify" }] },
      }),
    );
    writeFileSync(
      path.join(checkoutDir, "commitlint.config.js"),
      `export default { rules: { "header-max-length": [2, "always", 72], "body-max-line-length": [2, "always", 100] } };\n`,
    );
    writeFileSync(path.join(checkoutDir, "package.json"), JSON.stringify({ name: "@a2f0/dnbm", version: "0.4.49" }));

    const statusOf = (): CheckoutStatus => ({
      repo: "a2f0/dnbm",
      path: "checkouts/dnbm",
      present: true,
      ready: true,
      branch: "main",
      defaultBranch: "main",
      head: HEAD,
      changes: 0,
      ahead: 0,
      behind: 0,
      agentTool: { pinned: "0.1.109", installed: "0.1.107", current: false },
    });

    startSweep(root, "chore/brief-demo", ["a2f0/dnbm"], statusOf, { topic: "Upgrade deps", issue: "a2f0/matrix#99" });
    const deps = inspectDeps(root, ["a2f0/dnbm"]);
    const report = buildSweepBriefs(root, "chore/brief-demo", ["a2f0/dnbm"], statusOf, {
      deps,
      baseHealth: new Map([["a2f0/dnbm", { status: "red", detail: "CI / verify failing" }]]),
      home,
    });

    expect(report.topic).toBe("Upgrade deps");
    expect(report.issue).toBe("a2f0/matrix#99");
    expect(report.checkouts).toHaveLength(1);
    const brief = report.checkouts[0]!;
    expect(brief.reinstallRequired).toBe(true);
    expect(brief.rustToolchain).toBe("1.101.0");
    expect(brief.missingTools).toEqual(["missingtool@1.0.0"]);
    expect(brief.pathPrefix).toBe(
      'PATH="$HOME/.local/share/mise/installs/bun/1.5.0/bin:$HOME/.local/share/mise/installs/shellcheck/0.12.0/shellcheck-v0.12.0:$HOME/.local/share/mise/installs/aqua-web-assembly-binaryen/134.a/bin:$PATH"',
    );
    expect(brief.policy).toMatchObject({
      branchMaxLength: 50,
      checksTimeoutSeconds: 1800,
      requiredChecks: ["CI / verify"],
      commitlintSubjectMaxLength: 72,
      commitlintBodyMaxLineLength: 100,
    });
    expect(brief.ledgerStatus).toBe("pending");
    expect(brief.ledgerNotes).toEqual(["node_modules holds agent-tool 0.1.107, pinned 0.1.109; run the checkout's install before its scripts"]);
    expect(brief.baseHealth).toEqual({ status: "red", detail: "CI / verify failing" });

    const md = markdownBriefs(report);
    expect(md).toContain("# Sweep briefs: `chore/brief-demo`");
    expect(md).toContain("RUSTUP_TOOLCHAIN=1.101.0");
    expect(md).toContain("CI / verify failing");
    expect(md).toContain("missingtool@1.0.0");
    expect(md).toContain("branch max length 50; commit subject max length 72");
    expect(md).toContain("Ledger notes");
  });

  test("reads mise.toml fallback, distinguishes broken bun.lock notices, and surfaces corrupt ledgers", () => {
    const root = tempDir("matrix-brief-mise");
    gitInit(root);
    const home = tempDir("matrix-home-mise");
    executable(path.join(home, ".local/share/mise/installs/bun/1.5.0/bin/bun"));

    const checkoutDir = path.join(root, "checkouts", "plain");
    mkdirSync(checkoutDir, { recursive: true });
    writeFileSync(path.join(checkoutDir, "mise.toml"), `[tools]\nbun = "1.5.0"\n`);

    const statusOf = (): CheckoutStatus => ({
      repo: "a2f0/plain",
      path: "checkouts/plain",
      present: true,
      ready: true,
      branch: "main",
      defaultBranch: "main",
      head: HEAD,
      changes: 0,
      ahead: 0,
      behind: 0,
      install: { lockfile: "bun.lock", current: false, stale: [], staleCount: 0, error: "could not parse bun.lock: bad" },
    });

    const report = buildSweepBriefs(root, "chore/no-ledger", ["a2f0/plain"], statusOf, { home });
    expect(report.checkouts[0]?.pathPrefix).toBe('PATH="$HOME/.local/share/mise/installs/bun/1.5.0/bin:$PATH"');
    expect(report.checkouts[0]?.reinstallRequired).toBe(false);
    expect(markdownBriefs(report)).toContain("Install notice**: could not parse bun.lock: bad; repair bun.lock");

    // Invalid branch name throws instead of silently returning an empty ledger.
    expect(() => buildSweepBriefs(root, "bad..branch", ["a2f0/plain"], statusOf, { home })).toThrow("not a valid branch name");
  });
});
