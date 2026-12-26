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
  /** Grace period between SIGTERM and SIGKILL on timeout; defaults to 2000ms. */
  readonly killGraceMs?: number;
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
  const acquire = async () => {
    if (cancelled) throw new CancelledError();
    if (active < max) {
      active++;
      return;
    }
    await new Promise<void>((resolve, reject) => queue.push({ resolve, reject }));
    if (cancelled) throw new CancelledError();
  };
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
      await acquire();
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

interface StreamRead {
  readonly promise: Promise<string>;
  cancel(): Promise<void>;
}

/** Read a UTF-8 stream through an owned reader so timeout cleanup can release it even if a grandchild inherits the pipe. */
function readStream(stream: ReadableStream<Uint8Array>): StreamRead {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const promise = (async () => {
    let text = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      return text + decoder.decode();
    } catch {
      return text;
    } finally {
      reader.releaseLock();
    }
  })();
  return {
    promise,
    cancel: () => reader.cancel().catch(() => {}),
  };
}

function safeKill(proc: ReturnType<typeof Bun.spawn>, signal: NodeJS.Signals): void {
  try {
    proc.kill(signal);
  } catch {
    // Already exited.
  }
}

/** Send SIGTERM, escalate to SIGKILL after `graceMs`, and resolve once the direct child has exited. */
async function killAndWait(proc: ReturnType<typeof Bun.spawn>, graceMs: number): Promise<void> {
  safeKill(proc, "SIGTERM");
  const killTimer = setTimeout(() => safeKill(proc, "SIGKILL"), Math.max(1, graceMs));
  killTimer.unref?.();
  try {
    await proc.exited;
  } finally {
    clearTimeout(killTimer);
  }
}

/** Wait for `proc.exited` up to `timeout` ms, returning true when the timeout fired first. */
async function waitWithTimeout(proc: ReturnType<typeof Bun.spawn>, timeout: number): Promise<boolean> {
  let expired = false;
  let termTimer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<void>(resolve => {
    termTimer = setTimeout(() => {
      expired = true;
      resolve();
    }, timeout);
    termTimer.unref?.();
  });
  await Promise.race([proc.exited.then(() => undefined), timedOut]);
  if (termTimer !== undefined) clearTimeout(termTimer);
  return expired;
}

async function finishExecution(proc: ReturnType<typeof Bun.spawn>, stdout: StreamRead, stderr: StreamRead): Promise<ExecResult> {
  const [out, err, code] = await Promise.all([stdout.promise, stderr.promise, proc.exited]);
  const signal = (proc.signalCode as NodeJS.Signals | null) ?? null;
  return { status: signal ? null : code, signal, stdout: out, stderr: err };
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
  const stdout = readStream(proc.stdout as ReadableStream<Uint8Array>);
  const stderr = readStream(proc.stderr as ReadableStream<Uint8Array>);
  const timeout = options.timeout;
  if (timeout === undefined || timeout <= 0) return finishExecution(proc, stdout, stderr);
  if (!(await waitWithTimeout(proc, timeout))) return finishExecution(proc, stdout, stderr);
  await killAndWait(proc, options.killGraceMs ?? 2_000);
  await Promise.all([stdout.cancel(), stderr.cancel()]);
  const [out, err] = await Promise.all([stdout.promise, stderr.promise]);
  const error = Object.assign(new Error(`${command} timed out after ${timeout}ms`), { code: "ETIMEDOUT" });
  return { status: null, signal: (proc.signalCode as NodeJS.Signals | null) ?? "SIGTERM", stdout: out, stderr: err, error };
}
