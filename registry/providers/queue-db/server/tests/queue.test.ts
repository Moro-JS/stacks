import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { createDb, eq } from '@stack/db';
import { jobs } from '@stack/db/schema/queue-db';
import { createDbQueue, type DbQueueOptions } from '../queue.js';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
const handle = createDb(url);
const { db } = handle;

type Queue = ReturnType<typeof createDbQueue>;
const queues: Queue[] = [];

function makeQueue(overrides: Partial<DbQueueOptions> = {}): Queue {
  const queue = createDbQueue({
    db,
    pollIntervalMs: 20,
    idlePollIntervalMs: 30,
    leaseMs: 5000,
    allowShortLease: true,
    backoffMs: 40,
    ...overrides,
  });
  queues.push(queue);
  return queue;
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(15);
  }
  throw new Error('Timed out waiting for condition');
}

async function row(id: string) {
  const rows = await db.select().from(jobs).where(eq(jobs.id, id));
  return rows[0];
}

beforeAll(async () => {
  await db.select().from(jobs).limit(1);
});

afterAll(() => handle.close());

beforeEach(async () => {
  await db.delete(jobs);
});

afterEach(async () => {
  await Promise.all(queues.splice(0).map(q => q.stop()));
});

describe('processing', () => {
  test('a job is processed once and marked done', async () => {
    const queue = makeQueue();
    const seen: unknown[] = [];
    queue.process('t.one', job => {
      seen.push(job.payload);
    });
    const { id, enqueued } = await queue.enqueue('t.one', { n: 1 });
    expect(enqueued).toBe(true);
    await queue.start();
    await waitFor(async () => (await row(id!))?.status === 'done');
    await sleep(100);
    expect(seen).toHaveLength(1);
    const finished = await row(id!);
    expect(finished?.attempts).toBe(1);
    expect(finished?.finishedAt).toBeInstanceOf(Date);
    expect(finished?.lockedBy).toBeNull();
  });

  test('the payload and attempt number reach the handler intact', async () => {
    const queue = makeQueue();
    const payload = { a: [1, 2, { b: null }], s: 'x', t: true };
    let received: { payload: unknown; attempt: number; name: string; id: string } | undefined;
    queue.process('t.payload', job => {
      received = job;
    });
    const { id } = await queue.enqueue('t.payload', payload);
    await queue.start();
    await waitFor(() => received !== undefined);
    expect(received?.payload).toEqual(payload);
    expect(received?.attempt).toBe(1);
    expect(received?.name).toBe('t.payload');
    expect(received?.id).toBe(id);
  });

  test('a job with a future runAt is not run early', async () => {
    const queue = makeQueue();
    let ranAt = 0;
    queue.process('t.later', () => {
      ranAt = Date.now();
    });
    const runAt = new Date(Date.now() + 500);
    await queue.enqueue('t.later', {}, { runAt });
    await queue.start();
    await sleep(250);
    expect(ranAt).toBe(0);
    await waitFor(() => ranAt > 0);
    expect(ranAt).toBeGreaterThanOrEqual(runAt.getTime() - 5);
  });

  test('a name with no handler on this instance stays pending', async () => {
    const queue = makeQueue();
    queue.process('t.mine', () => {});
    const { id } = await queue.enqueue('t.other', {});
    await queue.start();
    await sleep(250);
    const untouched = await row(id!);
    expect(untouched?.status).toBe('pending');
    expect(untouched?.attempts).toBe(0);
  });

  test('registering a name twice throws', () => {
    const queue = makeQueue();
    queue.process('t.dup', () => {});
    expect(() => queue.process('t.dup', () => {})).toThrow(/already registered/);
  });
});

describe('failures', () => {
  test('a failing handler is retried with backoff and ends failed with lastError', async () => {
    const queue = makeQueue({ backoffMs: 60 });
    const calls: number[] = [];
    const attempts: number[] = [];
    queue.process('t.fail', job => {
      calls.push(Date.now());
      attempts.push(job.attempt);
      throw new Error('boom');
    });
    const { id } = await queue.enqueue('t.fail', {}, { maxAttempts: 3 });
    await queue.start();
    await waitFor(async () => (await row(id!))?.status === 'failed');
    await sleep(150);
    expect(attempts).toEqual([1, 2, 3]);
    // First retry waits one backoff, the second twice that.
    expect(calls[1]! - calls[0]!).toBeGreaterThanOrEqual(55);
    expect(calls[2]! - calls[1]!).toBeGreaterThanOrEqual(115);
    const failed = await row(id!);
    expect(failed?.attempts).toBe(3);
    expect(failed?.lastError).toContain('boom');
    expect(failed?.finishedAt).toBeInstanceOf(Date);
  });

  test('a job that fails once then succeeds ends done', async () => {
    const queue = makeQueue();
    let calls = 0;
    queue.process('t.flaky', () => {
      calls++;
      if (calls === 1) throw new Error('first time');
    });
    const { id } = await queue.enqueue('t.flaky', {});
    await queue.start();
    await waitFor(async () => (await row(id!))?.status === 'done');
    expect(calls).toBe(2);
    expect((await row(id!))?.lastError).toContain('first time');
  });
});

describe('enqueue', () => {
  test('a dedupeKey enqueues once', async () => {
    const queue = makeQueue();
    const first = await queue.enqueue('t.dedupe', { n: 1 }, { dedupeKey: 'k1' });
    const second = await queue.enqueue('t.dedupe', { n: 2 }, { dedupeKey: 'k1' });
    const other = await queue.enqueue('t.dedupe', { n: 3 }, { dedupeKey: 'k2' });
    expect(first.enqueued).toBe(true);
    expect(second).toEqual({ id: null, enqueued: false });
    expect(other.enqueued).toBe(true);
    expect(await db.select().from(jobs)).toHaveLength(2);
  });

  test('a dedupeKey enqueued inside a transaction does not abort it', async () => {
    const queue = makeQueue();
    await queue.enqueue('t.dedupe', {}, { dedupeKey: 'k' });
    await db.transaction(async tx => {
      const again = await queue.enqueue('t.dedupe', {}, { dedupeKey: 'k', tx });
      expect(again.enqueued).toBe(false);
      await queue.enqueue('t.dedupe', {}, { dedupeKey: 'k2', tx });
    });
    expect(await db.select().from(jobs)).toHaveLength(2);
  });

  test('enqueue in a rolled-back transaction leaves no job', async () => {
    const queue = makeQueue();
    await expect(
      db.transaction(async tx => {
        await queue.enqueue('t.tx', {}, { tx });
        throw new Error('rollback');
      })
    ).rejects.toThrow('rollback');
    expect(await db.select().from(jobs)).toHaveLength(0);
  });

  test('enqueue in a committed transaction runs', async () => {
    const queue = makeQueue();
    let ran = 0;
    queue.process('t.tx', () => {
      ran++;
    });
    await db.transaction(async tx => {
      await queue.enqueue('t.tx', {}, { tx });
    });
    await queue.start();
    await waitFor(() => ran === 1);
  });
});

describe('several workers', () => {
  test('two instances on one table handle 200 jobs exactly once each', async () => {
    const counts = new Map<number, number>();
    const record = (job: { payload: unknown }) => {
      const n = (job.payload as { n: number }).n;
      counts.set(n, (counts.get(n) ?? 0) + 1);
    };
    const a = makeQueue({ workerId: 'worker-a' });
    const b = makeQueue({ workerId: 'worker-b' });
    a.process('t.bulk', record);
    b.process('t.bulk', record);
    for (let n = 0; n < 200; n++) await a.enqueue('t.bulk', { n });
    await Promise.all([a.start(), b.start()]);
    await waitFor(async () => {
      const done = await db.select({ id: jobs.id }).from(jobs).where(eq(jobs.status, 'done'));
      return done.length === 200;
    }, 30_000);
    await sleep(100);
    expect(counts.size).toBe(200);
    expect([...counts.values()].every(c => c === 1)).toBe(true);
    const workers = new Set((await db.select().from(jobs)).map(r => r.attempts));
    expect([...workers]).toEqual([1]);
  });

  test('a job claimed by an abandoned instance is reaped and run by another', async () => {
    let release: () => void = () => {};
    const stuck = new Promise<void>(resolve => {
      release = resolve;
    });
    const { id } = await makeQueue().enqueue('t.lease', { n: 1 });
    // A frozen clock means A's lease is never extended past its first window, as if A had died.
    const frozen = new Date();
    const abandoned = makeQueue({ workerId: 'abandoned', leaseMs: 300, now: () => frozen });
    // One slot, held by the stuck handler: the abandoned instance cannot claim the job again.
    abandoned.process('t.lease', () => stuck, { concurrency: 1 });
    await abandoned.start();
    await waitFor(async () => (await row(id!))?.lockedBy === 'abandoned');

    try {
      const rescuer = makeQueue({ workerId: 'rescuer' });
      const ran: number[] = [];
      rescuer.process('t.lease', job => {
        ran.push(job.attempt);
      });
      await rescuer.start();
      await waitFor(async () => (await row(id!))?.status === 'done');
      expect(ran).toEqual([2]);

      // The abandoned instance finishing late must not overwrite the rescuer's result.
      release();
      await sleep(100);
      const final = await row(id!);
      expect(final?.status).toBe('done');
      expect(final?.attempts).toBe(2);
    } finally {
      release();
    }
  });

  test('a heartbeat keeps a long job from being reaped', async () => {
    const slow = makeQueue({ workerId: 'slow', leaseMs: 200 });
    const other = makeQueue({ workerId: 'other', leaseMs: 200 });
    const runs: string[] = [];
    slow.process('t.long', async () => {
      runs.push('slow');
      await sleep(700);
    });
    other.process('t.long', () => {
      runs.push('other');
    });
    const { id } = await slow.enqueue('t.long', {});
    await slow.start();
    await waitFor(() => runs.length === 1);
    await other.start();
    await waitFor(async () => (await row(id!))?.status === 'done');
    expect(runs).toEqual(['slow']);
  });
});

describe('concurrency and shutdown', () => {
  test('concurrency: 2 never runs more than two at once', async () => {
    const queue = makeQueue();
    let running = 0;
    let max = 0;
    let finished = 0;
    queue.process(
      't.conc',
      async () => {
        running++;
        max = Math.max(max, running);
        await sleep(40);
        running--;
        finished++;
      },
      { concurrency: 2 }
    );
    for (let n = 0; n < 10; n++) await queue.enqueue('t.conc', { n });
    await queue.start();
    await waitFor(() => finished === 10);
    expect(max).toBe(2);
  });

  test('stop() waits for an in-flight handler', async () => {
    const queue = makeQueue();
    let started = false;
    let finished = false;
    queue.process('t.stop', async () => {
      started = true;
      await sleep(300);
      finished = true;
    });
    const { id } = await queue.enqueue('t.stop', {});
    await queue.start();
    await waitFor(() => started);
    await queue.stop();
    expect(finished).toBe(true);
    expect((await row(id!))?.status).toBe('done');
  });

  test('stop() claims nothing further', async () => {
    const queue = makeQueue();
    queue.process('t.after', () => {});
    await queue.start();
    await queue.stop();
    const { id } = await queue.enqueue('t.after', {});
    await sleep(150);
    expect((await row(id!))?.status).toBe('pending');
  });
});

describe('late settles', () => {
  test('a late failure from an old attempt does not overwrite the newer attempt', async () => {
    const queue = makeQueue({ workerId: 'same', leaseMs: 300 });
    const gates: Array<{ release: () => void; fail: () => void }> = [];
    let calls = 0;
    queue.process(
      't.late',
      () => {
        calls++;
        return new Promise<void>((resolve, reject) => {
          gates.push({ release: resolve, fail: () => reject(new Error('late failure')) });
        });
      },
      { concurrency: 2 }
    );
    const { id } = await queue.enqueue('t.late', {});
    await queue.start();
    await waitFor(() => calls === 1);

    // The first attempt's lease lapses (as after a long pause) and the same worker re-claims.
    await db
      .update(jobs)
      .set({ lockedUntil: new Date(Date.now() - 1000) })
      .where(eq(jobs.id, id!));
    await waitFor(() => calls === 2);
    expect((await row(id!))?.attempts).toBe(2);

    // Attempt 1 fails late: the job must stay with attempt 2.
    gates[0]!.fail();
    await sleep(150);
    const during = await row(id!);
    expect(during?.status).toBe('active');
    expect(during?.attempts).toBe(2);

    // Attempt 2's heartbeat is still alive: the job outlives several lease windows.
    await sleep(700);
    expect((await row(id!))?.status).toBe('active');
    expect(calls).toBe(2);

    gates[1]!.release();
    await waitFor(async () => (await row(id!))?.status === 'done');
    await sleep(200);
    expect(calls).toBe(2);
    expect((await row(id!))?.attempts).toBe(2);
  });
});

describe('clock', () => {
  test('a pod clock an hour ahead does not change claiming or leases', async () => {
    const real = Date.now();
    const queue = makeQueue({ leaseMs: 5000 });
    let during: Date | null = null;
    queue.process('t.skew', async job => {
      during = (await row(job.id))?.lockedUntil ?? null;
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(real + 3_600_000);
    try {
      const { id } = await queue.enqueue('t.skew', {});
      await queue.start();
      await waitFor(async () => (await row(id!))?.status === 'done');
    } finally {
      vi.useRealTimers();
    }
    expect(during).not.toBeNull();
    expect(Math.abs(during!.getTime() - (real + 5000))).toBeLessThan(3000);
  });
});

describe('options and logging', () => {
  test('rejects malformed options', () => {
    const bad = (o: Partial<DbQueueOptions>) => () => createDbQueue({ db, ...o });
    expect(bad({ leaseMs: NaN })).toThrow(/leaseMs/);
    expect(bad({ pollIntervalMs: 0 })).toThrow(/pollIntervalMs/);
    expect(bad({ idlePollIntervalMs: -5 })).toThrow(/idlePollIntervalMs/);
    expect(bad({ backoffMs: Infinity })).toThrow(/backoffMs/);
    expect(bad({ batchSize: 1.5 })).toThrow(/batchSize/);
    expect(bad({ leaseMs: 1000 })).toThrow(/at least 5000/);
    expect(bad({ leaseMs: 1000, allowShortLease: true })).not.toThrow();
    const queue = createDbQueue({ db });
    expect(() => queue.process('t.x', () => {}, { concurrency: 0 })).toThrow(/concurrency/);
    expect(() => queue.process('t.y', () => {}, { concurrency: 1.5 })).toThrow(/concurrency/);
  });

  test('database errors in the poll loop are logged, once per interval', async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const broken = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'update' || prop === 'transaction' || prop === 'select') {
          return () => {
            throw new Error('database is down');
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const queue = createDbQueue({
      db: broken,
      log,
      pollIntervalMs: 10,
      idlePollIntervalMs: 10,
      workerId: 'w-log',
    });
    queues.push(queue);
    queue.process('t.log', () => {});
    await queue.start();
    await waitFor(() => log.error.mock.calls.length > 0);
    await sleep(150);
    expect(log.error.mock.calls.length).toBeLessThanOrEqual(2);
    expect(JSON.stringify(log.error.mock.calls[0])).toContain('w-log');
    expect(JSON.stringify(log.error.mock.calls[0])).toContain('database is down');
  });
});

describe('lastError', () => {
  test('is truncated and stripped of NUL characters, and the job still settles', async () => {
    const queue = makeQueue();
    queue.process('t.big', () => {
      throw new Error(`bad\0value ${'x'.repeat(100_000)}`);
    });
    const { id } = await queue.enqueue('t.big', {}, { maxAttempts: 1 });
    await queue.start();
    await waitFor(async () => (await row(id!))?.status === 'failed', 5000);
    const failed = await row(id!);
    expect(failed?.lastError).toBeTypeOf('string');
    expect(failed!.lastError!.length).toBeLessThanOrEqual(4000);
    expect(failed!.lastError).not.toContain('\0');
    expect(failed!.lastError).toContain('bad');
  });
});

describe('purge', () => {
  const hours = (h: number) => new Date(Date.now() - h * 3_600_000);

  async function insert(status: 'done' | 'failed' | 'pending' | 'active', finishedAt: Date | null) {
    const id = `p-${Math.random().toString(36).slice(2)}`;
    await db
      .insert(jobs)
      .values({ id, name: 't.purge', payload: {}, status, runAt: hours(100), finishedAt });
    return id;
  }

  test('removes old done and failed jobs and nothing else', async () => {
    const oldDone = await insert('done', hours(25));
    const freshDone = await insert('done', hours(1));
    const oldFailed = await insert('failed', hours(24 * 8));
    const freshFailed = await insert('failed', hours(24 * 2));
    const waiting = await insert('pending', null);
    const running = await insert('active', null);
    const queue = makeQueue();
    expect(await queue.purge()).toBe(2);
    const left = (await db.select().from(jobs)).map(r => r.id).sort();
    expect(left).toEqual([freshDone, freshFailed, waiting, running].sort());
    expect(left).not.toContain(oldDone);
    expect(left).not.toContain(oldFailed);
    expect(await queue.purge()).toBe(0);
  });

  test('loops over batches until nothing is left, and honours custom ages', async () => {
    for (let i = 0; i < 7; i++) await insert('done', hours(3));
    await insert('done', hours(0.01));
    const queue = makeQueue();
    expect(await queue.purge({ batchSize: 2, doneOlderThanMs: 3_600_000 })).toBe(7);
    expect(await db.select().from(jobs)).toHaveLength(1);
  });

  test('is a no-op on an empty table', async () => {
    expect(await makeQueue().purge()).toBe(0);
  });
});
