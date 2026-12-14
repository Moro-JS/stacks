import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, test } from '@jest/globals';
import {
  isPortFree,
  pickPorts,
  planPorts,
  projectLogNames,
  shouldHideLine,
  shouldHideWebLine,
  waitForReady,
} from '../../src/cli/dev.js';

const ansi = (level: string, context: string, message: string): string =>
  `\x1b[90m2026-12-13 16:59:34\x1b[0m \x1b[32m\x1b[1m${level.padEnd(5)}\x1b[0m \x1b[34m[${context}]\x1b[0m ${message}`;

describe('pickPorts', () => {
  const busy =
    (...ports: number[]) =>
    (p: number) =>
      Promise.resolve(!ports.includes(p));

  test('keeps every wanted port when all are free', async () => {
    const wanted = { api: 3000, worker: 3001, web: 3100 };
    expect(await pickPorts(wanted, busy())).toEqual(wanted);
  });

  test('moves a busy port to the next one no other unit wants', async () => {
    const picked = await pickPorts({ api: 3000, worker: 3001, web: 3100 }, busy(3000));
    expect(picked).toEqual({ api: 3002, worker: 3001, web: 3100 });
  });

  test('skips busy candidates and never reuses a port', async () => {
    const picked = await pickPorts({ api: 3000, worker: 3001, web: 3100 }, busy(3000, 3001, 3002));
    expect(picked).toEqual({ api: 3003, worker: 3004, web: 3100 });
  });

  test('gives units that asked for the same port different ports', async () => {
    const picked = await pickPorts({ api: 3000, worker: 3000, web: 3100 }, busy());
    expect(new Set(Object.values(picked)).size).toBe(3);
    expect(picked.api).toBe(3000);
  });
});

describe('isPortFree', () => {
  test('reports a port that something listens on as taken', async () => {
    const server = createServer();
    await new Promise<void>(r => server.listen(0, r));
    const port = (server.address() as AddressInfo).port;
    expect(await isPortFree(port)).toBe(false);
    await new Promise<void>(r => server.close(() => r()));
    expect(await isPortFree(port)).toBe(true);
  });
});

describe('planPorts', () => {
  const wanted = { api: 3000, worker: 3001, web: 3100 };
  const env = {
    PORT: '3000',
    APP_URL: 'http://localhost:3100',
    API_INTERNAL_URL: 'http://localhost:3000',
  };

  test('changes nothing when no port moved', () => {
    expect(planPorts(env, wanted, wanted)).toEqual({ env: {}, notes: [] });
  });

  test('moves the api and points the web app at it', () => {
    const plan = planPorts(env, wanted, { ...wanted, api: 3002 });
    expect(plan.env).toEqual({ PORT: '3002', API_INTERNAL_URL: 'http://localhost:3002' });
    expect(plan.notes).toEqual([
      'Port 3000 is in use, so the api runs on :3002 for this run. Set PORT in .env to choose a port.',
    ]);
  });

  test('leaves an API_INTERNAL_URL that is not the local api alone', () => {
    const remote = { ...env, API_INTERNAL_URL: 'http://api.internal:3000' };
    expect(planPorts(remote, wanted, { ...wanted, api: 3002 }).env).toEqual({ PORT: '3002' });
    const other = { ...env, API_INTERNAL_URL: 'http://localhost:4000' };
    expect(planPorts(other, wanted, { ...wanted, api: 3002 }).env).toEqual({ PORT: '3002' });
  });

  test('moves the worker health port', () => {
    const plan = planPorts(env, wanted, { ...wanted, worker: 3005 });
    expect(plan.env).toEqual({ HEALTH_PORT: '3005' });
  });

  test('replaces only the port of a localhost APP_URL', () => {
    const plan = planPorts(env, wanted, { ...wanted, web: 3101 });
    expect(plan.env).toEqual({ APP_URL: 'http://localhost:3101' });
    const loop = planPorts({ APP_URL: 'http://127.0.0.1:3100/app' }, wanted, {
      ...wanted,
      web: 3101,
    });
    expect(loop.env).toEqual({ APP_URL: 'http://127.0.0.1:3101/app' });
  });

  test('does not rewrite an APP_URL on another host', () => {
    const plan = planPorts({ APP_URL: 'https://app.example.com:3100' }, wanted, {
      ...wanted,
      web: 3101,
    });
    expect(plan.env).toEqual({});
    expect(plan.notes[0]).toContain('APP_URL (https://app.example.com:3100) is not changed');
  });
});

describe('shouldHideLine', () => {
  test('hides INFO and DEBUG lines from Moro and Moro:* contexts', () => {
    expect(shouldHideLine(ansi('INFO', 'Moro', 'Configuration system initialized'))).toBe(true);
    expect(shouldHideLine(ansi('INFO', 'Moro:Server', 'Learn more at https://morojs.com'))).toBe(
      true
    );
    expect(shouldHideLine(ansi('DEBUG', 'Moro:Router', 'details'))).toBe(true);
    expect(shouldHideLine('2026-12-13 16:59:34 INFO  [Moro:Init] plain text, no colour')).toBe(
      true
    );
  });

  test('keeps warnings and errors from any context', () => {
    expect(shouldHideLine(ansi('WARN', 'Moro:Router', 'slow route'))).toBe(false);
    expect(shouldHideLine(ansi('ERROR', 'Moro', 'boom'))).toBe(false);
  });

  test('keeps the lines of installed modules and of the kit, which print as Moro:<name>', () => {
    const own = projectLogNames(['auth', 'mail-console', 'queue-db']);
    expect(shouldHideLine(ansi('INFO', 'Moro:mail-console', 'To: a@b.c'), own)).toBe(false);
    expect(shouldHideLine(ansi('INFO', 'Moro:auth', 'signed in'), own)).toBe(false);
    expect(shouldHideLine(ansi('DEBUG', 'Moro:queue-db', 'claimed 2 jobs'), own)).toBe(false);
    expect(shouldHideLine(ansi('INFO', 'Moro:Stack', 'started'), own)).toBe(false);
    // The framework's own children are still hidden, and so is a module that is not installed.
    expect(shouldHideLine(ansi('INFO', 'Moro:Router', 'UnifiedRouter initialized'), own)).toBe(
      true
    );
    expect(shouldHideLine(ansi('INFO', 'Moro:billing', 'x'), own)).toBe(true);
  });

  test('keeps contexts that are not the framework logger at all', () => {
    expect(shouldHideLine(ansi('INFO', 'auth', 'signed in'))).toBe(false);
    expect(shouldHideLine(ansi('INFO', 'Moroccan', 'not a Moro context'))).toBe(false);
  });

  test('keeps request lines but hides the readiness probe', () => {
    expect(shouldHideLine(ansi('INFO', 'Moro', 'GET /api/things - 200 - 3ms [abc-123]'))).toBe(
      false
    );
    expect(shouldHideLine(ansi('INFO', 'Moro', 'GET /health/ready - 200 - 1ms [abc-123]'))).toBe(
      true
    );
  });

  test('keeps stack traces and other non-log lines', () => {
    expect(shouldHideLine('    at Server.listen (node:net:1:1)')).toBe(false);
    expect(shouldHideLine('Error: listen EADDRINUSE :::3000')).toBe(false);
    expect(shouldHideLine('')).toBe(false);
  });
});

describe('shouldHideWebLine', () => {
  test('hides only the log line for the readiness probe', () => {
    expect(shouldHideWebLine(' GET /health 200 in 169ms (next.js: 118ms)')).toBe(true);
    expect(shouldHideWebLine('\x1b[2m GET\x1b[22m /health 200 in 3ms')).toBe(true);
    expect(shouldHideWebLine(' GET / 307 in 1954ms')).toBe(false);
    expect(shouldHideWebLine(' GET /health/other 200 in 3ms')).toBe(false);
    expect(shouldHideWebLine('✓ Ready in 385ms')).toBe(false);
  });
});

describe('waitForReady', () => {
  function serve(status: () => number): Promise<{ server: Server; port: number }> {
    return new Promise(resolve => {
      const server = createServer((_req, res) => {
        res.statusCode = status();
        res.end('x');
      });
      server.listen(0, () => resolve({ server, port: (server.address() as AddressInfo).port }));
    });
  }
  const close = (s: Server): Promise<void> => new Promise(r => s.close(() => r()));

  test('resolves ready once the endpoint answers 2xx', async () => {
    let calls = 0;
    const { server, port } = await serve(() => (++calls < 3 ? 503 : 200));
    const outcome = await waitForReady(`http://localhost:${port}/`, {
      timeoutMs: 5000,
      intervalMs: 10,
      signal: new AbortController().signal,
    });
    await close(server);
    expect(outcome).toBe('ready');
    expect(calls).toBe(3);
  });

  test('times out when nothing answers', async () => {
    const outcome = await waitForReady('http://localhost:1/', {
      timeoutMs: 100,
      intervalMs: 20,
      signal: new AbortController().signal,
    });
    expect(outcome).toBe('timeout');
  });

  test('stops promptly when aborted', async () => {
    const ac = new AbortController();
    const started = Date.now();
    const pending = waitForReady('http://localhost:1/', {
      timeoutMs: 60_000,
      intervalMs: 5000,
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(), 50);
    expect(await pending).toBe('aborted');
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
