import { expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { claudeConfigDirs, managedSkillNames, shadowingSkills } from "./personalSkills";
import { tempDir } from "./testFixtures";

function home(): string {
  const directory = tempDir("matrix-home");
  mkdirSync(path.join(directory, ".claude", "skills", "synced"), { recursive: true });
  mkdirSync(path.join(directory, ".claude2", "skills"), { recursive: true });
  writeFileSync(path.join(directory, ".claude2", "settings.json"), "{}\n");
  // A backup without either marker is not a configuration directory.
  mkdirSync(path.join(directory, ".claude-backup", "skills", "space-cleanup"), { recursive: true });
  writeFileSync(path.join(directory, ".claude.json"), "{}\n");
  return directory;
}

test("finds Claude Code configuration directories as Claude Code and agent-tool do", () => {
  const dir = home();
  expect(claudeConfigDirs(dir, {})).toEqual([path.join(dir, ".claude"), path.join(dir, ".claude2")]);
  const named = tempDir("matrix-config");
  expect(claudeConfigDirs(dir, { CLAUDE_CONFIG_DIR: named })).toEqual([named, path.join(dir, ".claude"), path.join(dir, ".claude2")]);
  // Claude Code does not expand `~`, and the same directory twice is read once.
  expect(claudeConfigDirs(dir, { CLAUDE_CONFIG_DIR: "~/.claude2" })).toEqual([path.join(dir, ".claude"), path.join(dir, ".claude2")]);
  expect(claudeConfigDirs(dir, { CLAUDE_CONFIG_DIR: path.join(dir, ".claude2") })).toEqual([path.join(dir, ".claude2"), path.join(dir, ".claude")]);
  expect(claudeConfigDirs(path.join(dir, "missing-home"), { CLAUDE_CONFIG_DIR: named })).toEqual([named]);
});

test("reads the managed skill names from the workspace's skills manifest", () => {
  const root = tempDir("matrix-root");
  expect(managedSkillNames(root)).toBeUndefined();
  writeFileSync(path.join(root, ".agent-tool-skills.json"), "{ not json");
  expect(managedSkillNames(root)).toBeUndefined();
  writeFileSync(path.join(root, ".agent-tool-skills.json"), JSON.stringify({ schemaVersion: 1 }));
  expect(managedSkillNames(root)).toBeUndefined();
  const files = {
    ".claude/skills/ship-pr/SKILL.md": "x",
    ".agents/skills/ship-pr/SKILL.md": "x",
    ".agents/skills/space-cleanup/agents/openai.yaml": "x",
  };
  writeFileSync(path.join(root, ".agent-tool-skills.json"), JSON.stringify({ schemaVersion: 1, files }));
  expect(managedSkillNames(root)).toEqual(["open-issue", "open-pr", "ship-pr", "space-cleanup", "squash-merge", "take-screenshots", "take-videos"]);
});

test("reports personal skills named like a managed skill, whatever holds the name", () => {
  const dir = home();
  mkdirSync(path.join(dir, ".agents", "skills"), { recursive: true });
  // A link into a clone whose copy was deleted still overrides the managed skill's name.
  symlinkSync(path.join(dir, "gone", "space-cleanup"), path.join(dir, ".agents", "skills", "space-cleanup"));
  mkdirSync(path.join(dir, ".gemini", "antigravity-cli", "skills", "ship-pr"), { recursive: true });
  mkdirSync(path.join(dir, ".gemini", "skills", "reset"), { recursive: true });
  mkdirSync(path.join(dir, ".codex", "skills"), { recursive: true });
  symlinkSync(path.join(dir, "gone", "app-store-readiness"), path.join(dir, ".codex", "skills", "app-store-readiness"));
  mkdirSync(path.join(dir, ".omp", "agent", "skills", "optimize-ci"), { recursive: true });
  mkdirSync(path.join(dir, ".claude", "skills", "seo-optimization"));
  symlinkSync(path.join(dir, "elsewhere"), path.join(dir, ".claude2", "skills", "capture-artifacts"));
  mkdirSync(path.join(dir, ".claude2", "skills", "my-own"));
  expect(
    shadowingSkills(["app-store-readiness", "capture-artifacts", "optimize-ci", "reset", "seo-optimization", "ship-pr", "space-cleanup"], dir, {}),
  ).toEqual([
    "~/.agents/skills/space-cleanup",
    "~/.gemini/antigravity-cli/skills/ship-pr",
    "~/.gemini/skills/reset",
    "~/.codex/skills/app-store-readiness",
    "~/.omp/agent/skills/optimize-ci",
    "~/.claude/skills/seo-optimization",
    "~/.claude2/skills/capture-artifacts",
  ]);
  expect(shadowingSkills([], dir, {})).toEqual([]);
  // A configuration directory outside the home directory keeps its absolute path.
  const outside = tempDir("matrix-outside");
  mkdirSync(path.join(outside, "skills", "space-cleanup"), { recursive: true });
  expect(shadowingSkills(["space-cleanup"], dir, { CLAUDE_CONFIG_DIR: outside })).toEqual([
    "~/.agents/skills/space-cleanup",
    path.join(outside, "skills", "space-cleanup"),
  ]);
});
