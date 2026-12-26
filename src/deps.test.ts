import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { inspectDeps, markdownDeps } from "./deps";
import { gitIn, gitInit, SPAWNS, tempDir } from "./testFixtures";

function commitFile(dir: string, rel: string, content: string): string {
  const full = path.join(dir, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
  gitIn(dir, "add", rel);
  gitIn(dir, "commit", "-q", "-m", `update ${rel}`);
  return gitIn(dir, "rev-parse", "HEAD");
}

function repoDir(root: string, name: string): string {
  const dir = path.join(root, "checkouts", name);
  mkdirSync(dir, { recursive: true });
  gitInit(dir);
  return dir;
}

describe("inspectDeps", () => {
  test(
    "builds topological waves and flags stale npm and git-SHA internal pins across workspaces and catalogs",
    () => {
      const root = tempDir("matrix-deps");
      writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "matrix", private: true, devDependencies: { "@a2f0/agent-tool": "0.1.109" } }));

      const agentTool = repoDir(root, "agent-tool");
      commitFile(agentTool, "package.json", JSON.stringify({ name: "@a2f0/agent-tool", version: "0.1.111" }));

      const ct = repoDir(root, "ct");
      commitFile(
        ct,
        "package.json",
        JSON.stringify({ name: "ct", private: true, workspaces: ["packages/*"], devDependencies: { "@a2f0/agent-tool": "0.1.111" } }),
      );
      commitFile(ct, "packages/client/package.json", JSON.stringify({ name: "@a2f0/ct-client", version: "0.1.8" }));

      const continuity = repoDir(root, "continuity");
      const oldSha = commitFile(
        continuity,
        "package.json",
        JSON.stringify({
          name: "@a2f0/continuity",
          version: "0.1.48",
          dependencies: { "@a2f0/ct-client": "0.1.8" },
          devDependencies: { "@a2f0/agent-tool": "0.1.111" },
        }),
      );
      commitFile(continuity, "README.md", "v2\n");
      const newSha = commitFile(continuity, "README.md", "v3\n");

      const tearleads = repoDir(root, "tearleads");
      commitFile(
        tearleads,
        "package.json",
        JSON.stringify({
          name: "tearleads",
          private: true,
          workspaces: ["packages/*"],
          catalog: { "@a2f0/continuity": `github:a2f0/continuity#${oldSha}` },
          devDependencies: { "@a2f0/agent-tool": "0.1.109" },
        }),
      );
      commitFile(
        tearleads,
        "packages/web/package.json",
        JSON.stringify({
          name: "@tearleads/web",
          dependencies: { "@a2f0/continuity": "catalog:", "@a2f0/ct-client": "0.1.8", "@tearleads/local": "workspace:*" },
        }),
      );

      const all = ["a2f0/agent-tool", "a2f0/continuity", "a2f0/ct", "a2f0/tearleads"];
      const report = inspectDeps(root, all);

      expect(report.cycles).toEqual([]);
      expect(report.waves).toEqual([["a2f0/agent-tool"], ["a2f0/ct"], ["a2f0/continuity"], ["a2f0/tearleads"]]);
      expect(report.producers.map(producer => `${producer.repo}:${producer.package}@${producer.version}`)).toEqual([
        "a2f0/agent-tool:@a2f0/agent-tool@0.1.111",
        "a2f0/continuity:@a2f0/continuity@0.1.48",
        "a2f0/ct:@a2f0/ct-client@0.1.8",
      ]);

      expect(report.staleEdges).toEqual([
        {
          producer: "a2f0/agent-tool",
          consumer: "a2f0/tearleads",
          package: "@a2f0/agent-tool",
          manifest: "package.json",
          spec: "0.1.109",
          kind: "npm",
          current: "0.1.111",
          pinned: "0.1.109",
          stale: true,
        },
        {
          producer: "a2f0/agent-tool",
          consumer: "workspace",
          package: "@a2f0/agent-tool",
          manifest: "package.json",
          spec: "0.1.109",
          kind: "npm",
          current: "0.1.111",
          pinned: "0.1.109",
          stale: true,
        },
        {
          producer: "a2f0/continuity",
          consumer: "a2f0/tearleads",
          package: "@a2f0/continuity",
          manifest: "packages/web/package.json",
          spec: `github:a2f0/continuity#${oldSha}`,
          kind: "git",
          current: newSha,
          pinned: oldSha,
          stale: true,
          commitsBehind: 2,
        },
      ]);

      const md = markdownDeps(report);
      expect(md).toContain("1. a2f0/agent-tool");
      expect(md).toContain("4. a2f0/tearleads");
      expect(md).toContain("(2 commits behind)");
    },
    SPAWNS,
  );

  test(
    "handles checkouts without package.json, satisfied ranges, newer git pins, selection, and cycles",
    () => {
      const root = tempDir("matrix-deps-edges");
      const noPkg = repoDir(root, "plain");
      commitFile(noPkg, "README.md", "no package.json\n");

      const libA = repoDir(root, "lib-a");
      const shaA = commitFile(libA, "package.json", JSON.stringify({ name: "@a2f0/lib-a", version: "1.2.3", dependencies: { "@a2f0/lib-b": "^1.0.0" } }));

      const libB = repoDir(root, "lib-b");
      commitFile(
        libB,
        "package.json",
        JSON.stringify({
          name: "@a2f0/lib-b",
          version: "1.0.5",
          peerDependencies: { "@a2f0/lib-a": ">=1.0.0" },
          devDependencies: {
            "@a2f0/lib-a-git": `git+https://github.com/a2f0/lib-a.git#${shaA}`,
            "@a2f0/lib-a-tag": "github:a2f0/lib-a#main",
            "@a2f0/lib-a-ahead": "npm:@a2f0/lib-a@2.0.0",
            "@a2f0/lib-a-unresolved": "catalog:missing",
          },
        }),
      );

      const downstream = repoDir(root, "downstream");
      commitFile(
        downstream,
        "package.json",
        JSON.stringify({
          name: "downstream",
          private: true,
          dependencies: { "@a2f0/lib-a": "1.2.3", "@a2f0/lib-a-unfetched": `github:a2f0/lib-a#${"f".repeat(40)}` },
        }),
      );

      const all = ["a2f0/plain", "a2f0/lib-a", "a2f0/lib-b", "a2f0/downstream", "a2f0/absent"];
      const full = inspectDeps(root, all);
      expect(full.waves).toEqual([["a2f0/plain"]]);
      expect(full.cycles).toEqual(["a2f0/lib-a", "a2f0/lib-b"]);
      expect(full.blockedByCycles).toEqual(["a2f0/downstream"]);
      expect(full.missing).toEqual(["a2f0/absent"]);
      // Satisfied semver ranges (>=1.0.0, ^1.0.0), ahead exact pin (2.0.0 > 1.2.3), unfetched git SHA, and up-to-date git+https SHA are NOT stale.
      expect(full.staleEdges).toEqual([]);
      expect(full.edges.find(edge => edge.package === "@a2f0/lib-a-tag")).toBeUndefined();
      expect(full.edges.find(edge => edge.package === "@a2f0/lib-a-unresolved")).toBeUndefined();
      expect(markdownDeps(full)).toContain("Blocked downstream of cycles: a2f0/downstream");
      expect(markdownDeps(full)).toContain("Missing checkouts (not inspected): a2f0/absent");

      const scoped = inspectDeps(root, all, ["a2f0/plain"]);
      expect(scoped.waves).toEqual([["a2f0/plain"]]);
      expect(scoped.edges).toEqual([]);
      expect(scoped.missing).toEqual([]);
    },
    SPAWNS,
  );

  test(
    "compares git-SHA pins against origin/HEAD when a producer checkout is on a feature branch",
    () => {
      const root = tempDir("matrix-deps-branch");
      const prod = repoDir(root, "prod");
      const mainSha = commitFile(prod, "package.json", JSON.stringify({ name: "@a2f0/prod", version: "0.1.0" }));
      gitIn(prod, "update-ref", "refs/remotes/origin/main", mainSha);
      gitIn(prod, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      gitIn(prod, "checkout", "-q", "-b", "feat/wip");
      commitFile(prod, "wip.txt", "unmerged\n");

      const app = repoDir(root, "app");
      commitFile(app, "package.json", JSON.stringify({ name: "app", private: true, dependencies: { "@a2f0/prod": `github:a2f0/prod#${mainSha}` } }));

      const report = inspectDeps(root, ["a2f0/prod", "a2f0/app"]);
      expect(report.staleEdges).toEqual([]);
      expect(report.edges[0]).toMatchObject({ producer: "a2f0/prod", consumer: "a2f0/app", current: mainSha, pinned: mainSha, stale: false, commitsBehind: 0 });
    },
    SPAWNS,
  );
});
