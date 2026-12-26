import { type Checkout, excludeManaged } from "./auditCheckout";
import { AGENT_TOOL } from "./packageJson";

/**
 * Guidance that a shared command replaced. Matrix stopped carrying these
 * fallbacks once every checkout pinned MINIMUM_AGENT_TOOL; a hit in a
 * checkout's own Markdown is stale guidance.
 */
const SUPERSEDED: ReadonlyArray<{ id: string; pattern: RegExp; replacement: string; exempt?: RegExp }> = [
  { id: "review-reply-endpoint", pattern: /pulls\/([^/\s`]+\/)?comments\/[^/\s`]+\/replies/, replacement: "agent-tool pr threads reply" },
  { id: "untracked-branch-switch", pattern: /git switch --no-track/, replacement: "agent-tool branch create" },
  { id: "pr-checks-watch", pattern: /gh pr checks[^`]*--watch/, replacement: "agent-tool pr checks --wait" },
  // agent-tool 0.1.50 removed the legacy action, whose optional reviewed head let a merge skip preflight.
  { id: "squash-merge-action", pattern: /agent-tool squashMerge/, replacement: "agent-tool pr merge <subject> <reviewed-head> <base-branch>" },
  { id: "push-head-upstream", pattern: /git push (-u|--set-upstream) origin HEAD/, replacement: "agent-tool branch push <reviewed-head> --remote origin" },
  // A leased deletion is the stronger cleanup some checkouts require, not the hook-running push it replaced.
  { id: "push-delete", pattern: /git push [^`]*--delete/, replacement: "agent-tool repo cleanup", exempt: /--force-with-lease/ },
  // agent-tool's push gate records each push's step timings as a run-group report (a2f0/matrix#86).
  { id: "push-gate-timings", pattern: /showPushGateTimings/, replacement: "agent-tool runs list" },
  // agent-tool 0.1.70-0.1.74 ship the shared skills as managed skills, and their scripts as commands.
  {
    id: "skill-scripts",
    pattern: /(take-screenshots|space-cleanup|performance-pass|seo-optimization)\/scripts\//,
    replacement: "agent-tool screenshots, space, perf, or seo probe",
  },
  // agent-tool 0.1.71 removed personal skill links in favor of managed skills.
  { id: "skills-link", pattern: /agent-tool skills (link|check-links)/, replacement: "the managed skills agent-tool skills install --apply writes" },
  // Rewriting GitHub SSH URLs to HTTPS reaches the keychain credential helper (a2f0/matrix#61).
  {
    id: "https-insteadof",
    pattern: /url\."?https:\/\/github\.com\/?"?\.[iI]nstead[oO]f/,
    replacement: "SSH through ssh.github.com:443 (matrix docs/health.md#github-over-ssh)",
  },
  // agent-tool 0.1.116 replaced unpinned bunx @a2f0/agent-tool@latest fallbacks in skills with the pinned CLI.
  {
    id: "agent-tool-unpinned",
    pattern: /@a2f0\/agent-tool@latest\b/,
    replacement: "the checkout's pinned agent-tool (bun run agent-tool or node_modules/.bin/agent-tool)",
  },
];

function patternHits(documents: ReadonlyArray<{ file: string; lines: string[] }>, pattern: RegExp, exempt?: RegExp): string[] {
  const hits: string[] = [];
  for (const { file, lines } of documents) {
    for (let index = 0; index < lines.length; index++) {
      const text = lines[index]!;
      if (pattern.test(text) && !exempt?.test(text)) hits.push(`${file}:${index + 1}`);
    }
  }
  return hits;
}

/**
 * Superseded commands in a checkout's tracked Markdown, skipping managed skills
 * and any other paths given, one finding per pattern. agent-tool's own
 * `skills/` are the sources of those managed skills, so they are skipped there too.
 */
export function supersededGuidance(checkout: Checkout, skip: string[] = []): string[] {
  const exclusions = [...excludeManaged(checkout, skip), ...(checkout.packageJson?.name === AGENT_TOOL ? [":(exclude,glob)skills/**"] : [])];
  const documents = checkout.tracked(":(glob)**/*.md", ...exclusions).flatMap(file => {
    const content = checkout.read(file);
    // Match `git grep -I`: ignore missing or binary files.
    return content === undefined || content.includes("\0") ? [] : [{ file, lines: content.split(/\r?\n/) }];
  });
  return SUPERSEDED.flatMap(entry => {
    const hits = patternHits(documents, entry.pattern, entry.exempt);
    if (hits.length === 0) return [];
    return [`${entry.id} at ${hits.slice(0, 5).join(", ")}${hits.length > 5 ? ` and ${hits.length - 5} more` : ""} (use ${entry.replacement})`];
  });
}
