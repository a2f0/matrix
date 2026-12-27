import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runGh, runGhAsync } from "./gh";
import { SPAWNS, tempDir } from "./testFixtures";

function setupStubGh(script: string): { counter: string; restore: () => void } {
  const dir = tempDir("matrix-gh");
  const bin = path.join(dir, "bin");
  const counter = path.join(dir, "count");
  mkdirSync(bin);
  writeFileSync(counter, "0");
  writeFileSync(path.join(bin, "gh"), `#!/bin/sh\ncount=$(( $(cat "${counter}") + 1 ))\necho "$count" > "${counter}"\n${script}\n`);
  chmodSync(path.join(bin, "gh"), 0o755);
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  return {
    counter,
    restore: () => {
      process.env.PATH = saved;
    },
  };
}

function withStubGh<T>(script: string, fn: (counterFile: string) => T): T {
  const { counter, restore } = setupStubGh(script);
  try {
    return fn(counter);
  } finally {
    restore();
  }
}

async function withStubGhAsync<T>(script: string, fn: (counterFile: string) => Promise<T>): Promise<T> {
  const { counter, restore } = setupStubGh(script);
  try {
    return await fn(counter);
  } finally {
    restore();
  }
}

describe("runGh and runGhAsync", () => {
  test(
    "retries transient errors on read-only gh calls and succeeds on a later attempt",
    async () => {
      const sleeps: number[] = [];
      const syncOut = withStubGh('if [ "$count" -lt 3 ]; then echo "gh: HTTP 502 Bad Gateway" >&2; exit 1; fi\necho \'{"ok":true}\'', counter => {
        const out = runGh(["api", "graphql", "-f", "query=query { viewer { login } }"], undefined, { sleep: ms => sleeps.push(ms) });
        expect(readFileSync(counter, "utf8").trim()).toBe("3");
        return out;
      });
      expect(syncOut.trim()).toBe('{"ok":true}');
      expect(sleeps).toEqual([1000, 2000]);

      const asyncSleeps: number[] = [];
      const asyncOut = await withStubGhAsync('if [ "$count" -lt 2 ]; then echo "HTTP 429 rate limit" >&2; exit 1; fi\necho "ok"', async counter => {
        const out = await runGhAsync(["repo", "list", "a2f0"], undefined, {
          sleep: async ms => {
            asyncSleeps.push(ms);
          },
        });
        expect(readFileSync(counter, "utf8").trim()).toBe("2");
        return out;
      });
      expect(asyncOut.trim()).toBe("ok");
      expect(asyncSleeps).toEqual([1000]);

      withStubGh('if [ "$count" -lt 2 ]; then echo "HTTP 503 Service Unavailable" >&2; exit 1; fi\necho "VAR_A"', counter => {
        expect(runGh(["variable", "list", "--repo", "a2f0/demo"], undefined, { sleep: () => {} }).trim()).toBe("VAR_A");
        expect(readFileSync(counter, "utf8").trim()).toBe("2");
      });

      withStubGh('if [ "$count" -lt 2 ]; then echo "unexpected end of JSON input" >&2; exit 1; fi\necho \'{"data":{}}\'', counter => {
        expect(runGh(["api", "graphql", "-f", "query=query { viewer { login } }"], undefined, { sleep: () => {} }).trim()).toBe('{"data":{}}');
        expect(readFileSync(counter, "utf8").trim()).toBe("2");
      });
    },
    SPAWNS,
  );

  test(
    "never retries mutations or non-transient errors",
    async () => {
      withStubGh('echo "HTTP 502 Bad Gateway" >&2; exit 1', counter => {
        expect(() => runGh(["secret", "set", "--repo", "a2f0/demo"], undefined, { sleep: () => {} })).toThrow("output withheld");
        expect(readFileSync(counter, "utf8").trim()).toBe("1");
      });

      withStubGh('echo "HTTP 502 Bad Gateway" >&2; exit 1', counter => {
        expect(() => runGh(["api", "repos/a2f0/demo/issues", "-f", "title=hi"], undefined, { sleep: () => {} })).toThrow("HTTP 502");
        expect(readFileSync(counter, "utf8").trim()).toBe("1");
      });

      withStubGh('echo "HTTP 502 Bad Gateway" >&2; exit 1', counter => {
        expect(() => runGh(["api", "-XPOST", "repos/a2f0/demo/dispatches"], undefined, { sleep: () => {} })).toThrow("HTTP 502");
        expect(readFileSync(counter, "utf8").trim()).toBe("1");
      });

      withStubGh('echo "HTTP 502 Bad Gateway" >&2; exit 1', counter => {
        expect(() => runGh(["api", "repos/a2f0/demo/issues", "-ftitle=hi"], undefined, { sleep: () => {} })).toThrow("HTTP 502");
        expect(readFileSync(counter, "utf8").trim()).toBe("1");
      });

      withStubGh('echo "HTTP 502 Bad Gateway" >&2; exit 1', counter => {
        expect(() => runGh(["api", "graphql", "-f", "query=mutation { mergePullRequest { clientMutationId } }"], undefined, { sleep: () => {} })).toThrow(
          "HTTP 502",
        );
        expect(readFileSync(counter, "utf8").trim()).toBe("1");
      });

      await withStubGhAsync('echo "HTTP 404 Not Found" >&2; exit 1', async counter => {
        await expect(runGhAsync(["api", "repos/a2f0/missing"], undefined, { sleep: async () => {} })).rejects.toThrow("HTTP 404");
        expect(readFileSync(counter, "utf8").trim()).toBe("1");
      });
    },
    SPAWNS,
  );

  test(
    "times out hung gh calls instead of waiting forever",
    async () => {
      withStubGh("exec sleep 5", counter => {
        expect(() => runGh(["repo", "view", "a2f0/demo"], undefined, { timeoutMs: 800, maxAttempts: 1 })).toThrow("timed out");
        expect(readFileSync(counter, "utf8").trim()).toBe("1");
      });

      await withStubGhAsync("exec sleep 5", async counter => {
        await expect(runGhAsync(["repo", "view", "a2f0/demo"], undefined, { timeoutMs: 800, maxAttempts: 1 })).rejects.toThrow("timed out");
        expect(readFileSync(counter, "utf8").trim()).toBe("1");
      });
    },
    SPAWNS,
  );
});
