export type MaybePromise<T> = T | Promise<T>;

export interface ExecResult {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error;
}

export interface ExecOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeout?: number;
}

/** Default bound for concurrent fleet subprocesses across checkouts. */
export const FLEET_CONCURRENCY = 6;

/** A semaphore that runs at most `limit` async tasks at once, preserving FIFO wake order. */
export interface Limiter {
  run<T>(task: () => MaybePromise<T>): Promise<T>;
}

export function createLimiter(limit: number): Limiter {
  const max = Math.max(1, Math.floor(limit));
  let active = 0;
  const queue: Array<() => void> = [];
  const release = () => {
    active--;
    const next = queue.shift();
    if (next) {
      active++;
      next();
    }
  };
  return {
    async run<T>(task: () => MaybePromise<T>): Promise<T> {
      if (active < max) {
        active++;
      } else {
        await new Promise<void>(resolve => queue.push(resolve));
      }
      try {
        return await task();
      } finally {
        release();
      }
    },
  };
}

/** Map `items` with at most `limit` concurrent workers, preserving input order in the result array. */
export async function mapConcurrent<T, U>(items: readonly T[], limit: number, worker: (item: T, index: number) => MaybePromise<U>): Promise<U[]> {
  if (items.length === 0) return [];
  const results = new Array<U>(items.length);
  const workers = Math.max(1, Math.min(Math.floor(limit), items.length));
  let next = 0;
  let failed = false;
  const runWorker = async () => {
    while (!failed) {
      const index = next++;
      if (index >= items.length) return;
      try {
        results[index] = await worker(items[index]!, index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: workers }, runWorker));
  return results;
}

function armTimeout(proc: ReturnType<typeof Bun.spawn>, timeout: number | undefined): { timedOut: () => boolean; clear: () => void } {
  let expired = false;
  let termTimer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  if (timeout !== undefined && timeout > 0) {
    termTimer = setTimeout(() => {
      expired = true;
      proc.kill("SIGTERM");
      killTimer = setTimeout(() => {
        proc.kill("SIGKILL");
      }, 2_000);
      killTimer.unref?.();
    }, timeout);
    termTimer.unref?.();
  }
  return {
    timedOut: () => expired,
    clear: () => {
      if (termTimer !== undefined) clearTimeout(termTimer);
      if (killTimer !== undefined) clearTimeout(killTimer);
    },
  };
}

/** Run a subprocess asynchronously with ignored stdin, piped UTF-8 output, and optional timeout. */
export async function execAsync(command: string, args: string[], options: ExecOptions = {}): Promise<ExecResult> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([command, ...args], {
      cwd: options.cwd,
      env: options.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    return { status: null, signal: null, stdout: "", stderr: "", error: error instanceof Error ? error : new Error(String(error)) };
  }
  const timer = armTimeout(proc, options.timeout);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout as ReadableStream).text(),
      new Response(proc.stderr as ReadableStream).text(),
      proc.exited,
    ]);
    const signal = (proc.signalCode as NodeJS.Signals | null) ?? null;
    if (timer.timedOut()) {
      const error = Object.assign(new Error(`${command} timed out after ${options.timeout}ms`), { code: "ETIMEDOUT" });
      return { status: null, signal: signal ?? "SIGTERM", stdout, stderr, error };
    }
    return { status: signal ? null : code, signal, stdout, stderr };
  } finally {
    timer.clear();
  }
}
