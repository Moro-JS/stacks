// A complete in-process QueueCapability. Correct for one process only: jobs live in memory and
// are lost on exit. Used for single-process development and for the kit's own tests.
import { randomUUID } from 'node:crypto';
import type {
  EnqueueOptions,
  Job,
  JobHandler,
  ProcessOptions,
  QueueCapability,
} from './capabilities.js';
import { realTimers, type Timers } from './manual-time.js';

export interface MemoryQueueOptions {
  /** Milliseconds since the epoch. Default `Date.now`. */
  now?: () => number;
  timers?: Timers;
  /** Delay before a retry, given the number of attempts made so far. Default 10 s doubling to 1 h. */
  backoffMs?: (attempts: number) => number;
  /** Default 5. */
  defaultMaxAttempts?: number;
  /** Default 5. */
  defaultConcurrency?: number;
}

export type JobStatus = 'pending' | 'active' | 'done' | 'failed';

export interface JobSnapshot {
  id: string;
  name: string;
  payload: unknown;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  runAt: number;
  lastError: string | null;
}

export interface MemoryQueue extends QueueCapability {
  /** Every job the queue has seen, for assertions and debugging. */
  jobs(): JobSnapshot[];
  /** Resolves once nothing is running and nothing that is due is waiting. */
  idle(): Promise<void>;
  /** Looks for due jobs now; call after moving an injected clock. */
  poke(): void;
}

interface Entry extends JobSnapshot {
  dedupeKey?: string;
  seq: number;
}

interface Processor {
  handler: JobHandler;
  concurrency: number;
  running: number;
}

const MAX_TIMER_MS = 2 ** 31 - 1;
const defaultBackoff = (attempts: number) => Math.min(10_000 * 2 ** (attempts - 1), 3_600_000);
const toJson = (value: unknown): unknown =>
  value === undefined ? null : JSON.parse(JSON.stringify(value));

export function createMemoryQueue(options: MemoryQueueOptions = {}): MemoryQueue {
  const now = options.now ?? Date.now;
  const timers = options.timers ?? realTimers;
  const backoff = options.backoffMs ?? defaultBackoff;
  const defaultMax = options.defaultMaxAttempts ?? 5;
  const defaultConcurrency = options.defaultConcurrency ?? 5;

  const records: Entry[] = [];
  const dedupeKeys = new Set<string>();
  const processors = new Map<string, Processor>();
  const active = new Set<Promise<void>>();
  let started = false;
  let wake: unknown = null;
  let seq = 0;
  let idleWaiters: Array<() => void> = [];

  const isDue = (r: Entry) => r.status === 'pending' && r.runAt <= now();

  function checkIdle(): void {
    if (idleWaiters.length === 0 || active.size > 0) return;
    const hasReady = records.some(r => isDue(r) && processors.has(r.name));
    if (hasReady && started) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const w of waiters) w();
  }

  function pump(): void {
    if (wake !== null) {
      timers.clearTimeout(wake);
      wake = null;
    }
    if (!started) {
      checkIdle();
      return;
    }
    const ready = records
      .filter(r => isDue(r) && processors.has(r.name))
      .sort((a, b) => a.runAt - b.runAt || a.seq - b.seq);
    for (const r of ready) {
      const p = processors.get(r.name)!;
      if (p.running < p.concurrency) run(r, p);
    }
    // Sleep until the next delayed job that could run.
    let next = Infinity;
    for (const r of records) {
      if (r.status === 'pending' && r.runAt > now() && processors.has(r.name)) {
        next = Math.min(next, r.runAt);
      }
    }
    if (next !== Infinity) {
      wake = timers.setTimeout(
        () => {
          wake = null;
          pump();
        },
        Math.min(next - now(), MAX_TIMER_MS)
      );
    }
    checkIdle();
  }

  function run(r: Entry, p: Processor): void {
    r.status = 'active';
    r.attempts += 1;
    p.running += 1;
    const job: Job = {
      id: r.id,
      name: r.name,
      payload: toJson(r.payload),
      attempt: r.attempts,
      maxAttempts: r.maxAttempts,
    };
    const task = (async () => {
      try {
        await p.handler(job);
        r.status = 'done';
        r.lastError = null;
      } catch (err) {
        r.lastError = err instanceof Error ? err.message : String(err);
        if (r.attempts >= r.maxAttempts) {
          r.status = 'failed';
        } else {
          r.status = 'pending';
          r.runAt = now() + backoff(r.attempts);
        }
      }
    })().then(() => {
      p.running -= 1;
      active.delete(task);
      pump();
    });
    active.add(task);
  }

  return {
    async enqueue(name: string, payload: unknown, opts: EnqueueOptions = {}) {
      if (opts.dedupeKey !== undefined) {
        if (dedupeKeys.has(opts.dedupeKey)) return { id: null, enqueued: false };
        dedupeKeys.add(opts.dedupeKey);
      }
      const record: Entry = {
        id: randomUUID(),
        name,
        payload: toJson(payload),
        status: 'pending',
        attempts: 0,
        maxAttempts: opts.maxAttempts ?? defaultMax,
        runAt: opts.runAt ? opts.runAt.getTime() : now(),
        lastError: null,
        dedupeKey: opts.dedupeKey,
        seq: seq++,
      };
      records.push(record);
      void Promise.resolve().then(pump);
      return { id: record.id, enqueued: true };
    },

    process(name: string, handler: JobHandler, opts: ProcessOptions = {}) {
      if (processors.has(name)) throw new Error(`A processor for "${name}" is already registered`);
      processors.set(name, {
        handler,
        concurrency: Math.max(1, opts.concurrency ?? defaultConcurrency),
        running: 0,
      });
      if (started) pump();
    },

    async start() {
      started = true;
      pump();
    },

    async stop() {
      started = false;
      if (wake !== null) {
        timers.clearTimeout(wake);
        wake = null;
      }
      await Promise.all([...active]);
    },

    jobs: () =>
      records.map(r => ({
        id: r.id,
        name: r.name,
        payload: r.payload,
        status: r.status,
        attempts: r.attempts,
        maxAttempts: r.maxAttempts,
        runAt: r.runAt,
        lastError: r.lastError,
      })),

    idle() {
      return new Promise<void>(resolve => {
        idleWaiters.push(resolve);
        // Let any just-enqueued work reach the pump before deciding.
        void Promise.resolve().then(() => {
          pump();
          checkIdle();
        });
      });
    },

    poke: pump,
  };
}
