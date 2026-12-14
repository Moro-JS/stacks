import { describe, test, expect, afterEach } from '@jest/globals';
import {
  createMemoryQueue,
  createStack,
  defineModule,
  notFound,
  type CreateStackOptions,
  type JobObserver,
  type Stack,
} from '../../src/kit/index.js';

// Ports 26510-26529 belong to this file.
let nextPort = 26510;
const port = () => nextPort++;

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

const queueStub = () =>
  defineModule({
    manifest: manifest('queue-stub', { kind: 'provider', slot: 'queue', provides: ['queue'] }),
    setup: ctx => ctx.provide('queue', createMemoryQueue()),
  });

const stacks: Stack[] = [];
afterEach(async () => {
  await Promise.all(stacks.splice(0).map(s => s.close()));
});

async function boot(options: Partial<CreateStackOptions> & Pick<CreateStackOptions, 'modules'>) {
  const stack = await createStack({
    process: 'api',
    db: { createDb: () => ({ db: {}, close: async () => {} }), dialect: 'sqlite' },
    env: { DATABASE_URL: 'fake://db' },
    ...options,
  });
  stacks.push(stack);
  return stack;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

describe('ctx.middleware with first', () => {
  test('first middleware runs before every other, each group in registration order', async () => {
    const trace: string[] = [];
    const mw = (label: string) => (_req: any, _res: any, next: () => void) => {
      trace.push(label);
      next();
    };
    const mod = (name: string, entries: Array<[string, boolean]>, routes = false) =>
      defineModule({
        manifest: manifest(name),
        setup(ctx) {
          for (const [label, first] of entries)
            ctx.middleware(mw(label), first ? { first } : undefined);
          if (routes) {
            ctx.route({ method: 'GET', path: '/ping', auth: 'public', handler: () => 'pong' });
          }
        },
      });
    // Set up in this order: a, b, c, d (alphabetical among independent modules).
    const p = port();
    const stack = await boot({
      modules: [
        queueStub(),
        mod('d', [
          ['d-first', true],
          ['d-plain', false],
        ]),
        mod(
          'a',
          [
            ['a-plain', false],
            ['a-first', true],
          ],
          true
        ),
        mod('c', [['c-plain', false]]),
        mod('b', [['b-first', true]]),
      ],
    });
    await stack.listen(p);
    const res = await fetch(`http://localhost:${p}/api/a/ping`);
    expect(res.status).toBe(200);
    expect(trace).toEqual(['a-first', 'b-first', 'd-first', 'a-plain', 'c-plain', 'd-plain']);
  });

  test('a first middleware can answer before any other runs', async () => {
    const trace: string[] = [];
    const p = port();
    const early = defineModule({
      manifest: manifest('zzz-early'),
      setup: ctx =>
        ctx.middleware(
          (_req: any, res: any, _next: () => void) =>
            void res.status(429).json({ answered: 'early' }),
          {
            first: true,
          }
        ),
    });
    const plain = defineModule({
      manifest: manifest('aaa-plain'),
      setup(ctx) {
        ctx.middleware((_req: any, _res: any, next: () => void) => {
          trace.push('plain');
          next();
        });
        ctx.route({ method: 'GET', path: '/x', auth: 'public', handler: () => 1 });
      },
    });
    const stack = await boot({ modules: [queueStub(), plain, early] });
    await stack.listen(p);
    const res = await fetch(`http://localhost:${p}/api/aaa-plain/x`);
    expect(res.status).toBe(429);
    expect(trace).toEqual([]);
  });
});

describe('ctx.providerOf, ctx.production and moduleTitle', () => {
  test('providerOf names the installed provider, or is undefined', async () => {
    const seen: Record<string, string | undefined> = {};
    const cache = defineModule({
      manifest: manifest('cache-x', { kind: 'provider', slot: 'cache', provides: ['cache'] }),
      setup: ctx =>
        ctx.provide('cache', {
          get: async () => null,
          set: async () => {},
          delete: async () => {},
        }),
    });
    const asker = defineModule({
      manifest: manifest('asker', { optional: ['cache'] }),
      setup(ctx) {
        for (const cap of ['cache', 'mailer', 'queue', 'db', 'events'] as const) {
          seen[cap] = ctx.providerOf(cap);
        }
      },
    });
    await boot({ modules: [queueStub(), cache, asker] });
    expect(seen).toEqual({
      cache: 'cache-x',
      mailer: undefined,
      queue: 'queue-stub',
      db: undefined,
      events: undefined,
    });
  });

  test('production follows NODE_ENV of the stack environment, not the process', async () => {
    const seen: boolean[] = [];
    const m = defineModule({
      manifest: manifest('prod'),
      setup: ctx => void seen.push(ctx.production),
    });
    await boot({ modules: [queueStub(), m], env: { DATABASE_URL: 'x', NODE_ENV: 'production' } });
    await boot({ modules: [queueStub(), m], env: { DATABASE_URL: 'x', NODE_ENV: 'development' } });
    await boot({ modules: [queueStub(), m], env: { DATABASE_URL: 'x' } });
    expect(seen).toEqual([true, false, false]);
  });

  test('describeRoutes carries the owning module title', async () => {
    let table: ReturnType<any> = [];
    const titled = defineModule({
      manifest: manifest('titled', { title: 'A titled module' }),
      setup: ctx => ctx.route({ method: 'GET', path: '/a', auth: 'public', handler: () => 1 }),
    });
    const untitled = defineModule({
      manifest: manifest('untitled'),
      setup(ctx) {
        ctx.route({ method: 'GET', path: '/b', auth: 'public', handler: () => 1 });
        table = ctx.describeRoutes;
      },
    });
    await boot({ modules: [queueStub(), titled, untitled] });
    const routes = table();
    expect(routes.find((r: any) => r.module === 'titled').moduleTitle).toBe('A titled module');
    expect('moduleTitle' in routes.find((r: any) => r.module === 'untitled')).toBe(false);
  });
});

describe('ctx.onJob', () => {
  test('observers see every handler start, finish or fail, with the retry decision', async () => {
    const events: string[] = [];
    const observer: JobObserver = {
      started: e => void events.push(`start ${e.name}#${e.attempt}`),
      finished: e => void events.push(`finish ${e.name} ${e.durationMs >= 0}`),
      failed: e =>
        void events.push(
          `fail ${e.name}#${e.attempt} retry=${e.willRetry} ${(e.error as Error).message}`
        ),
    };
    const watcher = defineModule({
      manifest: manifest('watcher'),
      setup(ctx) {
        ctx.onJob(observer);
        // A broken observer must not change anything.
        ctx.onJob({
          started() {
            throw new Error('observer bug');
          },
        });
      },
    });
    let enqueue:
      | ((name: string, options?: { maxAttempts?: number }) => Promise<unknown>)
      | undefined;
    const worker = defineModule({
      manifest: manifest('work'),
      setup(ctx) {
        ctx.worker('work.ok', async () => {});
        ctx.worker('work.final', async () => {
          throw new Error('final');
        });
        ctx.worker('work.retry', async () => {
          throw new Error('again');
        });
        ctx.job('work.scheduled', { every: '1h' }, async () => {});
        const queue = ctx.use('queue');
        enqueue = (name, options) => queue.enqueue(name, {}, options);
      },
    });
    const logged: string[] = [];
    const stack = await boot({
      process: 'worker',
      modules: [queueStub(), watcher, worker],
      logger: {
        debug() {},
        info() {},
        warn() {},
        error: m => void logged.push(m),
      },
    });
    await stack.listen(port());
    await enqueue!('work.ok');
    await enqueue!('work.final', { maxAttempts: 1 });
    await enqueue!('work.retry', { maxAttempts: 3 });
    for (let i = 0; i < 100 && events.length < 6; i++) await sleep(20);
    expect(events).toEqual(
      expect.arrayContaining([
        'start work.ok#1',
        'finish work.ok true',
        'start work.final#1',
        'fail work.final#1 retry=false final',
        'start work.retry#1',
        'fail work.retry#1 retry=true again',
      ])
    );
    expect(logged.some(l => l.includes('observer bug'))).toBe(true);
  });
});

describe('req.stackError', () => {
  test('a middleware listening on the response can read the error behind a 500, the client cannot', async () => {
    const seen: Array<{ error?: unknown; own: string[] }> = [];
    const p = port();
    const listener = defineModule({
      manifest: manifest('listener'),
      setup(ctx) {
        ctx.middleware(
          (req: any, res: any, next: () => void) => {
            res.on('finish', () => seen.push({ error: req.stackError, own: Object.keys(req) }));
            next();
          },
          { first: true }
        );
        ctx.route({
          method: 'GET',
          path: '/boom',
          auth: 'public',
          handler: () => {
            throw new Error('secret detail');
          },
        });
        ctx.route({
          method: 'GET',
          path: '/missing',
          auth: 'public',
          handler: () => {
            throw notFound();
          },
        });
      },
    });
    const stack = await boot({
      modules: [queueStub(), listener],
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    });
    await stack.listen(p);
    const boom = await fetch(`http://localhost:${p}/api/listener/boom`);
    const text = await boom.text();
    expect(boom.status).toBe(500);
    expect(text).not.toContain('secret detail');
    const missing = await fetch(`http://localhost:${p}/api/listener/missing`);
    expect(missing.status).toBe(404);
    await sleep(50);
    expect((seen[0]!.error as Error).message).toBe('secret detail');
    expect(seen[0]!.own).not.toContain('stackError');
    expect(seen[1]!.error).toBeUndefined();
  });
});

describe('download names', () => {
  test('are cleaned before they reach a header and carry an ASCII fallback and the exact name', async () => {
    const { contentDisposition, sanitizeDownloadName } = await import('../../src/kit/index.js');
    expect(contentDisposition('attachment', 'report.pdf')).toBe(
      `attachment; filename="report.pdf"; filename*=UTF-8''report.pdf`
    );
    expect(contentDisposition('attachment', 'Résumé (final).pdf')).toBe(
      `attachment; filename="R_sum_ (final).pdf"; filename*=UTF-8''R%C3%A9sum%C3%A9%20%28final%29.pdf`
    );
    const hostile = contentDisposition('attachment', 'a"\r\nSet-Cookie: x=1\\..\\b/c.txt');
    expect(hostile).not.toMatch(/[\r\n]/);
    expect(hostile).toContain('filename="a___Set-Cookie: x=1_.._b_c.txt"');
    expect(sanitizeDownloadName('   ')).toBe('download');
    expect(sanitizeDownloadName('..')).toBe('download');
    expect(sanitizeDownloadName('x'.repeat(500))).toHaveLength(200);
    expect(contentDisposition('inline', '100%.png')).toContain('filename="100_.png"');
  });
});
