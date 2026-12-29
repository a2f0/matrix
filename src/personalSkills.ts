// Personal skills that override or shadow managed ones. agent-tool installs the shared skills into
// each repository, and Claude Code (~/.claude/skills, or the skills/ of its config directory),
// Antigravity CLI (~/.gemini/antigravity-cli/skills and ~/.gemini/skills), Codex (~/.codex/skills),
// and omp (~/.omp/agent/skills) load personal copies or links alongside/ahead of project copies.
// Health reports any matching current or retired managed skill names; removing one stays a person's decision.

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { object } from "./packageJson";

function homeEntries(home: string): string[] {
  try {
    return readdirSync(home);
  } catch {
    return [];
  }
}

/**
 * Claude Code configuration directories: the one `CLAUDE_CONFIG_DIR` names (Claude Code does not
 * expand `~`, so only an absolute path counts), `~/.claude`, then any other `~/.claude*`
 * directory holding `settings.json` or `.claude.json`, each once by real path, in that order.
 */
export function claudeConfigDirs(home = homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
  const named = env.CLAUDE_CONFIG_DIR;
  const others = homeEntries(home)
    .filter(name => name.startsWith(".claude") && name !== ".claude")
    .sort()
    .map(name => path.join(home, name))
    .filter(directory => isDirectory(directory) && ["settings.json", ".claude.json"].some(marker => existsSync(path.join(directory, marker))));
  const candidates = [...(named && path.isAbsolute(named) ? [named] : []), path.join(home, ".claude"), ...others];
  const seen = new Set<string>();
  return candidates.filter(directory => {
    if (!isDirectory(directory)) return false;
    const real = realpathSync(directory);
    if (seen.has(real)) return false;
    seen.add(real);
    return true;
  });
}

function isDirectory(file: string): boolean {
  try {
    return statSync(file).isDirectory();
  } catch {
    return false;
  }
}

/** Managed skills retired in agent-tool 0.1.121; leftover personal copies would still load old procedures. */
const RETIRED_MANAGED_SKILLS = ["open-issue", "open-pr", "squash-merge", "take-screenshots", "take-videos"] as const;

/** The skill names the workspace's `.agent-tool-skills.json` installs (plus retired managed names); undefined when it is missing or unreadable. */
export function managedSkillNames(root: string): string[] | undefined {
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(path.join(root, ".agent-tool-skills.json"), "utf8"));
  } catch {
    return undefined;
  }
  const files = object(object(manifest)?.files);
  if (!files) return undefined;
  const names = Object.keys(files).flatMap(file => /^\.(?:claude|agents)\/skills\/([^/]+)\//.exec(file)?.[1] ?? []);
  return [...new Set([...names, ...RETIRED_MANAGED_SKILLS])].sort();
}

/**
 * Entries in `~/.agents/skills`, Antigravity CLI's `~/.gemini/antigravity-cli/skills` and
 * `~/.gemini/skills`, Codex's `~/.codex/skills`, omp's `~/.omp/agent/skills`, and each Claude
 * Code configuration directory's `skills/` named like a managed skill: links (dangling or not),
 * directories, or files, as `~/...` paths.
 */
export function shadowingSkills(managed: string[], home = homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
  const directories = [
    path.join(home, ".agents", "skills"),
    path.join(home, ".gemini", "antigravity-cli", "skills"),
    path.join(home, ".gemini", "skills"),
    path.join(home, ".codex", "skills"),
    path.join(home, ".omp", "agent", "skills"),
    ...claudeConfigDirs(home, env).map(directory => path.join(directory, "skills")),
  ];
  return directories.flatMap(directory =>
    managed
      .map(name => path.join(directory, name))
      .filter(entry => {
        try {
          lstatSync(entry);
          return true;
        } catch {
          return false;
        }
      })
      .map(entry => (entry.startsWith(`${home}/`) ? `~${entry.slice(home.length)}` : entry)),
  );
}
