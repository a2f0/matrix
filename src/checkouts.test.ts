import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { agentToolInstall, checkoutStatus, staleInstalls, syncRepo, unmanagedCheckouts, workspaceInstall } from "./checkouts";
import { gitIn, gitInit, tempDir } from "./testFixtures";

const REPO = "a2f0/demo";
let temporary: string, root: string, seed: string, remote: string, checkout: string;

function commit(cwd: string, file: string, content: string): string {
  writeFileSync(path.join(cwd, file), content);
  gitIn(cwd, "add", file);
  gitIn(cwd, "commit", "-q", "-m", `update ${file}`);
  return gitIn(cwd, "rev-parse", "HEAD");
}

function publish(content: string): string {
  const head = commit(seed, "README.md", content);
  gitIn(seed, "push", "-q", remote, "HEAD");
  return head;
}

async function withEnv<T>(values: Record<string, string>, action: () => Promise<T> | T): Promise<T> {
  const saved = Object.entries(values).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, values);
  try {
    return await action();
  } finally {
    for (const [key, value] of saved)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
}

function setup(branch: string): void {
  temporary = tempDir("matrix-test");
  root = path.join(temporary, "matrix");
  seed = path.join(temporary, "seed");
  remote = path.join(temporary, "remote.git");
  checkout = path.join(root, "checkouts", "demo");
  mkdirSync(root);
  mkdirSync(seed);
  gitIn(seed, "init", "-q", "-b", branch);
  commit(seed, "README.md", "one\n");
  gitIn(temporary, "clone", "-q", "--bare", seed, remote);
}

describe("syncRepo", () => {
  beforeEach(() => setup("main"));

  test("clones a missing checkout, then reports it current", async () => {
    expect(await syncRepo(root, REPO, remote)).toMatchObject({ action: "cloned", path: "checkouts/demo", branch: "main", defaultBranch: "main" });
    expect(await syncRepo(root, REPO, remote)).toMatchObject({ action: "current" });
  });

  test("fast-forwards a clean default branch", async () => {
    await syncRepo(root, REPO, remote);
    const head = publish("two\n");
    expect(await syncRepo(root, REPO, remote)).toMatchObject({ action: "updated", head });
    expect(readFileSync(path.join(checkout, "README.md"), "utf8")).toBe("two\n");
  });

  test("fetches but preserves dirty checkouts and feature branches", async () => {
    await syncRepo(root, REPO, remote);
    writeFileSync(path.join(checkout, "notes.txt"), "keep me\n");
    let head = publish("two\n");
    expect(await syncRepo(root, REPO, remote)).toMatchObject({ action: "skipped", reason: "uncommitted changes" });
    expect(gitIn(checkout, "rev-parse", "origin/main")).toBe(head);
    expect(readFileSync(path.join(checkout, "notes.txt"), "utf8")).toBe("keep me\n");

    rmSync(path.join(checkout, "notes.txt"));
    gitIn(checkout, "switch", "-q", "-c", "sweep/topic");
    head = publish("three\n");
    expect(await syncRepo(root, REPO, remote)).toMatchObject({ action: "skipped", reason: "on branch sweep/topic" });
    expect(gitIn(checkout, "rev-parse", "origin/main")).toBe(head);
  });

  test("never replaces local default-branch commits", async () => {
    await syncRepo(root, REPO, remote);
    const local = commit(checkout, "local.txt", "local\n");
    expect(await syncRepo(root, REPO, remote)).toMatchObject({ action: "skipped", reason: "local main has unpushed commits" });
    publish("two\n");
    expect(await syncRepo(root, REPO, remote)).toMatchObject({ action: "skipped", reason: "local main has diverged from origin" });
    expect(gitIn(checkout, "rev-parse", "HEAD")).toBe(local);
  });

  test("rejects checkouts that are not the managed repository", async () => {
    mkdirSync(checkout, { recursive: true });
    expect(await syncRepo(root, REPO, remote)).toMatchObject({ action: "error", reason: "not a separate Git checkout" });
    rmSync(checkout, { recursive: true });
    await syncRepo(root, REPO, remote);
    gitIn(checkout, "remote", "set-url", "origin", "git@github.com:a2f0/other.git");
    expect(await syncRepo(root, REPO, remote)).toMatchObject({ action: "error", reason: "origin is a2f0/other, expected a2f0/demo" });
  });

  test("never reports credentials embedded in a mismatched origin", async () => {
    await syncRepo(root, REPO, remote);
    gitIn(checkout, "remote", "set-url", "origin", "https://user:secret@github.com/a2f0/other.git");
    expect(await syncRepo(root, REPO, remote)).toMatchObject({ reason: "origin is a2f0/other, expected a2f0/demo" });
    gitIn(checkout, "remote", "set-url", "origin", "https://user:secret@example.com/demo.git");
    expect(checkoutStatus(root, REPO, remote)).toMatchObject({ error: "origin is https://example.com/demo.git, expected a2f0/demo" });
    gitIn(checkout, "remote", "set-url", "origin", "https://github.com/a2f0/other.git?access_token=secret#secret");
    expect(checkoutStatus(root, REPO, remote)).toMatchObject({ error: "origin is https://github.com/a2f0/other.git, expected a2f0/demo" });
  });

  test("refuses to overwrite ignored local files that upstream starts tracking", async () => {
    commit(seed, ".gitignore", "local.env\n");
    gitIn(seed, "push", "-q", remote, "HEAD");
    await syncRepo(root, REPO, remote);
    writeFileSync(path.join(checkout, "local.env"), "secret\n");
    const head = gitIn(checkout, "rev-parse", "HEAD");
    writeFileSync(path.join(seed, "local.env"), "upstream\n");
    gitIn(seed, "add", "-f", "local.env");
    gitIn(seed, "commit", "-q", "-m", "track local.env");
    gitIn(seed, "push", "-q", remote, "HEAD");
    expect(await syncRepo(root, REPO, remote)).toMatchObject({ action: "error" });
    expect(readFileSync(path.join(checkout, "local.env"), "utf8")).toBe("secret\n");
    expect(gitIn(checkout, "rev-parse", "HEAD")).toBe(head);
  });

  test("runs no checkout hooks or fsmonitor that plain Git would run", async () => {
    await syncRepo(root, REPO, remote);
    const marker = path.join(temporary, "ran.log");
    mkdirSync(path.join(checkout, ".git", "hooks"), { recursive: true });
    writeFileSync(path.join(checkout, ".git", "hooks", "post-merge"), `#!/bin/sh\necho post-merge >> "${marker}"\n`, { mode: 0o755 });
    const fsmonitor = path.join(temporary, "fsmonitor");
    writeFileSync(fsmonitor, `#!/bin/sh\necho fsmonitor >> "${marker}"\nexit 1\n`, { mode: 0o755 });
    gitIn(checkout, "config", "core.fsmonitor", fsmonitor);
    publish("two\n");
    expect(await syncRepo(root, REPO, remote)).toMatchObject({ action: "updated" });
    expect(checkoutStatus(root, REPO, remote)).toMatchObject({ ready: true });
    expect(existsSync(marker)).toBe(false);

    publish("three\n");
    gitIn(checkout, "fetch", "-q", "origin");
    gitIn(checkout, "merge", "-q", "--ff-only", "origin/main");
    gitIn(checkout, "status", "--porcelain");
    expect(readFileSync(marker, "utf8")).toContain("post-merge");
    expect(readFileSync(marker, "utf8")).toContain("fsmonitor");
  });

  test("refuses symlinked checkouts that could reach clones outside the workspace", async () => {
    const external = path.join(temporary, "external");
    gitIn(temporary, "clone", "-q", remote, external);
    const head = gitIn(external, "rev-parse", "HEAD");
    publish("two\n");
    const refused = { action: "error", reason: "checkouts/demo is a symlink; checkouts must be clones inside the workspace" };

    mkdirSync(path.join(root, "checkouts"));
    symlinkSync(external, checkout);
    expect(await syncRepo(root, REPO, remote)).toMatchObject(refused);
    expect(checkoutStatus(root, REPO, remote)).toMatchObject({ present: true, ready: false, error: refused.reason });
    rmSync(checkout);
    symlinkSync(path.join(temporary, "missing"), checkout);
    expect(await syncRepo(root, REPO, remote)).toMatchObject(refused);
    rmSync(checkout);

    rmSync(path.join(root, "checkouts"), { recursive: true });
    mkdirSync(path.join(temporary, "elsewhere"));
    symlinkSync(external, path.join(temporary, "elsewhere", "demo"));
    symlinkSync(path.join(temporary, "elsewhere"), path.join(root, "checkouts"));
    expect(await syncRepo(root, REPO, remote)).toMatchObject({
      action: "error",
      reason: "checkouts is a symlink; checkouts must be clones inside the workspace",
    });
    expect(gitIn(external, "rev-parse", "HEAD")).toBe(head);
  });

  test("refuses worktrees and linked Git directories of clones outside the workspace", async () => {
    const external = path.join(temporary, "external");
    gitIn(temporary, "clone", "-q", remote, external);
    const head = gitIn(external, "rev-parse", "HEAD");
    publish("two\n");
    const refused = { action: "error", reason: "not a standalone clone with its own .git directory" };

    gitIn(external, "worktree", "add", "-q", "--detach", checkout);
    expect(await syncRepo(root, REPO, remote)).toMatchObject(refused);
    gitIn(external, "worktree", "remove", "--force", checkout);

    mkdirSync(checkout, { recursive: true });
    symlinkSync(path.join(external, ".git"), path.join(checkout, ".git"));
    expect(await syncRepo(root, REPO, remote)).toMatchObject(refused);
    expect(checkoutStatus(root, REPO, remote)).toMatchObject({ ready: false, error: refused.reason });
    expect(gitIn(external, "rev-parse", "main")).toBe(head);
    expect(gitIn(external, "rev-parse", "origin/main")).toBe(head);
  });

  test("names the remote origin regardless of clone.defaultRemoteName", async () => {
    const config = path.join(temporary, "gitconfig");
    writeFileSync(config, "[clone]\n\tdefaultRemoteName = upstream\n");
    expect(await withEnv({ GIT_CONFIG_GLOBAL: config }, () => syncRepo(root, REPO, remote))).toMatchObject({ action: "cloned", defaultBranch: "main" });
    expect(gitIn(checkout, "remote")).toBe("origin");
  });

  test("fetches only into remote-tracking refs whatever refspec is configured", async () => {
    await syncRepo(root, REPO, remote);
    const local = commit(checkout, "local.txt", "local\n");
    gitIn(checkout, "switch", "-q", "-c", "sweep/topic");
    gitIn(checkout, "config", "remote.origin.fetch", "+refs/heads/main:refs/heads/main");
    const head = publish("two\n");
    expect(await syncRepo(root, REPO, remote)).toMatchObject({ action: "skipped", reason: "on branch sweep/topic" });
    expect(gitIn(checkout, "rev-parse", "main")).toBe(local);
    expect(gitIn(checkout, "rev-parse", "origin/main")).toBe(head);
  });

  test("keeps local-only tags when fetch.pruneTags is configured", async () => {
    await syncRepo(root, REPO, remote);
    gitIn(checkout, "config", "fetch.pruneTags", "true");
    gitIn(checkout, "tag", "local-only");
    publish("two\n");
    expect(await syncRepo(root, REPO, remote)).toMatchObject({ action: "updated" });
    expect(gitIn(checkout, "tag", "--list", "local-only")).toBe("local-only");
  });

  test("ignores inherited Git repository variables such as those set inside hooks", async () => {
    await syncRepo(root, REPO, remote);
    const external = path.join(temporary, "external");
    gitIn(temporary, "clone", "-q", remote, external);
    const before = gitIn(external, "rev-parse", "origin/main");
    const head = publish("two\n");
    const inherited = {
      GIT_DIR: path.join(external, ".git"),
      GIT_WORK_TREE: external,
      GIT_INDEX_FILE: path.join(temporary, "index"),
      GIT_OBJECT_DIRECTORY: path.join(external, ".git", "objects"),
    };
    expect(await withEnv(inherited, () => syncRepo(root, REPO, remote))).toMatchObject({ action: "updated", head });
    expect(await withEnv(inherited, () => checkoutStatus(root, REPO, remote))).toMatchObject({ ready: true });
    expect(gitIn(external, "rev-parse", "origin/main")).toBe(before);
  });

  test("reports a clone failure as an error", async () => {
    expect(await syncRepo(root, REPO, path.join(temporary, "missing.git"))).toMatchObject({ action: "error" });
  });
});

describe("non-main default branches", () => {
  beforeEach(() => setup("production"));

  test("syncs and reports origin's default branch", async () => {
    expect(await syncRepo(root, REPO, remote)).toMatchObject({ action: "cloned", branch: "production", defaultBranch: "production" });
    expect(checkoutStatus(root, REPO, remote)).toMatchObject({ ready: true, defaultBranch: "production" });
  });
});

describe("checkoutStatus", () => {
  beforeEach(() => setup("main"));

  test("reports missing, ready, changed, and stale checkouts", async () => {
    expect(checkoutStatus(root, REPO, remote)).toEqual({ repo: REPO, path: "checkouts/demo", present: false, ready: false });
    await syncRepo(root, REPO, remote);
    expect(checkoutStatus(root, REPO, remote)).toMatchObject({ present: true, ready: true, branch: "main", changes: 0, ahead: 0, behind: 0 });

    writeFileSync(path.join(checkout, "README.md"), "edited\n");
    expect(checkoutStatus(root, REPO, remote)).toMatchObject({ ready: false, changes: 1 });
    gitIn(checkout, "checkout", "-q", "--", "README.md");

    gitIn(checkout, "switch", "-q", "-c", "sweep/topic");
    commit(checkout, "change.txt", "change\n");
    expect(checkoutStatus(root, REPO, remote)).toMatchObject({ ready: false, branch: "sweep/topic", ahead: 1, behind: 0 });
    gitIn(checkout, "switch", "-q", "main");

    publish("two\n");
    gitIn(checkout, "fetch", "-q", "origin");
    expect(checkoutStatus(root, REPO, remote)).toMatchObject({ ready: false, behind: 1 });
  });

  test("counts untracked files even when Git is configured to hide them", async () => {
    await syncRepo(root, REPO, remote);
    gitIn(checkout, "config", "status.showUntrackedFiles", "no");
    writeFileSync(path.join(checkout, "draft.txt"), "draft\n");
    expect(gitIn(checkout, "status", "--porcelain")).toBe("");
    expect(checkoutStatus(root, REPO, remote)).toMatchObject({ ready: false, changes: 1 });
    expect(await syncRepo(root, REPO, remote)).toMatchObject({ action: "skipped", reason: "uncommitted changes" });
  });

  test("counts tracked files whose index flags hide edits from status", async () => {
    await syncRepo(root, REPO, remote);
    for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
      gitIn(checkout, "update-index", flag, "README.md");
      writeFileSync(path.join(checkout, "README.md"), "edited\n");
      expect(gitIn(checkout, "status", "--porcelain")).toBe("");
      expect(checkoutStatus(root, REPO, remote)).toMatchObject({ ready: false, changes: 1 });
      publish(`${flag}\n`);
      expect(await syncRepo(root, REPO, remote)).toMatchObject({ action: "skipped", reason: "uncommitted changes" });
      expect(readFileSync(path.join(checkout, "README.md"), "utf8")).toBe("edited\n");
      gitIn(checkout, "update-index", flag.replace("--", "--no-"), "README.md");
      gitIn(checkout, "checkout", "-q", "--", "README.md");
    }
  });

  test("counts dirty submodules even when Git is configured to ignore them", async () => {
    const library = path.join(temporary, "library");
    mkdirSync(library);
    gitInit(library);
    commit(library, "lib.txt", "lib\n");
    gitIn(seed, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "lib");
    gitIn(seed, "commit", "-q", "-m", "add submodule");
    gitIn(seed, "push", "-q", remote, "HEAD");
    await syncRepo(root, REPO, remote);
    gitIn(checkout, "-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init");
    gitIn(checkout, "config", "submodule.lib.ignore", "all");
    writeFileSync(path.join(checkout, "lib", "lib.txt"), "edited\n");
    expect(gitIn(checkout, "status", "--porcelain")).toBe("");
    expect(checkoutStatus(root, REPO, remote)).toMatchObject({ ready: false, changes: 1 });
  });

  test("compares the agent-tool pin with the version node_modules holds", async () => {
    await syncRepo(root, REPO, remote);
    expect(checkoutStatus(root, REPO, remote)).not.toHaveProperty("agentTool");

    // An ignored node_modules leaves the checkout ready whatever it holds.
    writeFileSync(path.join(checkout, ".git", "info", "exclude"), "node_modules/\n");
    writeFileSync(path.join(checkout, "package.json"), `${JSON.stringify({ devDependencies: { "@a2f0/agent-tool": "0.1.21" } })}\n`);
    gitIn(checkout, "add", "package.json");
    gitIn(checkout, "commit", "-q", "-m", "pin agent-tool");
    gitIn(checkout, "push", "-q", "origin", "HEAD");
    gitIn(checkout, "fetch", "-q", "origin");
    expect(checkoutStatus(root, REPO, remote)).toMatchObject({ ready: true, agentTool: { pinned: "0.1.21", installed: null, current: false } });

    const installed = path.join(checkout, "node_modules", "@a2f0", "agent-tool");
    mkdirSync(installed, { recursive: true });
    writeFileSync(path.join(installed, "package.json"), `${JSON.stringify({ version: "0.1.19" })}\n`);
    expect(checkoutStatus(root, REPO, remote)).toMatchObject({ ready: true, agentTool: { pinned: "0.1.21", installed: "0.1.19", current: false } });

    writeFileSync(path.join(installed, "package.json"), `${JSON.stringify({ version: "0.1.21" })}\n`);
    expect(checkoutStatus(root, REPO, remote)).toMatchObject({ ready: true, agentTool: { pinned: "0.1.21", installed: "0.1.21", current: true } });

    expect(agentToolInstall(root)).toBeUndefined();
    writeFileSync(path.join(root, "package.json"), `${JSON.stringify({ devDependencies: { "@a2f0/agent-tool": "0.1.21" } })}\n`);
    expect(agentToolInstall(root)).toEqual({ pinned: "0.1.21", installed: null, current: false });
    expect(staleInstalls([checkoutStatus(root, REPO, remote)], workspaceInstall(root))).toEqual(["workspace"]);

    const workspaceInstalled = path.join(root, "node_modules", "@a2f0", "agent-tool");
    mkdirSync(workspaceInstalled, { recursive: true });
    writeFileSync(path.join(workspaceInstalled, "package.json"), `${JSON.stringify({ version: "0.1.19" })}\n`);
    expect(agentToolInstall(root)).toEqual({ pinned: "0.1.21", installed: "0.1.19", current: false });
    expect(staleInstalls([checkoutStatus(root, REPO, remote)], workspaceInstall(root))).toEqual(["workspace"]);

    writeFileSync(path.join(workspaceInstalled, "package.json"), `${JSON.stringify({ version: "0.1.21" })}\n`);
    expect(agentToolInstall(root)).toEqual({ pinned: "0.1.21", installed: "0.1.21", current: true });
    expect(staleInstalls([checkoutStatus(root, REPO, remote)], workspaceInstall(root))).toEqual([]);
  });

  test("flags bun.lock install drift even without an agent-tool pin", async () => {
    await syncRepo(root, REPO, remote);
    writeFileSync(path.join(checkout, ".git", "info", "exclude"), "node_modules/\n");
    writeFileSync(
      path.join(checkout, "bun.lock"),
      JSON.stringify({
        lockfileVersion: 2,
        workspaces: { "": { name: "demo", devDependencies: { playwright: "1.66.1" } } },
        packages: { playwright: ["playwright@1.66.1", "", {}, "sha512-x"] },
      }),
    );
    gitIn(checkout, "add", "bun.lock");
    gitIn(checkout, "commit", "-q", "-m", "add bun.lock");
    gitIn(checkout, "push", "-q", "origin", "HEAD");
    gitIn(checkout, "fetch", "-q", "origin");

    const missing = checkoutStatus(root, REPO, remote);
    expect(missing).toMatchObject({
      ready: true,
      install: { lockfile: "bun.lock", current: false, staleCount: 1, stale: [{ package: "playwright", locked: "1.66.1", installed: null }] },
    });
    expect(staleInstalls([missing])).toEqual([REPO]);

    const installed = path.join(checkout, "node_modules", "playwright");
    mkdirSync(installed, { recursive: true });
    writeFileSync(path.join(installed, "package.json"), `${JSON.stringify({ name: "playwright", version: "1.66.1" })}\n`);
    const current = checkoutStatus(root, REPO, remote);
    expect(current).toMatchObject({ ready: true, install: { lockfile: "bun.lock", current: true, staleCount: 0, stale: [] } });
    expect(staleInstalls([current])).toEqual([]);
  });

  test("lists unmanaged checkout entries without touching them", async () => {
    await syncRepo(root, REPO, remote);
    mkdirSync(path.join(root, "checkouts", "old-clone"));
    mkdirSync(path.join(root, "checkouts", ".github"));
    writeFileSync(path.join(root, "checkouts", ".DS_Store"), "");
    expect(unmanagedCheckouts(root, [REPO, "a2f0/missing"])).toEqual(["checkouts/.github", "checkouts/old-clone"]);
  });
});
