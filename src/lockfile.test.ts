import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { lockfileInstall } from "./lockfile";
import { tempDir } from "./testFixtures";

function installPackage(root: string, rel: string, name: string, version: string): void {
  const dir = path.join(root, rel, "node_modules", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "package.json"), `${JSON.stringify({ name, version })}\n`);
}

describe("lockfileInstall", () => {
  test("returns undefined without bun.lock", () => {
    expect(lockfileInstall(tempDir("matrix-nolock"))).toBeUndefined();
  });

  test("detects missing, mismatched, aliased, workspace-scoped, and v-prefixed packages", () => {
    const root = tempDir("matrix-lock");
    writeFileSync(
      path.join(root, "bun.lock"),
      `{
  "lockfileVersion": 3,
  "workspaces": {
    "": {
      "name": "root",
      "devDependencies": {
        "typescript": "7.1.2",
        "@ls-lint/ls-lint": "2.3.2",
        "playwright": "1.66.1",
        "local-pkg": "workspace:*",
        "git-dep": "github:a2f0/continuity#abcdef",
      },
    },
    "packages/legacy": {
      "name": "@demo/legacy",
      "dependencies": {
        "typescript": "npm:@typescript/typescript6@6.0.2",
        "zod": "catalog:",
      },
    },
  },
  "packages": {
    "typescript": ["typescript@7.1.2", "", {}, "sha512-x"],
    "@ls-lint/ls-lint": ["@ls-lint/ls-lint@2.3.2", "", {}, "sha512-x"],
    "playwright": ["playwright@1.66.1", "", {}, "sha512-x"],
    "git-dep": ["git-dep@github:a2f0/continuity#abcdef", {}],
    "zod": ["zod@4.3.6", "", {}, "sha512-x"],
    "@demo/legacy/typescript": ["@typescript/typescript6@6.0.2", "", {}, "sha512-x"],
  },
}\n`,
    );

    // Nothing installed yet -> reports missing direct/workspace registry deps, skips workspace: and github: specs.
    expect(lockfileInstall(root)).toEqual({
      lockfile: "bun.lock",
      current: false,
      staleCount: 5,
      stale: [
        { package: "@ls-lint/ls-lint", locked: "2.3.2", installed: null },
        { package: "playwright", locked: "1.66.1", installed: null },
        { package: "typescript", locked: "7.1.2", installed: null },
        { package: "typescript", workspace: "packages/legacy", locked: "6.0.2", installed: null },
        { package: "zod", workspace: "packages/legacy", locked: "4.3.6", installed: null },
      ],
    });

    // Install matching versions: v-prefixed @ls-lint/ls-lint, hoisted zod for catalog:, nested aliased typescript6.
    installPackage(root, "", "typescript", "7.1.2");
    installPackage(root, "", "@ls-lint/ls-lint", "v2.3.2");
    installPackage(root, "", "playwright", "1.65.0");
    installPackage(root, "", "zod", "4.3.6");
    installPackage(root, "packages/legacy", "typescript", "6.0.2");
    // Wrong package name under the alias (installed "typescript@6.0.2" instead of "@typescript/typescript6@6.0.2").
    expect(lockfileInstall(root)).toEqual({
      lockfile: "bun.lock",
      current: false,
      staleCount: 2,
      stale: [
        { package: "playwright", locked: "1.66.1", installed: "1.65.0" },
        { package: "typescript", workspace: "packages/legacy", locked: "@typescript/typescript6@6.0.2", installed: "typescript@6.0.2" },
      ],
    });

    installPackage(root, "", "playwright", "1.66.1");
    writeFileSync(
      path.join(root, "packages/legacy/node_modules/typescript/package.json"),
      `${JSON.stringify({ name: "@typescript/typescript6", version: "6.0.2" })}\n`,
    );
    expect(lockfileInstall(root)).toEqual({ lockfile: "bun.lock", current: true, staleCount: 0, stale: [] });
  });

  test("skips packages whose os or cpu metadata excludes the current platform", () => {
    const root = tempDir("matrix-platform");
    writeFileSync(
      path.join(root, "bun.lock"),
      JSON.stringify({
        lockfileVersion: 3,
        workspaces: {
          "": {
            name: "root",
            dependencies: {
              "linux-only": "1.0.0",
              "not-darwin": "1.0.0",
              "x64-only": "1.0.0",
              "darwin-arm64": "1.0.0",
            },
          },
        },
        packages: {
          "linux-only": ["linux-only@1.0.0", "", { os: "linux" }, "sha512-x"],
          "not-darwin": ["not-darwin@1.0.0", "", { os: ["!darwin"] }, "sha512-x"],
          "x64-only": ["x64-only@1.0.0", "", { cpu: "x64" }, "sha512-x"],
          "darwin-arm64": ["darwin-arm64@1.0.0", "", { os: ["darwin"], cpu: ["arm64"] }, "sha512-x"],
        },
      }),
    );

    expect(lockfileInstall(root, "darwin", "arm64")).toEqual({
      lockfile: "bun.lock",
      current: false,
      staleCount: 1,
      stale: [{ package: "darwin-arm64", locked: "1.0.0", installed: null }],
    });
    installPackage(root, "", "darwin-arm64", "1.0.0");
    expect(lockfileInstall(root, "darwin", "arm64")).toEqual({ lockfile: "bun.lock", current: true, staleCount: 0, stale: [] });
  });

  test("caps reported stale entries at 20 while preserving total staleCount", () => {
    const root = tempDir("matrix-cap");
    const dependencies: Record<string, string> = {};
    const packages: Record<string, unknown> = {};
    for (let index = 1; index <= 25; index++) {
      const name = `pkg-${String(index).padStart(2, "0")}`;
      dependencies[name] = "1.0.0";
      packages[name] = [`${name}@1.0.0`, "", {}, "sha512-x"];
    }
    writeFileSync(path.join(root, "bun.lock"), JSON.stringify({ lockfileVersion: 3, workspaces: { "": { name: "root", dependencies } }, packages }));
    const result = lockfileInstall(root);
    expect(result?.current).toBe(false);
    expect(result?.staleCount).toBe(25);
    expect(result?.stale).toHaveLength(20);
    expect(result?.stale[0]?.package).toBe("pkg-01");
    expect(result?.stale.at(-1)?.package).toBe("pkg-20");
  });

  test("reports malformed or incomplete bun.lock without throwing", () => {
    const bad = tempDir("matrix-badlock");
    writeFileSync(path.join(bad, "bun.lock"), "{ not valid");
    expect(lockfileInstall(bad)).toMatchObject({ lockfile: "bun.lock", current: false, staleCount: 0 });
    expect(lockfileInstall(bad)?.error).toContain("could not parse bun.lock");

    const missing = tempDir("matrix-incomplete");
    writeFileSync(path.join(missing, "bun.lock"), JSON.stringify({ lockfileVersion: 3, workspaces: {} }));
    expect(lockfileInstall(missing)).toEqual({
      lockfile: "bun.lock",
      current: false,
      stale: [],
      staleCount: 0,
      error: "bun.lock is missing workspaces or packages",
    });
  });
});
