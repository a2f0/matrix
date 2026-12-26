import { describe, expect, test } from "bun:test";
import { createLimiter, execAsync, mapConcurrent } from "./async";

describe("async concurrency helpers", () => {
  test("mapConcurrent bounds active workers and preserves input order", async () => {
    let active = 0;
    let peak = 0;
    const delays = [30, 5, 25, 1, 15, 10];
    const results = await mapConcurrent(delays, 2, async (delay, index) => {
      active++;
      peak = Math.max(peak, active);
      await Bun.sleep(delay);
      active--;
      return `${index}:${delay}`;
    });
    expect(peak).toBeLessThanOrEqual(2);
    expect(results).toEqual(["0:30", "1:5", "2:25", "3:1", "4:15", "5:10"]);
    expect(await mapConcurrent([], 4, () => 1)).toEqual([]);
  });

  test("mapConcurrent stops launching new tasks after a rejection", async () => {
    const started: number[] = [];
    await expect(
      mapConcurrent([0, 1, 2, 3, 4], 2, async item => {
        started.push(item);
        if (item === 0) throw new Error("boom");
        await Bun.sleep(20);
        return item;
      }),
    ).rejects.toThrow("boom");
    expect(started.length).toBeLessThanOrEqual(2);
  });

  test("createLimiter caps concurrent runs across independent callers", async () => {
    const limiter = createLimiter(2);
    let active = 0;
    let peak = 0;
    const order: number[] = [];
    await Promise.all(
      [1, 2, 3, 4, 5].map(id =>
        limiter.run(async () => {
          active++;
          peak = Math.max(peak, active);
          await Bun.sleep(10);
          order.push(id);
          active--;
        }),
      ),
    );
    expect(peak).toBe(2);
    expect(order).toHaveLength(5);
  });

  test("execAsync captures output, spawn errors, and timeouts", async () => {
    const ok = await execAsync(process.execPath, ["-e", 'console.log("hello"); console.error("warn");']);
    expect(ok).toMatchObject({ status: 0, signal: null, stdout: "hello\n", stderr: "warn\n" });

    const missing = await execAsync("matrix-nonexistent-binary-xyz", []);
    expect(missing.error).toBeInstanceOf(Error);
    expect(missing.status).toBeNull();

    const slow = await execAsync(process.execPath, ["-e", "await Bun.sleep(5000);"], { timeout: 50 });
    expect(slow.status).toBeNull();
    expect((slow.error as NodeJS.ErrnoException | undefined)?.code).toBe("ETIMEDOUT");
  });
});
