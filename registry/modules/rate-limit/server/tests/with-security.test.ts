import { afterEach, describe, expect, test } from 'vitest';
import { createMemoryCache } from '../../../cache-memory/server/memory-cache.js';
import securityModule from '../../../security/server/index.js';
import { boot, closeStacks, headersOf } from './support.js';

// Needs the security module installed next to this one. Ports 36925-36929.
afterEach(closeStacks);

const memory = () => createMemoryCache({ sweepIntervalMs: 0 }).cache;
const ORIGIN = 'https://app.example';

describe('with the security module', () => {
  // "rate-limit" sorts before "security", so without the kit's ordering the limiter would answer
  // the 429 before security had set anything. Security registers its middleware to run first,
  // so the refusal carries its headers and the CORS answer.
  test('a 429 carries the security headers and the CORS answer', async () => {
    const origin = await boot(36925, memory(), {
      with: [securityModule],
      options: { default: { max: 1, windowSeconds: 60 } },
      moduleOptions: { security: { cors: { origins: [ORIGIN] } } },
    });
    const call = () => fetch(`${origin}/api/probe/ok`, { headers: { origin: ORIGIN } });
    expect((await call()).status).toBe(200);
    const res = await call();
    expect(res.status).toBe(429);
    const headers = headersOf(res);
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['content-security-policy']).toMatch(/default-src 'none'/);
    expect(headers['access-control-allow-origin']).toBe(ORIGIN);
    expect(headers['access-control-allow-credentials']).toBe('true');
    expect(headers.vary).toMatch(/Origin/);
    // The limiter's own headers are still there.
    expect(headers['ratelimit-limit']).toBe('1');
    expect(headers['retry-after']).toMatch(/^\d+$/);
  });

  test('a refused cross-origin call from a disallowed origin gets the headers but no CORS grant', async () => {
    const origin = await boot(36926, memory(), {
      with: [securityModule],
      options: { default: { max: 1, windowSeconds: 60 } },
      moduleOptions: { security: { cors: { origins: [ORIGIN] } } },
    });
    const call = () =>
      fetch(`${origin}/api/probe/ok`, { headers: { origin: 'https://evil.example' } });
    await call();
    const res = await call();
    expect(res.status).toBe(429);
    expect(headersOf(res)['x-content-type-options']).toBe('nosniff');
    expect(headersOf(res)['access-control-allow-origin']).toBeUndefined();
  });
});
