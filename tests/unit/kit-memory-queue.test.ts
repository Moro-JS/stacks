import { describe, test, expect } from '@jest/globals';
import { createManualTime, createMemoryQueue } from '../../src/kit/index.js';

const setup = (options: Parameters<typeof createMemoryQueue>[0] = {}) => {
  const time = createManualTime(1_000_000);
  const queue = createMemoryQueue({ now: time.now, timers: time.timers, ...options });
  return { time, queue };
};

describe('memory queue', () => {
  test('runs an enqueued job once started, with payload and attempt', async () => {
    const { queue } = setup();
    const seen: unknown[] = [];
    queue.process('t.echo', job => void seen.push(job));
    const result = await queue.enqueue('t.echo', { a: 1 });
    expect(result.enqueued).toBe(true);
    expect(typeof result.id).toBe('string');
    await queue.start();
    await queue.idle();
    expect(seen).toEqual([
      { id: result.id, name: 't.echo', payload: { a: 1 }, attempt: 1, maxAttempts: 5 },
    ]);
    expect(queue.jobs()[0].status).toBe('done');
    await queue.stop();
  });

  test('holds jobs until start() is called', async () => {
    const { queue } = setup();
    const seen: string[] = [];
    queue.process('t.a', () => void seen.push('ran'));
    await queue.enqueue('t.a', {});
    await queue.idle();
    expect(seen).toEqual([]);
    await queue.start();
    await queue.idle();
    expect(seen).toEqual(['ran']);
    await queue.stop();
  });

  test('a job with runAt in the future waits for the clock', async () => {
    const { queue, time } = setup();
    const seen: number[] = [];
    queue.process('t.later', () => void seen.push(time.now()));
    await queue.start();
    await queue.enqueue('t.later', {}, { runAt: new Date(time.now() + 60_000) });
    await time.advance(59_999);
    expect(seen).toEqual([]);
    await time.advance(1);
    expect(seen).toEqual([1_060_000]);
    await queue.stop();
  });

  test('retries with exponential backoff (10 s, 20 s, ...) and reports the attempt number', async () => {
    const { queue, time } = setup();
    const attempts: Array<[number, number]> = [];
    queue.process('t.flaky', job => {
      attempts.push([job.attempt, time.now()]);
      if (job.attempt < 3) throw new Error('nope');
    });
    await queue.start();
    await queue.enqueue('t.flaky', {});
    await time.advance(10_000);
    await time.advance(20_000);
    expect(attempts).toEqual([
      [1, 1_000_000],
      [2, 1_010_000],
      [3, 1_030_000],
    ]);
    expect(queue.jobs()[0].status).toBe('done');
    await queue.stop();
  });

  test('backoff doubles but is capped at one hour', async () => {
    const { queue, time } = setup();
    const times: number[] = [];
    queue.process('t.never', () => {
      times.push(time.now());
      throw new Error('always');
    });
    await queue.start();
    await queue.enqueue('t.never', {}, { maxAttempts: 12 });
    await time.advance(24 * 3_600_000);
    const gaps = times.slice(1).map((t, i) => t - times[i]);
    expect(gaps.slice(0, 3)).toEqual([10_000, 20_000, 40_000]);
    expect(Math.max(...gaps)).toBe(3_600_000);
    await queue.stop();
  });

  test('marks a job failed after maxAttempts and keeps the last error', async () => {
    const { queue, time } = setup({ backoffMs: () => 1 });
    let runs = 0;
    queue.process('t.bad', () => {
      runs++;
      throw new Error('boom');
    });
    await queue.start();
    await queue.enqueue('t.bad', {}, { maxAttempts: 3 });
    await time.advance(10);
    expect(runs).toBe(3);
    expect(queue.jobs()[0]).toMatchObject({ status: 'failed', attempts: 3, lastError: 'boom' });
    await queue.stop();
  });

  test('maxAttempts defaults to 5', async () => {
    const { queue, time } = setup({ backoffMs: () => 1 });
    let runs = 0;
    queue.process('t.bad', () => {
      runs++;
      throw new Error('boom');
    });
    await queue.start();
    await queue.enqueue('t.bad', {});
    await time.advance(100);
    expect(runs).toBe(5);
    await queue.stop();
  });

  test('dedupeKey makes a second enqueue a no-op', async () => {
    const { queue } = setup();
    const seen: unknown[] = [];
    queue.process('t.once', job => void seen.push(job.payload));
    const first = await queue.enqueue('t.once', 1, { dedupeKey: 'k' });
    const second = await queue.enqueue('t.once', 2, { dedupeKey: 'k' });
    expect(first.enqueued).toBe(true);
    expect(second).toEqual({ id: null, enqueued: false });
    await queue.start();
    await queue.idle();
    expect(seen).toEqual([1]);
    await queue.stop();
  });

  test('concurrency limits how many jobs of one name run at once', async () => {
    const { queue } = setup();
    let running = 0;
    let peak = 0;
    const gates: Array<() => void> = [];
    queue.process(
      't.slow',
      async () => {
        running++;
        peak = Math.max(peak, running);
        await new Promise<void>(resolve => gates.push(resolve));
        running--;
      },
      { concurrency: 2 }
    );
    await queue.start();
    for (let i = 0; i < 5; i++) await queue.enqueue('t.slow', i);
    await new Promise(resolve => setImmediate(resolve));
    expect(running).toBe(2);
    while (gates.length > 0 || running > 0) {
      gates.shift()?.();
      await new Promise(resolve => setImmediate(resolve));
    }
    expect(peak).toBe(2);
    expect(queue.jobs().every(j => j.status === 'done')).toBe(true);
    await queue.stop();
  });

  test('concurrency is per job name', async () => {
    const { queue } = setup();
    let running = 0;
    const gate = new Promise<void>(resolve => setTimeout(resolve, 20));
    for (const name of ['t.a', 't.b']) {
      queue.process(
        name,
        async () => {
          running++;
          await gate;
        },
        { concurrency: 1 }
      );
    }
    await queue.start();
    await queue.enqueue('t.a', {});
    await queue.enqueue('t.b', {});
    await new Promise(resolve => setImmediate(resolve));
    expect(running).toBe(2);
    await queue.stop();
  });

  test('stop() waits for running handlers and then stops claiming', async () => {
    const { queue } = setup();
    const log: string[] = [];
    queue.process('t.slow', async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
      log.push('finished');
    });
    queue.process('t.after', () => void log.push('after'));
    await queue.start();
    await queue.enqueue('t.slow', {});
    await new Promise(resolve => setImmediate(resolve));
    await queue.stop();
    expect(log).toEqual(['finished']);
    await queue.enqueue('t.after', {});
    await queue.idle();
    expect(log).toEqual(['finished']);
  });

  test('accepts and ignores tx; payloads round-trip through JSON', async () => {
    const { queue } = setup();
    const seen: unknown[] = [];
    queue.process('t.tx', job => void seen.push(job.payload));
    await queue.enqueue(
      't.tx',
      { when: new Date(0), skip: undefined },
      { tx: { fake: true } as never }
    );
    await queue.start();
    await queue.idle();
    expect(seen).toEqual([{ when: '1970-01-01T00:00:00.000Z' }]);
    await queue.stop();
  });

  test('runs due jobs oldest first, then in enqueue order', async () => {
    const { queue, time } = setup();
    const order: number[] = [];
    queue.process('t.order', job => void order.push(job.payload as number), { concurrency: 1 });
    await queue.enqueue('t.order', 2, { runAt: new Date(1_000_500) });
    await queue.enqueue('t.order', 1, { runAt: new Date(1_000_100) });
    await queue.enqueue('t.order', 3, { runAt: new Date(1_000_500) });
    await queue.start();
    await time.advance(1000);
    expect(order).toEqual([1, 2, 3]);
    await queue.stop();
  });

  test('registering two processors for one name is an error', () => {
    const { queue } = setup();
    queue.process('t.dup', () => undefined);
    expect(() => queue.process('t.dup', () => undefined)).toThrow('already registered');
  });
});
