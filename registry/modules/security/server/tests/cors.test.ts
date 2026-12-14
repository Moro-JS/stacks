import { afterEach, describe, expect, test } from 'vitest';
import { boot, closeStacks, headersOf } from './support.js';

// Ports 36960-36979.
afterEach(closeStacks);

const WEB = 'https://www.example.test';
const OTHER = 'https://evil.test';

describe('CORS with listed origins', () => {
  test('an allowed origin is answered with credentials and Vary: Origin', async () => {
    const origin = await boot(36960, { cors: { origins: [WEB] } });
    const res = await fetch(`${origin}/api/probe/ok`, { headers: { origin: WEB } });
    const headers = headersOf(res);
    expect(headers['access-control-allow-origin']).toBe(WEB);
    expect(headers['access-control-allow-credentials']).toBe('true');
    expect(headers['vary']).toMatch(/Origin/i);
    expect(headers['x-content-type-options']).toBe('nosniff');
  });

  test('a listed origin is matched exactly, not by prefix or scheme', async () => {
    const origin = await boot(36961, { cors: { origins: [WEB] } });
    for (const sent of [`${WEB}.evil.test`, 'http://www.example.test', `${WEB}:8443`, 'null']) {
      const res = await fetch(`${origin}/api/probe/ok`, { headers: { origin: sent } });
      expect(headersOf(res)['access-control-allow-origin']).toBeUndefined();
    }
  });

  test('an origin that is not listed gets no CORS headers, but Vary: Origin', async () => {
    const origin = await boot(36962, { cors: { origins: [WEB] } });
    const res = await fetch(`${origin}/api/probe/ok`, { headers: { origin: OTHER } });
    const headers = headersOf(res);
    expect(res.status).toBe(200);
    expect(Object.keys(headers).filter(k => k.startsWith('access-control-'))).toEqual([]);
    expect(headers['vary']).toMatch(/Origin/i);
  });

  test('a request with no Origin still carries Vary: Origin', async () => {
    const origin = await boot(36963, { cors: { origins: [WEB] } });
    const headers = headersOf(await fetch(`${origin}/api/probe/ok`));
    expect(headers['vary']).toMatch(/Origin/i);
    expect(headers['access-control-allow-origin']).toBeUndefined();
  });

  test('errors and unknown paths carry the CORS answer too', async () => {
    const origin = await boot(36964, {
      cors: { origins: [WEB], exposedHeaders: ['RateLimit-Reset'] },
    });
    for (const path of ['/api/probe/forbidden', '/api/probe/crash', '/api/probe/nothing-here']) {
      const headers = headersOf(await fetch(`${origin}${path}`, { headers: { origin: WEB } }));
      expect(headers['access-control-allow-origin']).toBe(WEB);
      expect(headers['access-control-expose-headers']).toBe('RateLimit-Reset');
    }
  });

  test('several origins each get their own answer', async () => {
    const second = 'https://m.example.test:8443';
    const origin = await boot(36965, { cors: { origins: [WEB, second] } });
    for (const sent of [WEB, second]) {
      const res = await fetch(`${origin}/api/probe/ok`, { headers: { origin: sent } });
      expect(headersOf(res)['access-control-allow-origin']).toBe(sent);
    }
  });

  test('credentials can be turned off', async () => {
    const origin = await boot(36966, { cors: { origins: [WEB], credentials: false } });
    const headers = headersOf(await fetch(`${origin}/api/probe/ok`, { headers: { origin: WEB } }));
    expect(headers['access-control-allow-origin']).toBe(WEB);
    expect(headers['access-control-allow-credentials']).toBeUndefined();
  });

  test('a wildcard with credentials off answers *', async () => {
    const origin = await boot(36967, { cors: { origins: ['*'], credentials: false } });
    const headers = headersOf(
      await fetch(`${origin}/api/probe/ok`, { headers: { origin: OTHER } })
    );
    expect(headers['access-control-allow-origin']).toBe('*');
    expect(headers['access-control-allow-credentials']).toBeUndefined();
  });
});

describe('preflight', () => {
  const preflight = (origin: string, from: string, extra: Record<string, string> = {}) =>
    fetch(`${origin}/api/probe/echo`, {
      method: 'OPTIONS',
      headers: {
        origin: from,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
        ...extra,
      },
    });

  test('an allowed origin gets a 204 with the methods, headers and max age', async () => {
    const origin = await boot(36968, {
      cors: {
        origins: [WEB],
        methods: ['GET', 'POST'],
        allowedHeaders: ['Content-Type', 'X-Trace'],
        maxAgeSeconds: 120,
      },
    });
    const res = await preflight(origin, WEB);
    const headers = headersOf(res);
    expect(res.status).toBe(204);
    expect(headers['access-control-allow-origin']).toBe(WEB);
    expect(headers['access-control-allow-credentials']).toBe('true');
    expect(headers['access-control-allow-methods']).toBe('GET, POST');
    expect(headers['access-control-allow-headers']).toBe('Content-Type, X-Trace');
    expect(headers['access-control-max-age']).toBe('120');
    expect(headers['vary']).toMatch(/Origin/i);
    expect(headers['vary']).toMatch(/Access-Control-Request-Method/i);
    expect(headers['x-content-type-options']).toBe('nosniff');
  });

  test('an origin that is not listed gets a 204 without any CORS header', async () => {
    const origin = await boot(36969, { cors: { origins: [WEB] } });
    const res = await preflight(origin, OTHER);
    const headers = headersOf(res);
    expect(res.status).toBe(204);
    expect(Object.keys(headers).filter(k => k.startsWith('access-control-'))).toEqual([]);
    expect(headers['vary']).toMatch(/Origin/i);
  });

  test('defaults: the usual methods, Content-Type and Authorization, ten minutes', async () => {
    const origin = await boot(36970, { cors: { origins: [WEB] } });
    const headers = headersOf(await preflight(origin, WEB));
    expect(headers['access-control-allow-methods']).toBe('GET, HEAD, POST, PUT, PATCH, DELETE');
    expect(headers['access-control-allow-headers']).toBe('Content-Type, Authorization');
    expect(headers['access-control-max-age']).toBe('600');
  });

  test('an OPTIONS request that is not a preflight goes on to the app', async () => {
    const origin = await boot(36971, { cors: { origins: [WEB] } });
    const res = await fetch(`${origin}/api/probe/ok`, {
      method: 'OPTIONS',
      headers: { origin: WEB },
    });
    expect(res.status).not.toBe(204);
    expect(headersOf(res)['access-control-allow-origin']).toBe(WEB);
  });
});

describe('option validation', () => {
  test('a wildcard with credentials stops boot, whether set or implied', async () => {
    await expect(boot(36972, { cors: { origins: ['*'], credentials: true } })).rejects.toThrow(
      /wildcard origin.*credentials/s
    );
    // `credentials` defaults to true as soon as origins are set.
    await expect(boot(36973, { cors: { origins: ['*'] } })).rejects.toThrow(
      /wildcard origin.*credentials/s
    );
  });

  test('a wildcard listed with other origins stops boot', async () => {
    await expect(
      boot(36974, { cors: { origins: ['*', WEB], credentials: false } })
    ).rejects.toThrow(/cannot be listed with other origins/);
  });

  test.each(['www.example.test', `${WEB}/`, `${WEB}/path`, 'ftp://example.test', 'https://'])(
    'the origin "%s" is refused: origins are exact',
    async value => {
      await expect(boot(36975, { cors: { origins: [value] } })).rejects.toThrow(/exact origin/);
    }
  );

  test('other bad values are reported with their option path', async () => {
    await expect(boot(36976, { headers: { frameOptions: 'ALLOW-FROM' } })).rejects.toThrow(
      /security.*frameOptions/s
    );
    await expect(
      boot(36976, { headers: { referrerPolicy: 'x\r\nSet-Cookie: a=b' } })
    ).rejects.toThrow(/control characters/);
    await expect(boot(36976, { cors: { maxAgeSeconds: -1 } })).rejects.toThrow(/maxAgeSeconds/);
    await expect(boot(36976, { cors: { allowedHeaders: ['Bad Header'] } })).rejects.toThrow(
      /header name/
    );
    await expect(boot(36976, { cors: { methods: ['get'] } })).rejects.toThrow(/upper case/);
    await expect(boot(36976, { maxBodyBytes: 0 })).rejects.toThrow(/maxBodyBytes/);
  });
});

describe('the documented sample', () => {
  test('the options in the README parse and boot', async () => {
    const origin = await boot(36977, {
      headers: {
        contentTypeOptions: 'nosniff',
        referrerPolicy: 'no-referrer',
        frameOptions: 'DENY',
        crossOriginResourcePolicy: 'same-origin',
        contentSecurityPolicy:
          "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        strictTransportSecurity: {
          maxAgeSeconds: 31536000,
          includeSubDomains: false,
          preload: false,
        },
        hideServer: true,
      },
      cors: {
        origins: ['https://www.example.com'],
        credentials: true,
        methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
        allowedHeaders: ['Content-Type', 'Authorization'],
        exposedHeaders: [
          'RateLimit-Limit',
          'RateLimit-Remaining',
          'RateLimit-Reset',
          'Retry-After',
        ],
        maxAgeSeconds: 600,
      },
      maxBodyBytes: 1_048_576,
    });
    expect((await fetch(`${origin}/api/probe/ok`)).status).toBe(200);
  });
});
