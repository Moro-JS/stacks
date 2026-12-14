// Helpers for the metrics tests: a stack with a small test module, and a parser for the
// Prometheus text format that fails on anything a scraper would reject.
import { createStack, defineModule, type KitLogger, type Stack } from '@morojs/stacks/kit';
import * as db from '@stack/db';
import metrics from '../index.js';

export const TOKEN = 'metrics-test-token-0123456789';
export const silent: KitLogger = { debug() {}, info() {}, warn() {}, error() {} };

export const probe = defineModule({
  manifest: {
    name: 'probe',
    version: '1.0.0',
    kind: 'feature',
    description: 'Routes the metrics tests call.',
    stacks: '^1.1.0',
    publisher: 'test',
    license: 'MIT',
    server: { runs: ['api', 'worker', 'realtime'] },
  },
  setup(ctx) {
    ctx.route({
      method: 'GET',
      path: '/orgs/me',
      auth: 'public',
      handler: async () => ({ me: true }),
    });
    ctx.route({
      method: 'GET',
      path: '/orgs/:id',
      auth: 'public',
      handler: async req => ({ id: req.params?.id }),
    });
    ctx.worker('probe.ok', async () => {});
    ctx.worker('probe.fail', async () => {
      throw new Error('job detail');
    });
    ctx.route({
      method: 'GET',
      path: '/slow',
      auth: 'public',
      handler: async () => {
        await new Promise(resolve => setTimeout(resolve, 150));
        return { slow: true };
      },
    });
    ctx.route({
      method: 'GET',
      path: '/boom',
      auth: 'public',
      handler: async () => {
        throw new Error('internal detail');
      },
    });
  },
});

export const running: Stack[] = [];

export async function boot(options: {
  port: number;
  process?: 'api' | 'worker' | 'realtime';
  config?: Record<string, unknown>;
  env?: Record<string, string | undefined>;
  probeFirst?: boolean;
}): Promise<Stack> {
  const modules = options.probeFirst === false ? [metrics, probe] : [probe, metrics];
  const stack = await createStack({
    process: options.process ?? 'api',
    modules,
    db,
    roles: {},
    logger: silent,
    config: { modules: { metrics: options.config ?? {} } },
    env: { DATABASE_URL: process.env.DATABASE_URL, METRICS_TOKEN: TOKEN, ...options.env },
  });
  running.push(stack);
  await stack.listen(options.port);
  return stack;
}

export async function closeAll(): Promise<void> {
  for (const s of running.splice(0)) await s.close();
}

export const url = (port: number, path: string): string => `http://127.0.0.1:${port}${path}`;
export const bearer = (token = TOKEN): Record<string, string> => ({
  authorization: `Bearer ${token}`,
});

export async function scrape(port: number, headers: Record<string, string> = bearer()) {
  const res = await fetch(url(port, '/api/metrics/prometheus'), { headers });
  return {
    status: res.status,
    type: res.headers.get('content-type') ?? '',
    text: await res.text(),
    res,
  };
}

export interface Sample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

/**
 * Parses the Prometheus text exposition format strictly. Throws on a malformed line, a sample
 * with no TYPE line, a histogram whose buckets decrease or whose +Inf bucket differs from its
 * count.
 */
export function parseExposition(text: string): { samples: Sample[]; types: Map<string, string> } {
  if (!text.endsWith('\n')) throw new Error('the exposition must end with a newline');
  const types = new Map<string, string>();
  const samples: Sample[] = [];
  const line = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})? (\S+)$/;
  for (const raw of text.slice(0, -1).split('\n')) {
    if (raw === '') throw new Error('blank line in the exposition');
    if (raw.startsWith('# HELP ')) continue;
    if (raw.startsWith('# TYPE ')) {
      const [, name, type] =
        /^# TYPE (\S+) (counter|gauge|histogram|summary|untyped)$/.exec(raw) ?? [];
      if (!name) throw new Error(`bad TYPE line: ${raw}`);
      if (types.has(name)) throw new Error(`duplicate TYPE for ${name}`);
      types.set(name, type!);
      continue;
    }
    if (raw.startsWith('#')) continue;
    const m = line.exec(raw);
    if (!m) throw new Error(`bad sample line: ${raw}`);
    const labels: Record<string, string> = {};
    if (m[2]) {
      const pair = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"(?:,|$)/y;
      let at = 0;
      while (at < m[2].length) {
        pair.lastIndex = at;
        const p = pair.exec(m[2]);
        if (!p) throw new Error(`bad labels: ${raw}`);
        labels[p[1]!] = p[2]!.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
        at = pair.lastIndex;
      }
    }
    const value = m[3] === '+Inf' ? Infinity : Number(m[3]);
    if (Number.isNaN(value) && m[3] !== 'NaN') throw new Error(`bad value: ${raw}`);
    const base = m[1]!.replace(/_(bucket|sum|count)$/, '');
    if (!types.has(m[1]!) && !(types.get(base) === 'histogram')) {
      throw new Error(`sample before its TYPE line: ${raw}`);
    }
    samples.push({ name: m[1]!, labels, value });
  }

  // Histogram sanity: cumulative buckets never decrease; +Inf equals the count.
  for (const [name, type] of types) {
    if (type !== 'histogram') continue;
    const groups = new Map<string, Sample[]>();
    for (const s of samples.filter(x => x.name === `${name}_bucket`)) {
      const { le: _le, ...rest } = s.labels;
      const key = JSON.stringify(rest);
      groups.set(key, [...(groups.get(key) ?? []), s]);
    }
    for (const [key, buckets] of groups) {
      let last = -1;
      for (const b of buckets) {
        if (b.value < last) throw new Error(`${name} buckets decrease`);
        last = b.value;
      }
      const inf = buckets.find(b => b.labels.le === '+Inf');
      const count = samples.find(
        s => s.name === `${name}_count` && JSON.stringify(s.labels) === key
      );
      if (!inf || !count || inf.value !== count.value) {
        throw new Error(`${name}: +Inf bucket and _count disagree`);
      }
    }
  }
  return { samples, types };
}

export const valueOf = (
  samples: Sample[],
  name: string,
  labels: Record<string, string> = {}
): number | undefined =>
  samples.find(s => s.name === name && Object.entries(labels).every(([k, v]) => s.labels[k] === v))
    ?.value;
