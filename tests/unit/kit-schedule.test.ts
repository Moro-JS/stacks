import { describe, test, expect } from '@jest/globals';
import {
  createStack,
  defineModule,
  createManualTime,
  createMemoryQueue,
  createScheduler,
  dueTick,
  parseSchedule,
} from '../../src/kit/index.js';

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const at = (iso: string) => new Date(iso);
const tick = (spec: { every: string } | { cron: string }, now: string) =>
  dueTick(parseSchedule(spec), at(now)).toISOString();

describe('parseSchedule: intervals', () => {
  test.each([
    ['30s', 30_000],
    ['5m', 300_000],
    ['1h', 3_600_000],
    ['1d', 86_400_000],
    ['90m', 5_400_000],
  ])('%s', (every, ms) => {
    expect(parseSchedule({ every })).toMatchObject({ kind: 'every', ms });
  });

  test.each(['', '5', 'm', '5x', '0s', '-5m', '1.5h', '5 m', 'every 5m'])('rejects %p', every => {
    expect(() => parseSchedule({ every })).toThrow('Invalid schedule interval');
  });

  test('needs exactly one of every or cron', () => {
    expect(() => parseSchedule({} as never)).toThrow('either');
    expect(() => parseSchedule({ every: '5m', cron: '* * * * *' } as never)).toThrow('either');
  });
});

describe('parseSchedule: cron', () => {
  test.each([
    '* * * * *',
    '*/15 * * * *',
    '0 0 1 * *',
    '0 9-17 * * 1-5',
    '0,30 8,20 * * *',
    '5-30/5 * * * *',
    '0 0 * * 7',
    '0 0 29 2 *',
  ])('accepts %p', cron => {
    expect(parseSchedule({ cron }).kind).toBe('cron');
  });

  test.each([
    ['* * * *', 'five fields'],
    ['* * * * * *', 'five fields'],
    ['60 * * * *', 'between 0 and 59'],
    ['* 24 * * *', 'between 0 and 23'],
    ['* * 0 * *', 'between 1 and 31'],
    ['* * * 13 *', 'between 1 and 12'],
    ['* * * * 8', 'between 0 and 7'],
    ['*/0 * * * *', 'step'],
    ['30-10 * * * *', 'range start'],
    ['a * * * *', 'expected'],
    ['1,,2 * * * *', 'expected'],
    ['0 0 31 2 *', 'never matches'],
  ])('rejects %p (%s)', (cron, why) => {
    expect(() => parseSchedule({ cron })).toThrow(why);
  });
});

describe('dueTick', () => {
  test('intervals are aligned to the epoch, so every worker agrees', () => {
    expect(tick({ every: '5m' }, '2026-03-01T10:07:41Z')).toBe('2026-03-01T10:05:00.000Z');
    expect(tick({ every: '5m' }, '2026-03-01T10:05:00Z')).toBe('2026-03-01T10:05:00.000Z');
    expect(tick({ every: '30s' }, '2026-03-01T10:07:41.500Z')).toBe('2026-03-01T10:07:30.000Z');
    expect(tick({ every: '1h' }, '2026-03-01T10:59:59Z')).toBe('2026-03-01T10:00:00.000Z');
    expect(tick({ every: '1d' }, '2026-03-01T23:59:59Z')).toBe('2026-03-01T00:00:00.000Z');
  });

  test('interval ticks cross hour and day boundaries in UTC', () => {
    expect(tick({ every: '1h' }, '2026-03-01T00:00:00Z')).toBe('2026-03-01T00:00:00.000Z');
    expect(tick({ every: '1h' }, '2026-02-28T23:59:59Z')).toBe('2026-02-28T23:00:00.000Z');
    expect(tick({ every: '1d' }, '2026-03-01T00:00:00Z')).toBe('2026-03-01T00:00:00.000Z');
    expect(tick({ every: '1d' }, '2026-02-28T23:59:59Z')).toBe('2026-02-28T00:00:00.000Z');
  });

  test('cron every minute and every 15 minutes', () => {
    expect(tick({ cron: '* * * * *' }, '2026-03-01T10:07:41Z')).toBe('2026-03-01T10:07:00.000Z');
    expect(tick({ cron: '*/15 * * * *' }, '2026-03-01T10:44:59Z')).toBe('2026-03-01T10:30:00.000Z');
    expect(tick({ cron: '*/15 * * * *' }, '2026-03-01T10:45:00Z')).toBe('2026-03-01T10:45:00.000Z');
  });

  test('cron crosses the hour boundary backwards', () => {
    expect(tick({ cron: '30 * * * *' }, '2026-03-01T11:10:00Z')).toBe('2026-03-01T10:30:00.000Z');
  });

  test('cron crosses the day boundary backwards', () => {
    expect(tick({ cron: '45 23 * * *' }, '2026-03-02T00:10:00Z')).toBe('2026-03-01T23:45:00.000Z');
    expect(tick({ cron: '0 0 * * *' }, '2026-03-01T23:59:00Z')).toBe('2026-03-01T00:00:00.000Z');
  });

  test('monthly cron finds the first of this or the previous month', () => {
    expect(tick({ cron: '0 0 1 * *' }, '2026-03-15T12:00:00Z')).toBe('2026-03-01T00:00:00.000Z');
    expect(tick({ cron: '0 0 1 * *' }, '2026-03-01T00:00:30Z')).toBe('2026-03-01T00:00:00.000Z');
    expect(tick({ cron: '0 0 1 * *' }, '2026-01-01T00:00:00Z')).toBe('2026-01-01T00:00:00.000Z');
    expect(tick({ cron: '0 0 1 * *' }, '2025-12-31T23:59:00Z')).toBe('2025-12-01T00:00:00.000Z');
  });

  test('cron crosses the year boundary backwards', () => {
    expect(tick({ cron: '0 0 31 12 *' }, '2026-01-05T00:00:00Z')).toBe('2025-12-31T00:00:00.000Z');
  });

  test('weekday ranges skip the weekend (2026-03-01 is a Sunday)', () => {
    expect(tick({ cron: '0 9 * * 1-5' }, '2026-03-01T12:00:00Z')).toBe('2026-02-27T09:00:00.000Z');
    expect(tick({ cron: '0 9 * * 1-5' }, '2026-03-02T12:00:00Z')).toBe('2026-03-02T09:00:00.000Z');
  });

  test('7 and 0 both mean Sunday', () => {
    expect(tick({ cron: '0 0 * * 7' }, '2026-03-04T00:00:00Z')).toBe('2026-03-01T00:00:00.000Z');
    expect(tick({ cron: '0 0 * * 0' }, '2026-03-04T00:00:00Z')).toBe('2026-03-01T00:00:00.000Z');
  });

  test('day-of-month and weekday together match either', () => {
    // the 13th, or any Friday
    expect(tick({ cron: '0 0 13 * 5' }, '2026-03-12T00:00:00Z')).toBe('2026-03-06T00:00:00.000Z');
    expect(tick({ cron: '0 0 13 * 5' }, '2026-03-14T00:00:00Z')).toBe('2026-03-13T00:00:00.000Z');
  });

  test('a leap day is found', () => {
    expect(tick({ cron: '0 0 29 2 *' }, '2026-03-01T00:00:00Z')).toBe('2024-02-29T00:00:00.000Z');
  });
});

describe('scheduler', () => {
  const start = Date.parse('2026-03-01T10:00:10Z');

  function rig(n: number) {
    const time = createManualTime(start);
    const queue = createMemoryQueue({ now: time.now, timers: time.timers });
    const runs: string[] = [];
    queue.process('t.sync', job => void runs.push((job.payload as { tick: string }).tick));
    const tickers = Array.from({ length: n }, () => {
      const s = createScheduler({
        queue,
        now: time.now,
        timers: time.timers,
        log: quiet,
        pollMs: 1000,
      });
      s.add('t.sync', parseSchedule({ every: '1m' }));
      return s;
    });
    return { time, queue, runs, tickers };
  }

  test('a worker started just after a tick enqueues the tick it may have missed', async () => {
    const { time, queue, runs, tickers } = rig(1);
    await queue.start();
    tickers[0].start();
    await time.advance(30_000);
    expect(runs).toEqual(['2026-03-01T10:00:00.000Z']);
    tickers[0].stop();
    await queue.stop();
  });

  test('enqueues each new tick once, with the tick time as payload', async () => {
    const { time, queue, runs, tickers } = rig(1);
    await queue.start();
    tickers[0].start();
    await time.advance(3 * 60_000);
    expect(runs).toEqual([
      '2026-03-01T10:00:00.000Z',
      '2026-03-01T10:01:00.000Z',
      '2026-03-01T10:02:00.000Z',
      '2026-03-01T10:03:00.000Z',
    ]);
    tickers[0].stop();
    await queue.stop();
  });

  test('two tickers started together run the schedule once per tick, catch-up included', async () => {
    const { time, queue, runs, tickers } = rig(2);
    await queue.start();
    tickers.forEach(t => t.start());
    await time.advance(2 * 60_000);
    expect(runs).toEqual([
      '2026-03-01T10:00:00.000Z',
      '2026-03-01T10:01:00.000Z',
      '2026-03-01T10:02:00.000Z',
    ]);
    expect(queue.jobs().filter(j => j.name === 't.sync')).toHaveLength(3);
    tickers.forEach(t => t.stop());
    await queue.stop();
  });

  test('a worker that starts after another already ran the tick does not run it again', async () => {
    const { time, queue, runs, tickers } = rig(2);
    await queue.start();
    tickers[0].start();
    await time.advance(20_000);
    tickers[1].start();
    await time.advance(20_000);
    expect(runs).toEqual(['2026-03-01T10:00:00.000Z']);
    tickers.forEach(t => t.stop());
    await queue.stop();
  });

  test('a tick older than the catch-up window is skipped', async () => {
    const time = createManualTime(Date.parse('2026-03-15T12:00:00Z'));
    const queue = createMemoryQueue({ now: time.now, timers: time.timers });
    const make = (catchUpMs?: number) => {
      const s = createScheduler({
        queue,
        now: time.now,
        timers: time.timers,
        log: quiet,
        catchUpMs,
      });
      return s;
    };
    const monthly = make();
    monthly.add('t.monthly', parseSchedule({ cron: '0 0 1 * *' })); // due 14 days ago
    monthly.add('t.daily', parseSchedule({ cron: '0 0 * * *' })); // due 12 hours ago
    await monthly.poll();
    expect(queue.jobs().map(j => j.name)).toEqual(['t.daily']);

    const strict = make(5_000);
    strict.add('t.every', parseSchedule({ every: '1h' })); // due 0 s ago at 12:00:00
    await strict.poll();
    await time.advance(10_000);
    const late = make(5_000);
    late.add('t.late', parseSchedule({ every: '1h' })); // due 10 s ago
    await late.poll();
    expect(queue.jobs().map(j => j.name)).toEqual(['t.daily', 't.every']);
  });

  test('a failed enqueue is retried on the next poll', async () => {
    const time = createManualTime(start);
    const queue = createMemoryQueue({ now: time.now, timers: time.timers });
    const real = queue.enqueue.bind(queue);
    let failures = 1;
    const flaky = {
      ...queue,
      enqueue: (...args: Parameters<typeof real>) => {
        if (failures-- > 0) return Promise.reject(new Error('db down'));
        return real(...args);
      },
    };
    const errors: string[] = [];
    const s = createScheduler({
      queue: flaky,
      now: time.now,
      timers: time.timers,
      log: { ...quiet, error: (m: string) => void errors.push(m) } as never,
    });
    s.add('t.sync', parseSchedule({ every: '1m' }));
    s.start();
    await time.advance(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('Error: db down');
    expect(queue.jobs()).toEqual([]);
    await time.advance(1000);
    expect(queue.jobs().map(j => j.name)).toEqual(['t.sync']);
    s.stop();
  });

  test('registering a name twice is an error', () => {
    const { tickers } = rig(1);
    expect(() => tickers[0].add('t.sync', parseSchedule({ every: '1m' }))).toThrow('twice');
  });
});

describe('ctx.job in a worker stack', () => {
  const manifest = {
    name: 'billing',
    version: '1.0.0',
    kind: 'feature',
    description: 'test module',
    stacks: '^1.0.0',
    publisher: 'test',
    license: 'MIT',
  };

  // Ports 36290-36299 belong to the stack tests in this file.
  test('runs the handler on every tick, and not in the api process', async () => {
    const time = createManualTime(Date.parse('2026-03-01T10:00:10Z'));
    const queue = createMemoryQueue({ now: time.now, timers: time.timers });
    const ticks: string[] = [];
    const modules = [
      defineModule({
        manifest: {
          ...manifest,
          name: 'queue-x',
          kind: 'provider',
          slot: 'queue',
          provides: ['queue'],
        },
        setup: ctx => ctx.provide('queue', queue),
      }),
      defineModule({
        manifest,
        setup: ctx =>
          ctx.job(
            'billing.close',
            { every: '1m' },
            job => void ticks.push((job.payload as any).tick)
          ),
      }),
    ];
    const make = (process: 'api' | 'worker') =>
      createStack({
        process,
        modules,
        db: { createDb: () => ({ db: {}, close() {} }), dialect: 'sqlite' },
        env: { DATABASE_URL: 'x' },
        logger: quiet,
        time,
      });
    const api = await make('api');
    await api.listen(36290);
    await time.advance(120_000);
    expect(ticks).toEqual([]);
    const worker = await make('worker');
    await worker.listen(36291);
    await time.advance(120_000);
    expect(ticks).toEqual([
      '2026-03-01T10:02:00.000Z',
      '2026-03-01T10:03:00.000Z',
      '2026-03-01T10:04:00.000Z',
    ]);
    await worker.close();
    await api.close();
    await time.advance(120_000);
    expect(ticks).toHaveLength(3);
  });
});
