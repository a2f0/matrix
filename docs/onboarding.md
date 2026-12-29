# Onboarding a repository

1. Add the repository with `bun run discover --apply` (or edit `repos` in
   `matrix.json`) and ship that manifest change here, then run
   `bun run sync <name>` and `bun run status`.
2. Adopt `@a2f0/agent-tool` in that checkout (following its guidance): pin
   `@a2f0/agent-tool` exactly, configure `skills` profiles in `agent-tool.json`
   for the repository's domains (`core`, plus `code`, `web`, `mobile`,
   `backend`, `media`, `ci`, `refactor` as applicable), run
   `agent-tool skills install --apply` and
   `agent-tool permissions install --apply`, replace `pre-push` with the
   [push gate](tooling.md#push-gates), and run `agent-tool skills check` and
   `agent-tool permissions check` in a merge-gating CI job
   ([adoption](tooling.md#adoption-and-validation)). Do not add branch
   protection while onboarding. Classify executables per
   [harness permissions](tooling.md#harness-permissions), add `agent:run` and
   `agent:logs`, and add the compact [output capture](tooling.md#output-capture)
   and [disk space](tooling.md#disk-space) sections to `AGENTS.md`.
3. Write `agent-tool.json` from real workflow/job names and title rules; read
   classic protection and active branch rulesets per
   [adoption](tooling.md#adoption-and-validation) and leave
   `merge.requireStrictBaseFreshness` false.
4. Keep guidance in `AGENTS.md` alone: no `CLAUDE.md`, `.claude/rules/`,
   `.claude/commands/`, `GEMINI.md`, or `.gemini/` beyond Gemini Code Assist's
   root `config.yaml` and `styleguide.md`. Claude Code reads `AGENTS.md` when
   no `CLAUDE.md` exists (`instructionFiles` defaults to
   `claude-md-or-agents-md`); cite that default and decline shims. Exclude
   managed skill directories from checkout linters that reject them.
5. Ensure root `.gitignore` lists `.DS_Store` (plain pattern, matching at every
   depth) so Finder metadata never blocks `sync`.
6. Bring READMEs to the [README rules](tooling.md#readme-files) and, for
   repositories serving public websites, enable the `web` skill profile and
   bring them to the [search indexing standard](tooling.md#search-indexing).
7. Run `bun run audit <name>` once merged; report any remaining failure as
   unfinished onboarding.
