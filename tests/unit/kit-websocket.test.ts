import { describe, test, expect, afterEach } from '@jest/globals';
import {
  createStack,
  defineModule,
  type CreateStackOptions,
  type ModuleContext,
  type Stack,
} from '../../src/kit/index.js';

// Node 22 added a built-in WebSocket client. On Node 20 the `ws` package stands in: it has the
// same browser-style interface for everything used here. The name is a variable so the import is
// resolved at run time only.
const wsPackage = 'ws';
const WebSocketClient: typeof WebSocket =
  globalThis.WebSocket ?? ((await import(wsPackage)).default as typeof WebSocket);

// Ports 36710-36719 belong to this file.
let nextPort = 36710;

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

const realtime = (setup: (ctx: ModuleContext) => void = () => {}) =>
  mod('realtime', { kind: 'provider', slot: 'realtime', provides: ['realtime'] }, ctx => {
    ctx.provide('realtime', { publish: async () => {}, defineRoom() {} });
    ctx.app.websocket('/api/realtime/ws', { message: () => 'pong' }, { raw: true });
    setup(ctx);
  });

const stacks: Stack[] = [];
afterEach(async () => {
  await Promise.all(stacks.splice(0).map(s => s.close()));
});

async function serve(
  modules: CreateStackOptions['modules'],
  extra: Partial<CreateStackOptions> = {}
) {
  const port = nextPort++;
  const stack = await createStack({
    process: 'api',
    modules,
    db: { createDb: () => ({ db: {}, close() {} }), dialect: 'sqlite' },
    env: { DATABASE_URL: 'x' },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    ...extra,
  });
  stacks.push(stack);
  await stack.listen(port);
  return port;
}

// 'open' when the handshake succeeds; 'refused' when the socket closes without ever opening.
const connect = (port: number, path: string) =>
  new Promise<'open' | 'refused'>(resolve => {
    const ws = new WebSocketClient(`ws://127.0.0.1:${port}${path}`);
    let opened = false;
    ws.onopen = () => {
      opened = true;
      ws.close();
      resolve('open');
    };
    ws.onclose = () => resolve(opened ? 'open' : 'refused');
    ws.onerror = () => {};
  });

describe('WebSockets for the realtime module', () => {
  test('enabled by the kit when a module provides realtime; no moro option needed', async () => {
    const port = await serve([realtime()]);
    expect(await connect(port, '/api/realtime/ws')).toBe('open');
  });

  test('left off when no module provides realtime', async () => {
    const off = await serve([mod('plain', {}, () => {})]);
    expect((stacks[0].app as any).coreFramework.getWebSocketAdapter()).toBeUndefined();
    expect(await connect(off, '/api/plain/ws')).toBe('refused');
    const on = await serve([realtime()]);
    expect((stacks[1].app as any).coreFramework.getWebSocketAdapter()).toBeDefined();
    expect(on).not.toBe(off);
  });

  test('the host configuration is merged, never overridden', async () => {
    const port = await serve([realtime()], {
      moro: { websocket: { enabled: true, options: { maxPayloadLength: 2048 } } },
    });
    expect(await connect(port, '/api/realtime/ws')).toBe('open');
  });
});

describe('ctx.onUpgrade', () => {
  test('a refused upgrade never opens; an accepted one does; other paths are untouched', async () => {
    const seen: string[] = [];
    const port = await serve([
      realtime(ctx => {
        ctx.app.websocket('/api/realtime/open', { message: () => 'x' }, { raw: true });
        ctx.onUpgrade('/api/realtime/ws', async (_headers, url) => {
          seen.push(url);
          return !url.includes('deny=1');
        });
      }),
    ]);
    expect(await connect(port, '/api/realtime/ws')).toBe('open');
    expect(await connect(port, '/api/realtime/ws?deny=1')).toBe('refused');
    expect(await connect(port, '/api/realtime/open')).toBe('open');
    // The hook runs once for each upgrade request. Node's own WebSocket client sends a refused
    // (401) upgrade a second time on newer versions, so the paths are compared, not the count.
    expect([...new Set(seen)]).toEqual(['/api/realtime/ws', '/api/realtime/ws?deny=1']);
  });

  test('a hook that throws refuses the upgrade', async () => {
    const port = await serve([
      realtime(ctx =>
        ctx.onUpgrade('/api/realtime', () => {
          throw new Error('boom');
        })
      ),
    ]);
    expect(await connect(port, '/api/realtime/ws')).toBe('refused');
  });

  test.each(['/api/other', '/api/realtimex', '/ws', '/api'])(
    'a prefix outside the module (%s) throws at setup',
    async prefix => {
      await expect(serve([realtime(ctx => ctx.onUpgrade(prefix, () => true))])).rejects.toThrow(
        `Module "realtime" onUpgrade prefix "${prefix}" must be "/api/realtime"`
      );
    }
  );
});

describe('the WebSocket message cap', () => {
  const lines: string[] = [];
  const logger = {
    debug: (m: string) => void lines.push(m),
    info: (m: string) => void lines.push(m),
    warn: (m: string) => void lines.push(m),
    error: (m: string) => void lines.push(m),
  };
  const echo = mod(
    'realtime',
    { kind: 'provider', slot: 'realtime', provides: ['realtime'] },
    ctx => {
      ctx.provide('realtime', { publish: async () => {}, defineRoom() {} });
      ctx.app.websocket(
        '/api/realtime/ws',
        {
          message: (...args: unknown[]) =>
            `len:${(args.find(a => typeof a === 'string') as string).length}`,
        },
        { raw: true }
      );
    }
  );

  // The reply to one frame, or 'closed' when the server drops the connection instead.
  const send = (port: number, size: number) =>
    new Promise<string>(resolve => {
      const ws = new WebSocketClient(`ws://localhost:${port}/api/realtime/ws`);
      const timer = setTimeout(() => (ws.close(), resolve('silent')), 3000);
      ws.onopen = () => ws.send('x'.repeat(size));
      ws.onmessage = e => (clearTimeout(timer), ws.close(), resolve(String(e.data)));
      ws.onclose = () => (clearTimeout(timer), resolve('closed'));
      ws.onerror = () => {};
    });

  test('a frame over 1 MiB is refused, one under it is delivered, and nothing warns', async () => {
    lines.length = 0;
    const port = await serve([echo], { logger });
    expect(await send(port, 1000)).toBe('len:1000');
    expect(await send(port, 1024 * 1024 + 1024)).not.toMatch(/^len:/);
    expect(lines.filter(l => /maxPayloadLength|websocket\.options/i.test(l))).toEqual([]);
    expect(lines.filter(l => /WARN/i.test(l))).toEqual([]);
  });

  test('a cap the host chose wins', async () => {
    lines.length = 0;
    const port = await serve([echo], {
      logger,
      moro: { server: { limits: { wsMaxMessageSize: 2048 } } } as never,
    });
    expect(await send(port, 1000)).toBe('len:1000');
    expect(await send(port, 4096)).not.toMatch(/^len:/);
  });
});
