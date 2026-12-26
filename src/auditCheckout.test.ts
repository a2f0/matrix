import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { openCheckout, TEST_FILE } from "./auditCheckout";
import { git } from "./git";
import { gitIn, gitInit, tempDir } from "./testFixtures";

describe("openCheckout tracked cache parity with git ls-files", () => {
  test("matches git ls-files for every pathspec style used by audit", () => {
    const dir = tempDir("matrix-checkout-cache");
    gitInit(dir);
    const files = [
      "AGENTS.md",
      "README.md",
      "package.json",
      ".gitignore",
      ".mise.toml",
      "mise.lock",
      "assets/brand/logo.svg",
      "assets/brand/icon.png",
      ".github/workflows/ci.yml",
      ".github/workflows/deploy.yaml",
      ".github/workflows/x.yml/nested.txt",
      ".github/actions/setup/action.yml",
      ".gemini/config.yaml",
      ".gemini/settings.json",
      "packages/web/.GEMINI/extra.txt",
      "packages/web/GEMINI.md",
      "packages/web/AGENTS.md",
      "packages/web/CLAUDE.md",
      "packages/web/package.json",
      "packages/web/scripts/deploy/prod.sh",
      "scripts/local.sh",
      "scripts/testing/verify.json",
      ".agents/skills/ship-pr/SKILL.md",
      ".claude/skills/ship-pr/SKILL.md",
    ];
    for (const file of files) {
      const full = path.join(dir, file);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, `content of ${file}\n`);
    }
    gitIn(dir, "add", ".");

    const checkout = openCheckout("a2f0/demo", dir);
    const gitLs = (...specs: string[]) =>
      git(dir, ["ls-files", "-z", "--", ...specs])
        .stdout.split("\0")
        .filter(Boolean);

    const cases: string[][] = [
      [],
      ["AGENTS.md"],
      ["mise.toml", ".mise.toml"],
      ["assets/brand"],
      [".github/workflows/*.yml", ".github/workflows/*.yaml"],
      [":(glob)**/AGENTS.md"],
      [":(glob)**/CLAUDE.md"],
      [":(glob,icase)**/GEMINI.md", ":(glob,icase)**/.gemini/**"],
      [":(glob)**/scripts/**/*.sh"],
      [":(glob)**/scripts/**/*.sh", ":(exclude,literal)scripts/local.sh"],
      [":(glob)**/*.md", ":(exclude,literal).agents/skills/ship-pr/SKILL.md", ":(exclude,glob).claude/**"],
      [":(literal)scripts/local.sh"],
      [":(literal)assets/brand"],
      [":(glob)assets/brand"],
      [":(glob)scripts**/local.sh"],
      ["."],
      ["./scripts/local.sh"],
      [":(glob).github/actions/**/action.yml", ":(glob).github/actions/**/action.yaml"],
      [":(glob)scripts/**/*.json"],
    ];

    for (const specs of cases) {
      expect(checkout.tracked(...specs)).toEqual(gitLs(...specs));
    }
  });

  test("TEST_FILE matches only dotted .test/.spec extensions", () => {
    for (const match of ["a.test.ts", "src/foo.spec.mjs", "x.test.cjs", "y.spec.js"]) expect(TEST_FILE.test(match)).toBe(true);
    for (const nonMatch of ["scripts/test.ts", "src/latest.ts", "contest.mjs", "inspect.js"]) expect(TEST_FILE.test(nonMatch)).toBe(false);
  });
});
