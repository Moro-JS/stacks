import { afterAll, describe, expect, test } from 'vitest';
import {
  TOKEN,
  bearer,
  type Sample,
  boot,
  closeAll,
  parseExposition,
  scrape,
  url,
  valueOf,
} from './support.js';
import { createRouteMatcher, underPrefix } from '../collector.js';
import { tokensMatch } from '../index.js';

const API = 31411;
const hit = (port: number, path: string, init?: RequestInit) => fetch(url(port, path), init);

afterAll(closeAll);

describe('request metrics', () => {
  test('the counter and the histogram move with requests, labeled by route pattern', async () => {
    await boot({ port: API });
    const before = parseExposition((await scrape(API)).text).samples;
    const labels = { method: 'GET', route: '/api/probe/orgs/:id', status_class: '2xx' };
    expect(valueOf(before, 'http_requests_total', labels)).toBeUndefined();

    for (const id of ['a', 'b', 'c'])
      expect((await hit(API, `/api/probe/orgs/${id}`)).status).toBe(200);
    await hit(API, '/api/probe/slow');

    const { samples, types } = parseExposition((await scrape(API)).text);
    expect(types.get('http_requests_total')).toBe('counter');
    expect(types.get('http_request_duration_seconds')).toBe('histogram');
    expect(valueOf(samples, 'http_requests_total', labels)).toBe(3);
    expect(valueOf(samples, 'http_request_duration_seconds_count', labels)).toBe(3);
    expect(valueOf(samples, 'http_request_duration_seconds_sum', labels)).toBeGreaterThanOrEqual(0);

    const slow = { method: 'GET', route: '/api/probe/slow', status_class: '2xx' };
    expect(valueOf(samples, 'http_requests_total', slow)).toBe(1);
    // 150 ms handler: outside the 0.1 s bucket, inside the 0.25 s one.
    expect(valueOf(samples, 'http_request_duration_seconds_bucket', { ...slow, le: '0.1' })).toBe(
      0
    );
    expect(valueOf(samples, 'http_request_duration_seconds_bucket', { ...slow, le: '0.25' })).toBe(
      1
    );
  });

  test('the raw URL never becomes a label: ids share one series, static routes win over params', async () => {
    await hit(API, '/api/probe/orgs/me');
    await hit(API, '/api/probe/orgs/123456');
    const text = (await scrape(API)).text;
    expect(text).not.toContain('123456');
    const { samples } = parseExposition(text);
    expect(valueOf(samples, 'http_requests_total', { route: '/api/probe/orgs/me' })).toBe(1);
    expect(valueOf(samples, 'http_requests_total', { route: '/api/probe/orgs/:id' })).toBe(4);
  });

  test('404s and unknown paths all land on one "unmatched" series', async () => {
    for (let i = 0; i < 25; i++) await hit(API, `/api/probe/nope-${i}/${Math.random()}`);
    await hit(API, '/totally/unknown?x=1');
    const text = (await scrape(API)).text;
    expect(text).not.toContain('nope-');
    expect(text).not.toContain('totally');
    const { samples } = parseExposition(text);
    const unmatched = samples.filter(
      s => s.name === 'http_requests_total' && s.labels.route === 'unmatched'
    );
    expect(unmatched.length).toBeGreaterThan(0);
    expect(unmatched.reduce((n, s) => n + s.value, 0)).toBe(26);
    expect(unmatched.every(s => s.labels.status_class === '4xx')).toBe(true);
  });

  test('a 5xx is counted under 5xx without leaking the error', async () => {
    const res = await hit(API, '/api/probe/boom');
    expect(res.status).toBe(500);
    const text = (await scrape(API)).text;
    expect(text).not.toContain('internal detail');
    const { samples } = parseExposition(text);
    expect(
      valueOf(samples, 'http_requests_total', { route: '/api/probe/boom', status_class: '5xx' })
    ).toBe(1);
  });

  test('unregistered methods share one OTHER label', async () => {
    await hit(API, '/api/probe/orgs/1', { method: 'PURGE' });
    const { samples } = parseExposition((await scrape(API)).text);
    const methods = new Set(
      samples.filter(s => s.name === 'http_requests_total').map(s => s.labels.method)
    );
    expect(
      [...methods].every(m =>
        ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'OTHER'].includes(m)
      )
    ).toBe(true);
  });

  test('in-flight rises while a request is being handled and returns to zero', async () => {
    const pending = hit(API, '/api/probe/slow');
    await new Promise(resolve => setTimeout(resolve, 50));
    const during = parseExposition((await scrape(API)).text).samples;
    expect(valueOf(during, 'http_requests_in_flight')).toBeGreaterThanOrEqual(1);
    await (await pending).text();
    await new Promise(resolve => setTimeout(resolve, 20));
    const after = parseExposition((await scrape(API)).text).samples;
    expect(valueOf(after, 'http_requests_in_flight')).toBe(0);
  });

  test('the process label identifies the process', async () => {
    const { samples } = parseExposition((await scrape(API)).text);
    expect(samples.every(s => s.labels.stack_process === 'api')).toBe(true);
  });
});

describe('runtime metrics', () => {
  test('memory, CPU, event loop and version are present and sane', async () => {
    const { samples, types } = parseExposition((await scrape(API)).text);
    expect(valueOf(samples, 'process_resident_memory_bytes')).toBeGreaterThan(1e6);
    expect(valueOf(samples, 'nodejs_heap_size_used_bytes')).toBeGreaterThan(0);
    expect(valueOf(samples, 'process_cpu_user_seconds_total')).toBeGreaterThan(0);
    expect(types.get('process_cpu_user_seconds_total')).toBe('counter');
    expect(valueOf(samples, 'nodejs_eventloop_lag_p99_seconds')).toBeGreaterThanOrEqual(0);
    expect(valueOf(samples, 'process_start_time_seconds')).toBeGreaterThan(1.5e9);
    expect(samples.find(s => s.name === 'nodejs_version_info')?.labels.version).toBe(
      process.version
    );
  });

  test('collectRuntime: false leaves only the HTTP metrics', async () => {
    await boot({ port: 31412, config: { collectRuntime: false } });
    const { samples } = parseExposition((await scrape(31412)).text);
    expect(samples.some(s => s.name.startsWith('process_') || s.name.startsWith('nodejs_'))).toBe(
      false
    );
    expect(valueOf(samples, 'http_requests_in_flight')).toBe(0);
  });
});

describe('access', () => {
  test('token mode (the default): no token, a wrong token and a malformed header are 401', async () => {
    for (const headers of [
      {},
      bearer('wrong-token-0123456789abcdef'),
      bearer(TOKEN.slice(0, -1)),
      bearer(`${TOKEN}x`),
      { authorization: TOKEN },
      { authorization: `Basic ${TOKEN}` },
    ] as Record<string, string>[]) {
      const res = await scrape(API, headers);
      expect(res.status).toBe(401);
      expect(res.res.headers.get('www-authenticate')).toMatch(/^Bearer/);
      expect(res.text).not.toContain('http_requests_total');
    }
    expect((await scrape(API, bearer())).status).toBe(200);
  });

  test('the token is not accepted in the query string', async () => {
    const res = await hit(API, `/api/metrics/prometheus?token=${TOKEN}`);
    expect(res.status).toBe(401);
  });

  test('the response has the Prometheus content type and is not cached', async () => {
    const res = await scrape(API);
    expect(res.type).toBe('text/plain; version=0.0.4; charset=utf-8');
    expect(res.res.headers.get('cache-control')).toBe('no-store');
  });

  test('open mode needs no token', async () => {
    await boot({ port: 31413, config: { access: 'open' }, env: { METRICS_TOKEN: undefined } });
    const res = await scrape(31413, {});
    expect(res.status).toBe(200);
    parseExposition(res.text);
  });

  test('token mode refuses to boot without a usable token', async () => {
    for (const METRICS_TOKEN of [undefined, '', 'short']) {
      await expect(boot({ port: 31414, env: { METRICS_TOKEN } })).rejects.toThrow(/METRICS_TOKEN/);
    }
  });

  test('tokensMatch compares whole values', () => {
    expect(tokensMatch('abc', 'abc')).toBe(true);
    expect(tokensMatch('abc', 'abd')).toBe(false);
    expect(tokensMatch('abc', 'abcd')).toBe(false);
    expect(tokensMatch('', 'abc')).toBe(false);
  });
});

describe('exclude', () => {
  test('health routes are not measured by default, nor are scrapes', async () => {
    await boot({ port: 31415 });
    await hit(31415, '/health');
    await hit(31415, '/api/health/ready');
    await hit(31415, '/api/probe/orgs/1');
    const text = (await scrape(31415)).text;
    expect(text).not.toContain('/health');
    expect(text).not.toContain('metrics/prometheus');
    expect(
      valueOf(parseExposition(text).samples, 'http_requests_total', {
        route: '/api/probe/orgs/:id',
      })
    ).toBe(1);
  });

  test('exclude replaces the default list and matches whole path segments', async () => {
    await boot({ port: 31416, config: { exclude: ['/api/probe/orgs'] } });
    await hit(31416, '/api/probe/orgs/1');
    await hit(31416, '/api/probe/orgs/me');
    await hit(31416, '/api/probe/slow');
    await hit(31416, '/health');
    const { samples } = parseExposition((await scrape(31416)).text);
    const routes = samples.filter(s => s.name === 'http_requests_total').map(s => s.labels.route);
    expect(routes).toContain('/api/probe/slow');
    // /health is no longer excluded, and is labeled with its own pattern.
    expect(routes).toContain('/health');
    expect(routes.some(r => r.startsWith('/api/probe/orgs'))).toBe(false);
  });

  test('underPrefix respects segment boundaries', () => {
    expect(underPrefix('/health', '/health')).toBe(true);
    expect(underPrefix('/health/ready', '/health')).toBe(true);
    expect(underPrefix('/healthz', '/health')).toBe(false);
    expect(underPrefix('/api/health', '/api/health/')).toBe(true);
  });
});

describe('options', () => {
  test('prefix, default labels and buckets apply', async () => {
    await boot({
      port: 31417,
      config: {
        prefix: 'shop_',
        defaultLabels: { environment: 'test', region: 'eu "west"' },
        buckets: [0.5, 1],
      },
    });
    await hit(31417, '/api/probe/orgs/1');
    const text = (await scrape(31417)).text;
    const { samples } = parseExposition(text);
    expect(samples.every(s => s.name.startsWith('shop_'))).toBe(true);
    expect(
      valueOf(samples, 'shop_http_requests_total', {
        environment: 'test',
        region: 'eu "west"',
        stack_process: 'api',
        route: '/api/probe/orgs/:id',
      })
    ).toBe(1);
    const les = samples
      .filter(s => s.name === 'shop_http_request_duration_seconds_bucket')
      .map(s => s.labels.le);
    expect(les).toEqual(['0.5', '1', '+Inf']);
  });

  const bad: [string, unknown, RegExp][] = [
    ['unknown option', { acces: 'open' }, /acces|Unrecognized/i],
    ['access value', { access: 'public' }, /access/],
    ['prefix with a space', { prefix: 'my app_' }, /prefix/],
    ['prefix starting with a digit', { prefix: '1app_' }, /prefix/],
    ['empty buckets', { buckets: [] }, /buckets/],
    ['unsorted buckets', { buckets: [1, 0.5] }, /increasing/],
    ['negative bucket', { buckets: [-1, 1] }, /buckets/],
    ['bad label name', { defaultLabels: { 'my-label': 'x' } }, /my-label/],
    ['reserved label', { defaultLabels: { route: 'x' } }, /route/],
    ['non-string label value', { defaultLabels: { a: 1 } }, /defaultLabels/],
    ['exclude without slash', { exclude: ['health'] }, /start with/],
    ['collectRuntime type', { collectRuntime: 'yes' }, /collectRuntime/],
  ];
  test.each(bad)('rejects %s at boot', async (_name, config, message) => {
    await expect(boot({ port: 31418, config: config as Record<string, unknown> })).rejects.toThrow(
      message
    );
  });
});

describe('route matching', () => {
  const match = createRouteMatcher(() => [
    { method: 'GET', path: '/api/x/:id' },
    { method: 'GET', path: '/api/x/me' },
    { method: 'POST', path: '/api/x/:id/items/:item' },
    { method: 'GET', path: '/api/files/*' },
  ]);
  test('static beats param, params and wildcards match, other methods and paths do not', () => {
    expect(match('GET', '/api/x/me')).toBe('/api/x/me');
    expect(match('GET', '/api/x/9')).toBe('/api/x/:id');
    expect(match('HEAD', '/api/x/9')).toBe('/api/x/:id');
    expect(match('POST', '/api/x/9/items/4')).toBe('/api/x/:id/items/:item');
    expect(match('GET', '/api/files/a/b/c')).toBe('/api/files/*');
    expect(match('DELETE', '/api/x/9')).toBeUndefined();
    expect(match('GET', '/api/x/9/extra')).toBeUndefined();
    expect(match('GET', '/other')).toBeUndefined();
  });
});

describe('processes', () => {
  test('a worker serves the metrics on its health listener, with runtime metrics only', async () => {
    await boot({ port: 31419, process: 'worker' });
    expect((await hit(31419, '/health')).status).toBe(200);
    const res = await scrape(31419);
    expect(res.status).toBe(200);
    const { samples } = parseExposition(res.text);
    expect(samples.every(s => s.labels.stack_process === 'worker')).toBe(true);
    expect(valueOf(samples, 'process_resident_memory_bytes')).toBeGreaterThan(0);
    // Module routes are not served on the worker's listener.
    expect((await hit(31419, '/api/probe/orgs/1')).status).toBe(404);
    expect((await scrape(31419, {})).status).toBe(401);
  });
});

describe('jobs', () => {
  test('the worker counts and times every job attempt by job name', async () => {
    const stack = await boot({ port: 31440, process: 'worker' });
    const queue = stack.capabilities.queue!;
    await queue.enqueue('probe.ok', {});
    await queue.enqueue('probe.ok', {});
    await queue.enqueue('probe.fail', {}, { maxAttempts: 1 });
    let samples: Sample[] = [];
    for (let i = 0; i < 100; i++) {
      samples = parseExposition((await scrape(31440)).text).samples;
      const done = samples.find(
        s => s.name === 'jobs_processed_total' && s.labels.job === 'probe.fail'
      );
      if (done) break;
      await new Promise(r => setTimeout(r, 30));
    }
    const value = (name: string, job: string) =>
      samples.find(s => s.name === name && s.labels.job === job)?.value;
    expect(value('jobs_processed_total', 'probe.ok')).toBe(2);
    expect(value('jobs_failed_total', 'probe.ok')).toBeUndefined();
    expect(value('jobs_processed_total', 'probe.fail')).toBe(1);
    expect(value('jobs_failed_total', 'probe.fail')).toBe(1);
    expect(value('job_duration_seconds_count', 'probe.ok')).toBe(2);
    expect(value('job_duration_seconds_count', 'probe.fail')).toBe(1);
    // Never the error text.
    expect((await scrape(31440)).text).not.toContain('job detail');
  });
});
