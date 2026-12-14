import { afterEach, describe, expect, test } from 'vitest';
import { boot, closeStacks, headersOf } from './support.js';

// Ports 36940-36959.
afterEach(closeStacks);

const DEFAULTS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'cross-origin-resource-policy': 'same-origin',
  'content-security-policy':
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

describe('default headers', () => {
  test.each([
    ['a normal response', '/api/probe/ok', 200],
    ['a client error', '/api/probe/forbidden', 403],
    ['a crash', '/api/probe/crash', 500],
    ['an unknown path', '/api/probe/nothing-here', 404],
    ['the health route', '/health', 200],
  ])('are on %s', async (_label, path, status) => {
    const origin = await boot(36940);
    const res = await fetch(`${origin}${path}`);
    expect(res.status).toBe(status);
    expect(headersOf(res)).toMatchObject(DEFAULTS);
  });

  test('nothing advertises the server, and CORS is off', async () => {
    const origin = await boot(36941);
    const res = await fetch(`${origin}/api/probe/ok`, { headers: { origin: 'https://evil.test' } });
    const headers = headersOf(res);
    expect(headers['x-powered-by']).toBeUndefined();
    expect(headers['server']).toBeUndefined();
    expect(headers['vary']).toBeUndefined();
    expect(Object.keys(headers).filter(k => k.startsWith('access-control-'))).toEqual([]);
  });

  test('a preflight with no CORS configured is not answered by the module', async () => {
    const origin = await boot(36942);
    const res = await fetch(`${origin}/api/probe/ok`, {
      method: 'OPTIONS',
      headers: { origin: 'https://a.test', 'access-control-request-method': 'GET' },
    });
    expect(res.status).not.toBe(204);
    expect(headersOf(res)['access-control-allow-origin']).toBeUndefined();
  });
});

describe('changing and turning off', () => {
  test('each header can be changed', async () => {
    const origin = await boot(36943, {
      headers: {
        referrerPolicy: 'same-origin',
        frameOptions: 'SAMEORIGIN',
        crossOriginResourcePolicy: 'cross-origin',
        contentSecurityPolicy: "default-src 'self'",
      },
    });
    const headers = headersOf(await fetch(`${origin}/api/probe/ok`));
    expect(headers['referrer-policy']).toBe('same-origin');
    expect(headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(headers['cross-origin-resource-policy']).toBe('cross-origin');
    expect(headers['content-security-policy']).toBe("default-src 'self'");
    expect(headers['x-content-type-options']).toBe('nosniff');
  });

  test('each header can be turned off with false', async () => {
    const origin = await boot(36944, {
      headers: {
        contentTypeOptions: false,
        referrerPolicy: false,
        frameOptions: false,
        crossOriginResourcePolicy: false,
        contentSecurityPolicy: false,
        strictTransportSecurity: false,
      },
    });
    for (const path of ['/api/probe/ok', '/api/probe/nothing-here']) {
      const res = await fetch(`${origin}${path}`, { headers: { 'x-forwarded-proto': 'https' } });
      const headers = headersOf(res);
      for (const name of [
        'x-content-type-options',
        'referrer-policy',
        'x-frame-options',
        'cross-origin-resource-policy',
        'content-security-policy',
        'strict-transport-security',
      ]) {
        expect(headers[name]).toBeUndefined();
      }
    }
  });

  test('one header off leaves the others', async () => {
    const origin = await boot(36945, { headers: { frameOptions: false } });
    const headers = headersOf(await fetch(`${origin}/api/probe/ok`));
    expect(headers['x-frame-options']).toBeUndefined();
    expect(headers['referrer-policy']).toBe('no-referrer');
  });
});

describe('Strict-Transport-Security', () => {
  const https = { 'x-forwarded-proto': 'https' };

  test('is sent only when the request arrived over HTTPS', async () => {
    const origin = await boot(36946, undefined, { env: { TRUST_PROXY: '1' } });
    const plain = headersOf(await fetch(`${origin}/api/probe/ok`));
    expect(plain['strict-transport-security']).toBeUndefined();
    for (const path of ['/api/probe/ok', '/api/probe/forbidden', '/api/probe/nothing-here']) {
      const secure = headersOf(await fetch(`${origin}${path}`, { headers: https }));
      expect(secure['strict-transport-security']).toBe('max-age=31536000');
    }
  });

  test('takes its max age, subdomains and preload from the options', async () => {
    const origin = await boot(
      36947,
      {
        headers: {
          strictTransportSecurity: { maxAgeSeconds: 600, includeSubDomains: true, preload: true },
        },
      },
      { env: { TRUST_PROXY: '1' } }
    );
    const headers = headersOf(await fetch(`${origin}/api/probe/ok`, { headers: https }));
    expect(headers['strict-transport-security']).toBe('max-age=600; includeSubDomains; preload');
  });

  test('is never sent in development', async () => {
    const before = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    try {
      const origin = await boot(36948, undefined, { env: { TRUST_PROXY: '1' } });
      const headers = headersOf(await fetch(`${origin}/api/probe/ok`, { headers: https }));
      expect(headers['strict-transport-security']).toBeUndefined();
      expect(headers['x-content-type-options']).toBe('nosniff');
    } finally {
      if (before === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = before;
    }
  });
});

describe('body size limit', () => {
  const post = (origin: string, body: string, headers: Record<string, string> = {}) =>
    fetch(`${origin}/api/probe/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body,
    });

  test('is off by default', async () => {
    const origin = await boot(36949);
    const res = await post(origin, JSON.stringify({ text: 'x'.repeat(50_000) }));
    expect(res.status).toBe(200);
  });

  test('refuses a larger body with a 413 envelope and the security headers', async () => {
    const origin = await boot(36950, { maxBodyBytes: 1000 });
    expect((await post(origin, JSON.stringify({ text: 'x'.repeat(100) }))).status).toBe(200);
    const res = await post(origin, JSON.stringify({ text: 'x'.repeat(2000) }));
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      success: false,
      error: 'Request body too large',
      code: 'payload_too_large',
    });
    expect(headersOf(res)['x-content-type-options']).toBe('nosniff');
  });

  test('judges a body sent in chunks by what arrived', async () => {
    const origin = await boot(36951, { maxBodyBytes: 1000 });
    const chunks = [Buffer.from('{"text":"'), Buffer.from('x'.repeat(3000)), Buffer.from('"}')];
    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
    const res = await fetch(`${origin}/api/probe/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    expect(res.status).toBe(413);
  });
});
