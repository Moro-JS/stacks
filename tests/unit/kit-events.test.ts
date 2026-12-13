import { describe, test, expect, afterEach } from '@jest/globals';
import { z } from 'zod';
import {
  createManualTime,
  createMemoryQueue,
  createStack,
  defineModule,
  type CreateStackOptions,
  type EventsCapability,
  type ModuleContext,
  type QueueCapability,
  type Stack,
  type StackEvent,
} from '../../src/kit/index.js';

// Ports 36260-36279 belong to this file.
let nextPort = 36260;

const manifest = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  version: '1.0.0',
  kind: 'feature',
  description: 'test module',
  stacks: '^1.0.0',
  publisher: 'test',
  license: 'MIT',
  ...extra,
});

const mod = (
  name: string,
  extra: Record<string, unknown>,
  setup: (ctx: ModuleContext) => void | Promise<void>
) => defineModule({ manifest: manifest(name, extra), setup });

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const stacks: Stack[] = [];
afterEach(async () => {
  await Promise.all(stacks.splice(0).map(s => s.close()));
});

// One queue shared by an api stack and a worker stack, as a database-backed queue would be.
function rig() {
  const time = createManualTime(Date.parse('2026-03-01T00:00:00Z'));
  const memory = createMemoryQueue({ now: time.now, timers: time.timers });
  const enqueued: Array<{ name: string; options: unknown }> = [];
  const errors: string[] = [];
  const failEnqueue: Array<(name: string, payload: any) => boolean> = [];
  const shared: QueueCapability = {
    enqueue: (name, payload, options) => {
      enqueued.push({ name, options });
      if (failEnqueue.some(f => f(name, payload))) return Promise.reject(new Error('queue down'));
      return memory.enqueue(name, payload, options);
    },
    process: (...args) => memory.process(...args),
    start: () => memory.start(),
    stop: () => memory.stop(),
  };
  const queueModule = mod(
    'queue-shared',
    { kind: 'provider', slot: 'queue', provides: ['queue'] },
    ctx => ctx.provide('queue', shared)
  );

  async function start(
    process: 'api' | 'worker',
    modules: CreateStackOptions['modules'],
    listen = true
  ) {
    const stack = await createStack({
      process,
      modules: [queueModule, ...modules],
      db: { createDb: () => ({ db: {}, close() {} }), dialect: 'sqlite' },
      env: { DATABASE_URL: 'x' },
      logger: { ...quiet, error: (m: string) => void errors.push(m) },
      time,
    });
    stacks.push(stack);
    if (listen) await stack.listen(nextPort++);
    return stack;
  }
  return { time, memory, enqueued, failEnqueue, start, errors };
}

const subscriber = (
  name: string,
  event: string,
  handler: (e: StackEvent) => void | Promise<void>
) => mod(name, { server: { runs: ['worker'] } }, ctx => ctx.on(event, handler));

let emitter: EventsCapability;
const emitterModule = (extra: Record<string, unknown> = {}) =>
  mod('emitter', { server: { runs: ['api', 'worker'] }, ...extra }, ctx => {
    emitter = ctx.use('events');
  });

describe('events', () => {
  test('an api-process emit reaches a worker-process subscriber through the shared queue', async () => {
    const r = rig();
    const seen: StackEvent[] = [];
    await r.start('worker', [
      emitterModule(),
      subscriber('listener', 'emitter.thing', e => void seen.push(e)),
    ]);
    await r.start('api', [
      emitterModule(),
      subscriber('listener', 'emitter.thing', e => void seen.push(e)),
    ]);
    await emitter.emit(null, 'emitter.thing', { n: 1 });
    await r.memory.idle();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ name: 'emitter.thing', payload: { n: 1 }, attempt: 1 });
    expect(seen[0].deliveryId).toMatch(/^[^:]+:listener$/);
  });

  test('two subscribers each get exactly one delivery', async () => {
    const r = rig();
    const calls: string[] = [];
    const modules = [
      emitterModule(),
      subscriber('aaa', 'emitter.thing', () => void calls.push('aaa')),
      subscriber('bbb', 'emitter.thing', () => void calls.push('bbb')),
      subscriber('ccc', 'emitter.other', () => void calls.push('ccc')),
    ];
    await r.start('worker', modules);
    await r.start('api', modules);
    await emitter.emit(null, 'emitter.thing', {});
    await r.memory.idle();
    expect(calls.sort()).toEqual(['aaa', 'bbb']);
    const names = r.memory.jobs().map(j => j.name);
    expect(names.filter(n => n === 'stack.event')).toHaveLength(1);
    expect(names.filter(n => n === 'stack.deliver')).toHaveLength(2);
  });

  test('delivery jobs carry the dedupe key <event job id>:<module>', async () => {
    const r = rig();
    const modules = [emitterModule(), subscriber('aaa', 'emitter.thing', () => {})];
    await r.start('worker', modules);
    await r.start('api', modules);
    await emitter.emit(null, 'emitter.thing', {});
    await r.memory.idle();
    const eventJob = r.memory.jobs().find(j => j.name === 'stack.event')!;
    const deliver = r.enqueued.find(e => e.name === 'stack.deliver')!;
    expect((deliver.options as any).dedupeKey).toBe(`${eventJob.id}:aaa`);
  });

  test('a failing subscriber is retried alone; deliveryId is stable across retries', async () => {
    const r = rig();
    const good: StackEvent[] = [];
    const bad: StackEvent[] = [];
    const modules = [
      emitterModule(),
      subscriber('aaa-good', 'emitter.thing', e => void good.push(e)),
      subscriber('bbb-bad', 'emitter.thing', e => {
        bad.push(e);
        if (e.attempt < 3) throw new Error('not yet');
      }),
    ];
    await r.start('worker', modules);
    await r.start('api', modules);
    await emitter.emit(null, 'emitter.thing', { k: 'v' });
    await r.time.advance(0);
    expect(good).toHaveLength(1);
    expect(bad).toHaveLength(1);
    await r.time.advance(10_000);
    await r.time.advance(20_000);
    expect(bad.map(e => e.attempt)).toEqual([1, 2, 3]);
    expect(new Set(bad.map(e => e.deliveryId)).size).toBe(1);
    expect(bad[0].payload).toEqual({ k: 'v' });
    expect(good).toHaveLength(1); // never re-run
    expect(good[0].deliveryId).not.toBe(bad[0].deliveryId);
  });

  test('a fan-out that fails part way and is retried does not duplicate deliveries', async () => {
    const r = rig();
    const calls: string[] = [];
    const modules = [
      emitterModule(),
      subscriber('aaa', 'emitter.thing', () => void calls.push('aaa')),
      subscriber('bbb', 'emitter.thing', () => void calls.push('bbb')),
    ];
    await r.start('worker', modules);
    await r.start('api', modules);
    let failed = false;
    r.failEnqueue.push((name, p) => {
      if (name === 'stack.deliver' && p.module === 'bbb' && !failed) return (failed = true);
      return false;
    });
    await emitter.emit(null, 'emitter.thing', {});
    await r.time.advance(0);
    expect(calls).toEqual(['aaa']);
    await r.time.advance(10_000);
    expect(calls.sort()).toEqual(['aaa', 'bbb']);
  });

  test('a failed delivery is logged with the module, event, attempt and error text', async () => {
    const r = rig();
    const modules = [
      emitterModule(),
      subscriber('bbb-bad', 'emitter.thing', () => {
        throw new RangeError('handler blew up');
      }),
    ];
    await r.start('worker', modules);
    await r.start('api', modules);
    await emitter.emit(null, 'emitter.thing', {});
    await r.time.advance(0);
    const line = r.errors.find(e => e.includes('handler blew up'))!;
    expect(line).toContain('Module "bbb-bad" failed to handle event "emitter.thing"');
    expect(line).toContain('attempt 1');
    expect(line).toContain('RangeError: handler blew up');
  });

  test('an event with no subscribers completes quietly', async () => {
    const r = rig();
    await r.start('worker', [emitterModule()]);
    await r.start('api', [emitterModule()]);
    await emitter.emit(null, 'emitter.nobody', {});
    await r.memory.idle();
    expect(r.memory.jobs().map(j => [j.name, j.status])).toEqual([['stack.event', 'done']]);
  });

  test('the transaction is passed to the queue; null is omitted', async () => {
    const r = rig();
    await r.start('api', [emitterModule()]);
    const tx = { tx: true } as never;
    await emitter.emit(tx, 'emitter.a', {});
    await emitter.emit(null, 'emitter.b', {});
    expect((r.enqueued[0].options as any).tx).toBe(tx);
    expect(r.enqueued[1].options).toEqual({});
  });

  test('a module may subscribe to an event of any module, but only once per event', async () => {
    const r = rig();
    const twice = mod('twice', { server: { runs: ['worker'] } }, ctx => {
      ctx.on('x.y', () => {});
      ctx.on('x.y', () => {});
    });
    await expect(r.start('worker', [twice], false)).rejects.toThrow(
      'Module "twice" already subscribes to "x.y"'
    );
  });
});

describe('event payload validation', () => {
  const contract = {
    module: 'emitter',
    routes: {},
    events: { 'emitter.thing': z.object({ id: z.string(), count: z.number().int() }) },
  };
  const withContract = mod('emitter', { server: { runs: ['api', 'worker'] } }, ctx => {
    emitter = ctx.use('events');
    ctx.routes(contract, {});
  });

  test('an invalid payload is rejected at emit time and nothing is enqueued', async () => {
    const r = rig();
    await r.start('api', [withContract]);
    await expect(emitter.emit(null, 'emitter.thing', { id: 1 })).rejects.toThrow(
      'Event "emitter.thing" payload is invalid: id: Invalid input'
    );
    expect(r.enqueued).toEqual([]);
  });

  test('a valid payload is enqueued and delivered', async () => {
    const r = rig();
    const seen: unknown[] = [];
    const modules = [
      withContract,
      subscriber('listener', 'emitter.thing', e => void seen.push(e.payload)),
    ];
    await r.start('worker', modules);
    await r.start('api', modules);
    await emitter.emit(null, 'emitter.thing', { id: 'a', count: 2 });
    await r.memory.idle();
    expect(seen).toEqual([{ id: 'a', count: 2 }]);
  });

  test('validation applies in the worker process too, where routes are not mounted', async () => {
    const r = rig();
    await r.start('worker', [withContract]);
    await expect(emitter.emit(null, 'emitter.thing', {})).rejects.toThrow('payload is invalid');
  });

  test('events without a registered schema are not validated', async () => {
    const r = rig();
    await r.start('api', [withContract]);
    await expect(emitter.emit(null, 'emitter.unlisted', 'anything')).resolves.toBeUndefined();
  });
});
