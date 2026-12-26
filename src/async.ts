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
/** Lower concurrency for GitHub write mutations such as `branches --apply`. */
export const BRANCH_APPLY_CONCURRENCY = 4;

/** A semaphore that runs at most `limit` async tasks at once, preserving FIFO wake order. */
export interface Limiter {
  run<T>(task: () => MaybePromise<T>): Promise<T>;
  /** Cancel queued tasks so a failed sibling stops launching new subprocesses. */
  cancel(): void;
}

class CancelledError extends Error {
  constructor() {
    super("cancelled");
  }
}

export function createLimiter(limit: number): Limiter {
  const max = Math.max(1, Math.floor(limit));
  let active = 0;
  let cancelled = false;
  const queue: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  const release = () => {
    active--;
    const next = queue.shift();
    if (!next) return;
    if (cancelled) {
      next.reject(new CancelledError());
      return;
    }
    active++;
    next.resolve();
  };
  return {
    async run<T>(task: () => MaybePromise<T>): Promise<T> {
      if (cancelled) throw new CancelledError();
      if (active < max) {
        active++;
      } else {
        await new Promise<void>((resolve, reject) => queue.push({ resolve, reject }));
      }
      try {
        return await task();
      } finally {
        release();
      }
    },
    cancel() {
      cancelled = true;
      while (queue.length > 0) queue.shift()!.reject(new CancelledError());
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

function terminateProcess(proc: ReturnType<typeof Bun.spawn>): ReturnType<typeof setTimeout> {
  try {
    proc.kill("SIGTERM");
  } catch {
    // Already exited.
  }
  const killTimer = setTimeout(() => {
    try {
      proc.kill("SIGKILL");
    } catch {
      // Already exited.
    }
  }, 2_000);
  killTimer.unref?.();
  return killTimer;
}

function cancelStream(stream: unknown): void {
  const readable = stream as ReadableStream | null | undefined;
  if (readable && typeof readable.cancel === "function") void readable.cancel().catch(() => {});
}

function createDeadline(
  proc: ReturnType<typeof Bun.spawn>,
  command: string,
  timeout: number | undefined,
): { promise: Promise<ExecResult> | undefined; clear: () => void } {
  if (timeout === undefined || timeout <= 0) return { promise: undefined, clear: () => {} };
  let termTimer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<ExecResult>(resolve => {
    termTimer = setTimeout(() => {
      killTimer = terminateProcess(proc);
      // Cancel inherited pipes so a surviving grandchild cannot hold execAsync open past the deadline.
      cancelStream(proc.stdout);
      cancelStream(proc.stderr);
      const error = Object.assign(new Error(`${command} timed out after ${timeout}ms`), { code: "ETIMEDOUT" });
      resolve({ status: null, signal: (proc.signalCode as NodeJS.Signals | null) ?? "SIGTERM", stdout: "", stderr: "", error });
    }, timeout);
    termTimer.unref?.();
  });
  return {
    promise,
    clear: () => {
      if (termTimer !== undefined) clearTimeout(termTimer);
      if (killTimer !== undefined) clearTimeout(killTimer);
    },
  };
}

async function readCompletion(proc: ReturnType<typeof Bun.spawn>): Promise<ExecResult> {
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout as ReadableStream).text(),
    new Response(proc.stderr as ReadableStream).text(),
    proc.exited,
  ]);
  const signal = (proc.signalCode as NodeJS.Signals | null) ?? null;
  return { status: signal ? null : code, signal, stdout, stderr };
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
  const deadline = createDeadline(proc, command, options.timeout);
  try {
    const completed = readCompletion(proc);
    if (!deadline.promise) return await completed;
    // Prevent unhandled rejections if completion settles after timeout cancellation.
    void completed.catch(() => {});
    return await Promise.race([completed, deadline.promise]);
  } finally {
    deadline.clear();
  }
}
