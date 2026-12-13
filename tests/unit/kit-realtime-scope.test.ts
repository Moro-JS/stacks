import { describe, test, expect, afterEach } from '@jest/globals';
import {
  createStack,
  defineModule,
  type ModuleContext,
  type RealtimeCapability,
  type Stack,
} from '../../src/kit/index.js';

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
const mod = (name: string, extra: Record<string, unknown>, setup: (ctx: ModuleContext) => void) =>
  defineModule({ manifest: manifest(name, extra), setup });

const stacks: Stack[] = [];
afterEach(async () => {
  await Promise.all(stacks.splice(0).map(s => s.close()));
});

describe('the realtime capability a module sees', () => {
  const calls: string[] = [];
  const real: RealtimeCapability = {
    publish: async (room, event) => void calls.push(`publish:${room}:${event}`),
    defineRoom: prefix => void calls.push(`define:${prefix}`),
  };
  const realtimeModule = mod(
    'realtime',
    { kind: 'provider', slot: 'realtime', provides: ['realtime'] },
    ctx => {
      ctx.provide('realtime', real);
    }
  );
  const boot = async (modules: ReturnType<typeof mod>[]) => {
    calls.length = 0;
    const stack = await createStack({
      process: 'api',
      modules,
      db: { createDb: () => ({ db: {}, close() {} }), dialect: 'sqlite' },
      env: { DATABASE_URL: 'x' },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    });
    stacks.push(stack);
  };

  test('a module may define rooms under its own name and publish anywhere', async () => {
    await boot([
      realtimeModule,
      mod('chat', { requires: ['realtime'] }, ctx => {
        const rt = ctx.use('realtime');
        rt.defineRoom('chat', () => true);
        void rt.publish('user:1', 'ping', {});
      }),
    ]);
    expect(calls).toEqual(['define:chat', 'publish:user:1:ping']);
  });

  test('maybe() gives the same scoped view', async () => {
    await expect(
      boot([
        realtimeModule,
        mod('chat', { optional: ['realtime'] }, ctx => {
          ctx.maybe('realtime')!.defineRoom('other', () => true);
        }),
      ])
    ).rejects.toThrow('Module "chat" room prefix "other" must be "chat"');
  });

  test.each(['user', 'org'])('the prefix %p belongs to the realtime module', async prefix => {
    await expect(
      boot([
        realtimeModule,
        mod('chat', { requires: ['realtime'] }, ctx => {
          ctx.use('realtime').defineRoom(prefix, () => true);
        }),
      ])
    ).rejects.toThrow(`cannot define rooms with the prefix "${prefix}"`);
  });

  test('the providing module may define the built-in rooms', async () => {
    await boot([
      mod('realtime', { kind: 'provider', slot: 'realtime', provides: ['realtime'] }, ctx => {
        ctx.provide('realtime', real);
        ctx.use('realtime').defineRoom('user', () => true);
        ctx.use('realtime').defineRoom('org', () => true);
      }),
    ]);
    expect(calls).toEqual(['define:user', 'define:org']);
  });
});
