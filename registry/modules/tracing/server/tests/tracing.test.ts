import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import {
  boot,
  closeAll,
  identityModule,
  registerTelemetry,
  settle,
  spans,
  tenantModule,
  unregisterTelemetry,
  url,
} from './support.js';
import { MISSING_API, createTracingModule } from '../index.js';

const PORT = 31431;
const KIND_SERVER = 1;
const STATUS_ERROR = 2;
const TRACE = '0af7651916cd43dd8448eb211c80319c';
const PARENT = 'b7ad6b7169203331';
const traceparent = `00-${TRACE}-${PARENT}-01`;

const hit = (port: number, path: string, init?: RequestInit) => fetch(url(port, path), init);

beforeAll(async () => {
  await registerTelemetry();
});
afterAll(async () => {
  await closeAll();
  unregisterTelemetry();
});
beforeEach(() => {
  spans.length = 0;
});

describe('server spans', () => {
  beforeAll(async () => {
    await boot({ port: PORT });
  });

  test('one server span per request, named after the route pattern, with http.route', async () => {
    const res = await hit(PORT, '/api/probe/orgs/42?x=1');
    expect(res.status).toBe(200);
    await settle();
    expect(spans).toHaveLength(1);
    const [span] = spans;
    expect(span!.name).toBe('GET /api/probe/orgs/:id');
    expect(span!.kind).toBe(KIND_SERVER);
    expect(span!.attributes['http.route']).toBe('/api/probe/orgs/:id');
    expect(span!.attributes['http.response.status_code']).toBe(200);
    expect(span!.attributes['http.request.method']).toBe('GET');
    expect(span!.ended).toBe(true);
    // The id is in the span's url.path, never in its name.
    expect(span!.name).not.toContain('42');
  });

  test('the span is active inside the route handler, and the span names the owning module', async () => {
    const res = await hit(PORT, '/api/probe/active');
    const body = (await res.json()) as { data: { traceId: string | null } };
    await settle();
    expect(spans).toHaveLength(1);
    expect(body.data.traceId).toBe(spans[0]!.traceId);
    expect(spans[0]!.attributes['moro.stack.module']).toBe('probe');
    expect(spans[0]!.attributes['moro.stack.process']).toBe('api');
  });

  test('concurrent requests keep separate traces', async () => {
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        hit(PORT, '/api/probe/active').then(r => r.json() as Promise<any>)
      )
    );
    await settle();
    const ids = results.map(r => r.data.traceId);
    expect(new Set(ids).size).toBe(12);
    expect(new Set(spans.map(s => s.traceId)).size).toBe(12);
  });

  test('an unknown path is a span named by the method only, not the raw URL', async () => {
    const res = await hit(PORT, '/api/probe/definitely/not/here');
    expect(res.status).toBe(404);
    await settle();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.name).toBe('GET');
    expect(spans[0]!.attributes['http.route']).toBeUndefined();
    expect(spans[0]!.attributes['moro.stack.module']).toBe('probe');
  });

  test('health routes get no span by default', async () => {
    await hit(PORT, '/health');
    await hit(PORT, '/api/health/ready');
    await settle();
    expect(spans).toHaveLength(0);
    // A spans-recording request afterwards is not parented to a left-over context.
    await hit(PORT, '/api/probe/orgs/1');
    await settle();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.parentSpanId).toBeUndefined();
  });
});

describe('ignore', () => {
  test('a custom list replaces the default and matches whole path segments', async () => {
    await boot({ port: PORT + 1, config: { ignore: ['/api/probe/orgs'] } });
    await hit(PORT + 1, '/api/probe/orgs/1');
    await hit(PORT + 1, '/api/probe/active');
    await hit(PORT + 1, '/health');
    await settle();
    expect(spans.map(s => s.name).sort()).toEqual(['GET /api/probe/active', 'GET /health']);
  });
});

describe('propagation', () => {
  test('an incoming traceparent is continued by default', async () => {
    await hit(PORT, '/api/probe/orgs/1', { headers: { traceparent } });
    await settle();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.traceId).toBe(TRACE);
    expect(spans[0]!.parentSpanId).toBe(PARENT);
  });

  test('propagate: false ignores it and starts a new trace', async () => {
    await boot({ port: PORT + 2, config: { propagate: false } });
    await hit(PORT + 2, '/api/probe/orgs/1', { headers: { traceparent } });
    await settle();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.traceId).not.toBe(TRACE);
    expect(spans[0]!.parentSpanId).toBeUndefined();
  });

  test('a malformed traceparent starts a new trace', async () => {
    await hit(PORT, '/api/probe/orgs/1', { headers: { traceparent: 'not-a-trace' } });
    await settle();
    expect(spans[0]!.parentSpanId).toBeUndefined();
  });
});

describe('errors', () => {
  test('a 500 records an exception and marks the span as an error, without the body', async () => {
    const secret = 'card-4242-4242-4242-4242';
    const res = await hit(PORT, '/api/probe/boom', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ card: secret }),
    });
    expect(res.status).toBe(500);
    await settle();
    expect(spans).toHaveLength(1);
    const span = spans[0]!;
    expect(span.status.code).toBe(STATUS_ERROR);
    expect(span.attributes['http.response.status_code']).toBe(500);
    expect(span.attributes['error.type']).toBe('500');
    const exceptions = span.events.filter(e => e.name === 'exception');
    expect(exceptions).toHaveLength(1);
    // The real error behind the generic 500: type, message and stack; never the request body.
    const attributes = exceptions[0]!.attributes!;
    expect(attributes['exception.type']).toBe('Error');
    expect(attributes['exception.message']).toBe('internal detail');
    expect(String(attributes['exception.stacktrace'])).toMatch(/internal detail[\s\S]*at /);
    expect(JSON.stringify(spans)).not.toContain(secret);
    // ... and none of it reached the client.
    expect(await res.text()).not.toContain('internal detail');
  });

  test('a 4xx is not an error and records no exception', async () => {
    await hit(PORT, '/api/probe/nothing');
    await settle();
    expect(spans[0]!.status.code).not.toBe(STATUS_ERROR);
    expect(spans[0]!.events).toHaveLength(0);
  });

  test('recordErrors: false keeps the error status but records no exception', async () => {
    await boot({ port: PORT + 3, config: { recordErrors: false } });
    await hit(PORT + 3, '/api/probe/boom', { method: 'POST' });
    await settle();
    expect(spans[0]!.status.code).toBe(STATUS_ERROR);
    expect(spans[0]!.events).toHaveLength(0);
  });
});

describe('attributes', () => {
  test('static attributes and serviceName are on every span', async () => {
    await boot({
      port: PORT + 4,
      config: {
        serviceName: 'shop-api',
        attributes: { 'deployment.environment': 'test', build: 7, canary: false },
      },
    });
    await hit(PORT + 4, '/api/probe/orgs/1');
    await settle();
    expect(spans[0]!.attributes).toMatchObject({
      'service.name': 'shop-api',
      'deployment.environment': 'test',
      build: 7,
      canary: false,
    });
  });

  test('user id is off by default and on with userId; the organization id follows the tenant', async () => {
    await boot({ port: PORT + 5, extra: [identityModule, tenantModule] });
    await hit(PORT + 5, '/api/probe/orgs/1', { headers: { 'x-user': 'u-1', 'x-org': 'org-9' } });
    await settle();
    expect(spans[0]!.attributes['moro.stack.org_id']).toBe('org-9');
    expect(spans[0]!.attributes['enduser.id']).toBeUndefined();

    spans.length = 0;
    await boot({ port: PORT + 6, config: { userId: true }, extra: [identityModule, tenantModule] });
    await hit(PORT + 6, '/api/probe/orgs/1', { headers: { 'x-user': 'u-1', 'x-org': 'org-9' } });
    await hit(PORT + 6, '/api/probe/orgs/2');
    await settle();
    expect(spans[0]!.attributes['enduser.id']).toBe('u-1');
    expect(spans[1]!.attributes['enduser.id']).toBeUndefined();
    expect(spans[1]!.attributes['moro.stack.org_id']).toBeUndefined();
  });

  test('without identity or tenancy installed, userId and the org attribute are simply absent', async () => {
    await boot({ port: PORT + 7, config: { userId: true } });
    await hit(PORT + 7, '/api/probe/orgs/1', { headers: { 'x-user': 'u-1' } });
    await settle();
    expect(spans[0]!.attributes['enduser.id']).toBeUndefined();
    expect(spans[0]!.attributes['moro.stack.org_id']).toBeUndefined();
  });
});

describe('options', () => {
  const bad: [string, unknown, RegExp][] = [
    ['unknown option', { propagation: false }, /propagation|Unrecognized/i],
    ['empty serviceName', { serviceName: '' }, /serviceName/],
    ['ignore without slash', { ignore: ['health'] }, /start with/],
    ['recordErrors type', { recordErrors: 'yes' }, /recordErrors/],
    ['attribute value type', { attributes: { a: { nested: true } } }, /attributes/],
    ['attribute empty key', { attributes: { '': 'x' } }, /attributes/],
    ['propagate type', { propagate: 1 }, /propagate/],
    ['userId type', { userId: 'on' }, /userId/],
  ];
  test.each(bad)('rejects %s at boot', async (_name, config, message) => {
    await expect(
      boot({ port: PORT + 8, config: config as Record<string, unknown> })
    ).rejects.toThrow(message);
  });
});

describe('without the OpenTelemetry API', () => {
  test('boot fails with a message that says what to install', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'tracing-no-otel-'));
    try {
      const absent = createTracingModule({ resolveFrom: empty });
      await expect(boot({ port: PORT + 9, module: absent })).rejects.toThrow(MISSING_API);
      await expect(boot({ port: PORT + 9, module: absent })).rejects.toThrow(
        /npm install @opentelemetry\/api/
      );
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });
});
