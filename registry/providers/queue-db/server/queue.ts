import { hostname } from 'node:os';
import { randomBytes } from 'node:crypto';
import { newId } from '@morojs/stacks/kit';
import type {
  EnqueueOptions,
  JobHandler,
  ProcessOptions,
  QueueCapability,
} from '@morojs/stacks/kit';
import {
  and,
  affectedRows,
  asc,
  dbNow,
  dbTime,
  eq,
  inArray,
  insertIfAbsent,
  lt,
  lte,
  or,
  retryTransaction,
  sql,
  type Db,
} from '@stack/db';
import { jobs } from '@stack/db/schema/queue-db';

export interface QueueLog {
  info(message: string, ...meta: unknown[]): void;
  warn(message: string, ...meta: unknown[]): void;
  error(message: string, ...meta: unknown[]): void;
}

export interface DbQueueOptions {
  db: Db;
  workerId?: string;
  /** Delay between polls while work was found. Default 1000. */
  pollIntervalMs?: number;
  /** Delay between polls when the last poll found nothing. Default 5000. */
  idlePollIntervalMs?: number;
  /** How long a claim lasts without a heartbeat; at least 5000. Default 60000. */
  leaseMs?: number;
  /** First retry delay, doubling per attempt, capped at one hour. Default 10000. */
  backoffMs?: number;
  /** Most rows claimed per name in one claim. Default 10. */
  batchSize?: number;
  /** Lets tests use a lease shorter than 5000 ms. */
  allowShortLease?: boolean;
  /** Where errors and warnings go. Default: the console. */
  log?: QueueLog;
  /**
   * Replaces the database clock as the time source. Everything that compares against stored
   * times uses the database's own clock unless this is given, so pods with skewed clocks agree.
   */
  now?: () => Date;
}

export interface PurgeOptions {
  /** Delete `done` jobs finished more than this long ago. Default 24 hours. */
  doneOlderThanMs?: number;
  /** Delete `failed` jobs finished more than this long ago. Default 7 days. */
  failedOlderThanMs?: number;
  /** Rows deleted per statement. Default 1000. */
  batchSize?: number;
}

export type DbQueue = QueueCapability & {
  /** Deletes finished jobs past their retention; returns how many. */
  purge(options?: PurgeOptions): Promise<number>;
};

interface Registration {
  handler: JobHandler;
  concurrency: number;
  running: number;
}

interface InFlight {
  attempt: number;
}

const HOUR_MS = 3_600_000;
const MIN_LEASE_MS = 5000;
const MAX_ERROR_CHARS = 4000;
const LOG_INTERVAL_MS = 30_000;

function positive(name: string, value: number, integer = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`queue-db: ${name} must be a finite positive number, got ${String(value)}`);
  }
  if (integer && !Number.isInteger(value)) {
    throw new Error(`queue-db: ${name} must be a whole number, got ${String(value)}`);
  }
  return value;
}

/** Keeps the message useful and the statement valid: no NUL bytes, at most 4000 characters. */
function errorText(error: unknown): string {
  const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
  return text.replace(/\0/g, '').slice(0, MAX_ERROR_CHARS);
}

export function createDbQueue(options: DbQueueOptions): DbQueue {
  const { db } = options;
  const workerId = (
    options.workerId ?? `${hostname()}-${process.pid}-${randomBytes(3).toString('hex')}`
  ).slice(0, 64);
  const pollMs = positive('pollIntervalMs', options.pollIntervalMs ?? 1000);
  const idleMs = positive('idlePollIntervalMs', options.idlePollIntervalMs ?? 5000);
  const leaseMs = positive('leaseMs', options.leaseMs ?? 60_000);
  const backoffMs = positive('backoffMs', options.backoffMs ?? 10_000);
  const batchSize = positive('batchSize', options.batchSize ?? 10, true);
  if (leaseMs < MIN_LEASE_MS && options.allowShortLease !== true) {
    throw new Error(`queue-db: leaseMs must be at least ${MIN_LEASE_MS}, got ${leaseMs}`);
  }
  const heartbeatMs = Math.max(1, Math.floor(leaseMs / 3));
  const log: QueueLog = options.log ?? {
    info: (m, ...meta) => console.info(m, ...meta),
    warn: (m, ...meta) => console.warn(m, ...meta),
    error: (m, ...meta) => console.error(m, ...meta),
  };

  // A database outage repeats the same error every poll; report each kind once per interval.
  const lastLogged = new Map<string, { at: number; suppressed: number }>();
  function report(key: string, message: string, error: unknown, meta: object = {}): void {
    const entry = lastLogged.get(key) ?? { at: 0, suppressed: 0 };
    if (Date.now() - entry.at < LOG_INTERVAL_MS) {
      entry.suppressed++;
      lastLogged.set(key, entry);
      return;
    }
    const detail = error instanceof Error ? error.message : String(error);
    const cause = (error as { cause?: { message?: string } } | null)?.cause?.message;
    log.error(`[queue-db] ${message}`, {
      workerId,
      ...meta,
      error: cause ?? detail,
      suppressedSinceLast: entry.suppressed,
    });
    lastLogged.set(key, { at: Date.now(), suppressed: 0 });
  }

  const handlers = new Map<string, Registration>();
  // The newest claim per job id, for the heartbeat. `pending` holds every running handler.
  const inFlight = new Map<string, InFlight>();
  const pending = new Set<Promise<void>>();
  let started = false;
  let stopping = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let tick: Promise<void> | null = null;

  /** The one place the time source is chosen: the database clock unless a test replaced it. */
  const clock = (): typeof dbNow | Date => (options.now ? options.now() : dbNow);

  /** A time to add durations to: the replacement clock, else a reading from the database. */
  async function readNow(): Promise<Date | null> {
    if (options.now) return options.now();
    return dbTime(db);
  }

  const write = <T>(fn: Parameters<typeof retryTransaction<T>>[1]) =>
    retryTransaction(db, fn, { retries: 5 });

  /** Returns active rows whose lease ran out: failed when out of attempts, else pending. */
  async function reap(): Promise<void> {
    const expired = and(eq(jobs.status, 'active'), lt(jobs.lockedUntil, clock()));
    await write(tx =>
      tx
        .update(jobs)
        .set({
          status: 'failed',
          lockedUntil: null,
          lockedBy: null,
          lastError: 'lease expired on the last attempt',
          finishedAt: clock() as Date,
        })
        .where(and(expired, sql`${jobs.attempts} >= ${jobs.maxAttempts}`))
    );
    await write(tx =>
      tx.update(jobs).set({ status: 'pending', lockedUntil: null, lockedBy: null }).where(expired)
    );
  }

  /** A short transaction: lock candidate rows, mark them active, commit. */
  async function claim(name: string, limit: number) {
    return write(async tx => {
      const found = await tx
        .select({ job: jobs })
        .from(jobs)
        .where(and(eq(jobs.status, 'pending'), eq(jobs.name, name), lte(jobs.runAt, clock())))
        .orderBy(asc(jobs.runAt))
        .limit(limit)
        .for('update', { skipLocked: true });
      if (found.length === 0) return [];
      const rows = found.map(f => f.job);
      const at = options.now ? options.now() : await dbTime(tx);
      await tx
        .update(jobs)
        .set({
          status: 'active',
          lockedUntil: new Date(at.getTime() + leaseMs),
          lockedBy: workerId,
          attempts: sql`${jobs.attempts} + 1`,
        })
        .where(
          inArray(
            jobs.id,
            rows.map(r => r.id)
          )
        );
      return rows;
    });
  }

  /** Only the claim that is still current may settle a job: same worker, same attempt. */
  const mine = (id: string, attempt: number) =>
    and(
      eq(jobs.id, id),
      eq(jobs.status, 'active'),
      eq(jobs.lockedBy, workerId),
      eq(jobs.attempts, attempt)
    );

  type Update = Parameters<ReturnType<Db['update']>['set']>[0];

  async function settle(row: typeof jobs.$inferSelect, attempt: number, error?: unknown) {
    let values: Update;
    if (error === undefined) {
      values = {
        status: 'done',
        lockedUntil: null,
        lockedBy: null,
        finishedAt: clock() as Date,
      };
    } else if (attempt >= row.maxAttempts) {
      values = {
        status: 'failed',
        lockedUntil: null,
        lockedBy: null,
        lastError: errorText(error),
        finishedAt: clock() as Date,
      };
    } else {
      const at = await readNow();
      if (!at) return;
      values = {
        status: 'pending',
        lockedUntil: null,
        lockedBy: null,
        lastError: errorText(error),
        runAt: new Date(at.getTime() + Math.min(backoffMs * 2 ** (attempt - 1), HOUR_MS)),
      };
    }
    const apply = (set: Update) =>
      write(tx => tx.update(jobs).set(set).where(mine(row.id, attempt)));
    try {
      await apply(values);
    } catch (first) {
      report('settle', 'settling a job failed; retrying without lastError', first, {
        jobId: row.id,
        name: row.name,
        attempt,
      });
      const { lastError: _dropped, ...rest } = values as Record<string, unknown>;
      try {
        await apply(rest as Update);
      } catch (second) {
        // The lease will expire and the reaper returns the job; say so rather than stay silent.
        report('settle-final', 'settling a job failed twice; it will be reaped', second, {
          jobId: row.id,
          name: row.name,
          attempt,
        });
      }
    }
  }

  function run(row: typeof jobs.$inferSelect, registration: Registration): void {
    const attempt = row.attempts + 1;
    const entry: InFlight = { attempt };
    registration.running++;
    inFlight.set(row.id, entry);
    const done = (async () => {
      let failure: unknown;
      try {
        await registration.handler({
          id: row.id,
          name: row.name,
          payload: row.payload,
          attempt,
          maxAttempts: row.maxAttempts,
        });
      } catch (error) {
        failure = error ?? new Error('Job failed');
      }
      try {
        await settle(row, attempt, failure);
      } finally {
        registration.running--;
        // A newer attempt of the same job may have replaced this entry; leave it alone.
        if (inFlight.get(row.id) === entry) inFlight.delete(row.id);
        wake();
      }
    })().finally(() => pending.delete(done));
    pending.add(done);
  }

  async function poll(): Promise<number> {
    try {
      await reap();
    } catch (error) {
      report('reap', 'reaping expired leases failed', error);
    }
    let claimed = 0;
    for (const [name, registration] of handlers) {
      const free = registration.concurrency - registration.running;
      if (free <= 0 || stopping) continue;
      const rows = await claim(name, Math.min(batchSize, free));
      for (const row of rows) run(row, registration);
      claimed += rows.length;
    }
    return claimed;
  }

  function schedule(delay: number): void {
    if (!started || stopping) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      tick = poll().then(
        n => {
          tick = null;
          schedule(n > 0 ? pollMs : idleMs);
        },
        error => {
          report('poll', 'polling for jobs failed; will retry', error);
          tick = null;
          schedule(idleMs);
        }
      );
    }, delay);
  }

  /** A finished handler frees capacity, so look for more work now rather than at the next poll. */
  function wake(): void {
    if (started && !stopping && !tick) schedule(0);
  }

  async function extendLeases(): Promise<void> {
    const claims = [...inFlight].map(([id, e]) => ({ id, attempt: e.attempt }));
    if (claims.length === 0) return;
    const at = await readNow();
    if (!at) return;
    const until = new Date(at.getTime() + leaseMs);
    await write(tx =>
      tx
        .update(jobs)
        .set({ lockedUntil: until })
        .where(
          and(
            eq(jobs.status, 'active'),
            eq(jobs.lockedBy, workerId),
            or(...claims.map(c => and(eq(jobs.id, c.id), eq(jobs.attempts, c.attempt))))
          )
        )
    );
  }

  return {
    async enqueue(name, payload, opts: EnqueueOptions = {}) {
      const target = opts.tx ?? db;
      const id = newId();
      const values = {
        id,
        name,
        payload,
        maxAttempts: opts.maxAttempts ?? 5,
        // Defaults to the database's "now" (an SQL expression), not this pod's clock.
        runAt: (opts.runAt ?? clock()) as Date,
        dedupeKey: opts.dedupeKey ?? null,
      };
      if (opts.dedupeKey === undefined) {
        await target.insert(jobs).values(values);
        return { id, enqueued: true };
      }
      const inserted = await insertIfAbsent(target, jobs, values);
      return inserted ? { id, enqueued: true } : { id: null, enqueued: false };
    },

    process(name: string, handler: JobHandler, opts: ProcessOptions = {}) {
      if (handlers.has(name)) throw new Error(`A handler for "${name}" is already registered`);
      const concurrency = positive('concurrency', opts.concurrency ?? 5, true);
      handlers.set(name, { handler, concurrency, running: 0 });
    },

    async start() {
      if (started) return;
      started = true;
      stopping = false;
      heartbeat = setInterval(() => {
        extendLeases().catch(error => {
          report('heartbeat', 'extending job leases failed', error, { jobs: inFlight.size });
        });
      }, heartbeatMs);
      schedule(0);
    },

    async stop() {
      if (!started) return;
      stopping = true;
      if (timer) clearTimeout(timer);
      timer = null;
      await tick?.catch(() => {});
      // Heartbeats keep running until the handlers finish so their leases hold.
      while (pending.size > 0) await Promise.all([...pending]);
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = null;
      started = false;
    },

    async purge(opts: PurgeOptions = {}) {
      const doneMs = positive('doneOlderThanMs', opts.doneOlderThanMs ?? 24 * HOUR_MS);
      const failedMs = positive('failedOlderThanMs', opts.failedOlderThanMs ?? 7 * 24 * HOUR_MS);
      const batch = positive('batchSize', opts.batchSize ?? 1000, true);
      const at = await readNow();
      if (!at) return 0;
      let total = 0;
      for (const [status, ms] of [
        ['done', doneMs],
        ['failed', failedMs],
      ] as const) {
        const cutoff = new Date(at.getTime() - ms);
        for (;;) {
          const old = await db
            .select({ id: jobs.id })
            .from(jobs)
            .where(and(eq(jobs.status, status), lt(jobs.finishedAt, cutoff)))
            .limit(batch);
          if (old.length === 0) break;
          const removed = await write(tx =>
            tx.delete(jobs).where(
              and(
                eq(jobs.status, status),
                inArray(
                  jobs.id,
                  old.map(r => r.id)
                )
              )
            )
          );
          total += affectedRows(removed);
          if (old.length < batch) break;
        }
      }
      return total;
    },
  };
}
