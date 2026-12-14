import { afterAll, describe, expect, test } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { dbProvider, feature, project } from './helpers/cli-project.js';
import { gen } from '../../src/cli/gen/index.js';
import { chartName, genHelm, projectValues } from '../../src/cli/gen/helm.js';
import { parseArgs } from '../../src/cli/args.js';
import { deployImages, linkedTarballs } from '../../src/cli/deploy.js';

const hasHelm = spawnSync('helm', ['version', '--short']).status === 0;
const helmTest = hasHelm ? test : test.skip;

const redis = feature('cache-redis', {
  kind: 'provider',
  slot: 'cache',
  provides: ['cache'],
  env: {
    REDIS_URL: { required: true, secret: true, description: 'Redis connection URL' },
    CACHE_PREFIX: { default: 'cache:', description: 'Key prefix' },
  },
  services: {
    redis: {
      image: 'redis:7',
      port: 6379,
      healthcheck: 'redis-cli ping',
      publishes: { REDIS_URL: 'redis://{host}:{port}' },
    },
  },
});

/** A database provider that publishes its connection string, like the registry's. */
function publishingDb(dialect: 'postgres' | 'mysql') {
  const base = dbProvider(dialect);
  const [name, svc] = Object.entries(base.manifest.services as Record<string, any>)[0];
  return {
    ...base,
    manifest: {
      ...base.manifest,
      services: {
        [name]: {
          ...svc,
          publishes: {
            DATABASE_URL:
              dialect === 'postgres'
                ? 'postgres://app:app@{host}:{port}/app'
                : 'mysql://root:app@{host}:{port}/app',
          },
        },
      },
    },
  };
}

const authLike = feature('authx', {
  requires: ['db'],
  env: {
    AUTHX_SECRET: { required: true, secret: true, generate: true, description: 'Signs sessions' },
    AUTHX_OPTIONAL_SECRET: { secret: true },
    AUTHX_RATE: { default: '100', description: 'Requests per window' },
    AUTHX_CLIENT_ID: { description: 'OAuth client id' },
    AUTHX_FROM: { required: true, description: 'Sender address' },
  },
});

const realtime = feature('realtime', { provides: ['realtime'], requires: ['db'] });

async function sample(
  extra: Parameters<typeof project>[0] = {},
  database: 'postgres' | 'mysql' = 'postgres'
) {
  return project({
    database,
    synthetic: [publishingDb(database), authLike, ...(extra.synthetic ?? [])],
  });
}

const doc = (yaml: string, kind: string, name: string): string => {
  const found = yaml
    .split(/^---$/m)
    .find(
      d =>
        new RegExp(`^kind: ${kind}$`, 'm').test(d) && new RegExp(`^  name: ${name}$`, 'm').test(d)
    );
  if (!found) throw new Error(`no ${kind} ${name} in:\n${yaml}`);
  return found;
};
const kinds = (yaml: string): string[] =>
  [...yaml.matchAll(/^kind: (\S+)$/gm)].map(m => m[1]).sort();

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

/** Writes the chart to a temp folder so `helm` can read it. */
async function chartDir(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'stacks-helm-'));
  dirs.push(root);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return join(root, 'deploy/helm');
}

function helm(args: string[]): { code: number; out: string; err: string } {
  const r = spawnSync('helm', args, { encoding: 'utf8' });
  return { code: r.status ?? 1, out: r.stdout, err: r.stderr };
}

const SECRETS = [
  '--set',
  'secrets.AUTHX_SECRET=s3cret',
  '--set',
  'secrets.DATABASE_URL=postgres://x',
  '--set',
  'config.AUTHX_FROM=a@b.c',
];

describe('genHelm', () => {
  test('writes the chart files and is deterministic', async () => {
    const p = await sample();
    const a = genHelm(p);
    expect(Object.keys(a).sort()).toEqual([
      'deploy/helm/Chart.yaml',
      'deploy/helm/templates/_helpers.tpl',
      'deploy/helm/templates/api.yaml',
      'deploy/helm/templates/backing-services.yaml',
      'deploy/helm/templates/configmap.yaml',
      'deploy/helm/templates/ingress.yaml',
      'deploy/helm/templates/migrate.yaml',
      'deploy/helm/templates/secret.yaml',
      'deploy/helm/templates/web.yaml',
      'deploy/helm/templates/worker.yaml',
      'deploy/helm/values.yaml',
    ]);
    expect(genHelm(p)).toEqual(a);
    expect(a['deploy/helm/Chart.yaml']).toContain('name: "my-app"');
  });

  test('values.yaml lists non-secret keys with their defaults and holds no secret values', async () => {
    const p = await sample();
    const values = genHelm(p)['deploy/helm/values.yaml'];
    expect(values).toContain('  AUTHX_RATE: "100"');
    expect(values).toContain('  # AUTHX_CLIENT_ID: ""');
    expect(values).toContain('  # AUTHX_FROM: ""  (required)');
    expect(values).toContain('secrets: {}');
    expect(values).toContain('#   AUTHX_SECRET: ""  (required)');
    // The local development connection string of the provider is not a deployment default.
    expect(values).not.toContain('postgres://');
    expect(values).not.toContain('localhost');
    expect(values).toContain('enabled: false');
  });

  test('every secret key is in the Secret template, none in the ConfigMap', async () => {
    const p = await sample();
    const files = genHelm(p);
    const secret = files['deploy/helm/templates/secret.yaml'];
    for (const key of ['AUTHX_SECRET', 'AUTHX_OPTIONAL_SECRET', 'DATABASE_URL']) {
      expect(secret).toContain(`${key}:`);
      expect(files['deploy/helm/templates/configmap.yaml']).not.toContain(key);
    }
    expect(files['deploy/helm/templates/configmap.yaml']).not.toContain('AUTHX_RATE');
    expect(files['deploy/helm/values.yaml']).toContain('AUTHX_RATE');
    // A required secret fails the render when it is missing instead of deploying empty.
    expect(secret).toContain('secrets.AUTHX_SECRET is required');
    expect(secret).not.toContain('secrets.AUTHX_OPTIONAL_SECRET is required');
  });

  test('realtime exists only when a module provides it, and the ingress follows', async () => {
    const without = genHelm(await sample());
    expect(without['deploy/helm/templates/realtime.yaml']).toBeUndefined();
    expect(without['deploy/helm/templates/ingress.yaml']).not.toContain('/api/realtime');
    expect(without['deploy/helm/values.yaml']).not.toContain('separate');

    const withIt = genHelm(await sample({ synthetic: [realtime] }));
    expect(withIt['deploy/helm/templates/realtime.yaml']).toContain('.Values.realtime.separate');
    expect(withIt['deploy/helm/templates/ingress.yaml']).toContain('/api/realtime');
    expect(withIt['deploy/helm/values.yaml']).toContain('separate: false');
  });

  test('backing services: one entry per service, shared services once, with their data volume', async () => {
    const p = await project({
      synthetic: [
        publishingDb('postgres'),
        redis,
        feature('cache-redis-2', {
          ...redis.manifest,
          name: 'pubsub-redis',
          slot: 'pubsub',
          provides: ['pubsub'],
        }),
      ],
    });
    const yaml = genHelm(p)['deploy/helm/templates/backing-services.yaml'];
    expect(yaml.match(/kind: Deployment/g)).toHaveLength(2);
    expect(yaml.match(/kind: PersistentVolumeClaim/g)).toHaveLength(2);
    expect(yaml.match(/kind: Service/g)).toHaveLength(2);
    expect(yaml).toContain('mountPath: /var/lib/postgresql/data');
    expect(yaml).toContain('mountPath: /data');
    expect(yaml).toContain('image: "redis:7"');
    expect(yaml).toContain('pg_isready -U app -d app');
  });

  test('no providers with services: no backing template', async () => {
    const p = await project({ synthetic: [feature('plain')] });
    expect(genHelm(p)['deploy/helm/templates/backing-services.yaml']).toBeUndefined();
  });

  test('chart names are DNS-safe', () => {
    expect(chartName('My_App.v2')).toBe('my-app-v2');
    expect(chartName('@scope/x')).toBe('scope-x');
    expect(chartName('---')).toBe('app');
  });

  test('two providers declaring one service with different images is an error', async () => {
    const other = feature('cache-other', {
      ...redis.manifest,
      name: 'cache-other',
      services: { redis: { image: 'redis:6', port: 6379 } },
    });
    const p = await project({ synthetic: [redis, other] });
    expect(() => genHelm(p)).toThrow(
      /"cache-other" and "cache-redis" both declare the service "redis" and differ in "healthcheck"/
    );
  });

  test('identical declarations of one service produce one service and one published key', async () => {
    const twin = feature('pubsub-redis', { ...redis.manifest, name: 'pubsub-redis' });
    const p = await project({ synthetic: [redis, twin] });
    const files = genHelm(p);
    const backing = files['deploy/helm/templates/backing-services.yaml'];
    expect(backing.match(/image: "redis:7"/g)).toHaveLength(1);
    const all = Object.values(files).join('\n');
    expect(all.match(/\bREDIS_URL\b/g)?.length).toBe(
      Object.values(genHelm(await project({ synthetic: [redis] })))
        .join('\n')
        .match(/\bREDIS_URL\b/g)?.length
    );
  });
});

describe('projectValues', () => {
  test('image names, host, replicas and a placeholder for every secret', async () => {
    const p = await sample();
    const v = projectValues(p);
    expect(v).toContain('repository: "my-app-server"');
    expect(v).toContain('repository: "my-app-web"');
    expect(v).toContain('host: "my-app.example.com"');
    expect(v).toMatch(/api:\n {2}replicas: 2/);
    expect(v).toContain('  AUTHX_SECRET: ""');
    expect(v).toContain('  AUTHX_OPTIONAL_SECRET: ""  # optional');
    expect(v).toContain('  DATABASE_URL: ""');
    expect(v).not.toMatch(/AUTHX_SECRET: "[^"]/);
  });
});

describe('gen writes the chart and never the project values', () => {
  test('writes deploy/helm, leaves deploy/values.yaml alone, --check agrees, stale files go', async () => {
    const p = await sample({ synthetic: [realtime] });
    const first = await gen(p);
    expect(first.written).toContain('deploy/helm/templates/api.yaml');
    expect(first.written).toContain('deploy/helm/templates/realtime.yaml');
    expect(existsSync(join(p.root, 'deploy/values.yaml'))).toBe(false);

    await mkdir(join(p.root, 'deploy'), { recursive: true });
    await writeFile(join(p.root, 'deploy/values.yaml'), 'host: mine.example.com\n');
    const second = await gen(p);
    expect(second.written).toEqual([]);
    expect(await readFile(join(p.root, 'deploy/values.yaml'), 'utf8')).toBe(
      'host: mine.example.com\n'
    );
    expect((await gen(p, { check: true })).written).toEqual([]);

    // Removing the realtime module removes its template.
    p.modules = p.modules.filter(m => m.name !== 'realtime');
    p.stack.modules = p.stack.modules.filter(m => m !== 'realtime');
    const third = await gen(p);
    expect(third.deleted).toContain('deploy/helm/templates/realtime.yaml');
    expect(existsSync(join(p.root, 'deploy/helm/templates/realtime.yaml'))).toBe(false);
  });
});

const metrics = feature('metrics', {
  env: {
    METRICS_TOKEN: { secret: true, generate: true, description: 'Bearer token for scrapers' },
  },
});

describe('scraping support', () => {
  test('every unit has podAnnotations, and only a project with metrics gets the monitors', async () => {
    const plain = genHelm(await sample({ synthetic: [realtime] }));
    const values = plain['deploy/helm/values.yaml'];
    for (const unit of ['api', 'web', 'worker', 'realtime']) {
      expect(values).toMatch(new RegExp(`^${unit}:\\n(?:  .*\\n)*?  podAnnotations: \\{\\}$`, 'm'));
    }
    expect(Object.keys(plain)).not.toContain('deploy/helm/templates/metrics.yaml');
    expect(values).not.toContain('serviceMonitor');

    const withMetrics = genHelm(await sample({ synthetic: [metrics] }));
    const v = withMetrics['deploy/helm/values.yaml'];
    expect(v).toMatch(/^metrics:\n {2}# .*\n {2}serviceMonitor:\n {4}enabled: false/m);
    expect(v).toMatch(/podMonitor:\n {4}enabled: false/);
    const t = withMetrics['deploy/helm/templates/metrics.yaml'];
    expect(t).toContain('kind: ServiceMonitor');
    expect(t).toContain('kind: PodMonitor');
    expect(t).toContain('key: METRICS_TOKEN');
    expect(t).toContain('path: /api/metrics/prometheus');
  });

  test('a project without metrics gets the same templates as before, apart from podAnnotations', async () => {
    const files = genHelm(await sample());
    expect(Object.keys(files).filter(f => f.includes('metrics'))).toEqual([]);
    expect(files['deploy/helm/templates/api.yaml']).toContain('.Values.api.podAnnotations');
    expect(files['deploy/helm/templates/web.yaml']).toContain('.Values.web.podAnnotations');
    expect(files['deploy/helm/templates/worker.yaml']).toContain('.Values.worker.podAnnotations');
  });

  helmTest('nothing is rendered until the monitors are switched on', async () => {
    const dir = await chartDir(genHelm(await sample({ synthetic: [metrics] })));
    const base = [...SECRETS, '--set', 'secrets.METRICS_TOKEN=0123456789abcdef'];
    expect(kinds(helm(['template', 'rel', dir, ...base]).out)).not.toContain('ServiceMonitor');
    expect(kinds(helm(['template', 'rel', dir, ...base]).out)).not.toContain('PodMonitor');

    const on = helm([
      'template',
      'rel',
      dir,
      ...base,
      '--set',
      'metrics.serviceMonitor.enabled=true',
      '--set',
      'metrics.podMonitor.enabled=true',
    ]);
    expect(on.code).toBe(0);
    const service = doc(on.out, 'ServiceMonitor', 'rel-my-app-api');
    expect(service).toContain('app.kubernetes.io/component: api');
    expect(service).toContain('app.kubernetes.io/instance: rel');
    expect(service).toMatch(/port: http\n\s+path: \/api\/metrics\/prometheus/);
    expect(service).toContain('credentials: { name: rel-my-app-secret, key: METRICS_TOKEN }');
    const pods = doc(on.out, 'PodMonitor', 'rel-my-app-worker');
    expect(pods).toContain('app.kubernetes.io/component: worker');
    expect(pods).toContain('podMetricsEndpoints:');

    // An existing Secret replaces the chart's own.
    const existing = helm([
      'template',
      'rel',
      dir,
      ...base,
      '--set',
      'metrics.serviceMonitor.enabled=true',
      '--set',
      'existingSecret=mine',
    ]);
    expect(doc(existing.out, 'ServiceMonitor', 'rel-my-app-api')).toContain(
      'name: mine, key: METRICS_TOKEN'
    );
  });

  helmTest('podAnnotations land on the pods of their unit only', async () => {
    const dir = await chartDir(genHelm(await sample()));
    const r = helm([
      'template',
      'rel',
      dir,
      ...SECRETS,
      '--set-string',
      'api.podAnnotations.prometheus\\.io/scrape=true',
      '--set-string',
      'web.podAnnotations.team=web',
    ]);
    expect(r.code).toBe(0);
    const api = doc(r.out, 'Deployment', 'rel-my-app-api');
    expect(api).toContain('prometheus.io/scrape: "true"');
    expect(api).toContain('checksum/config');
    const web = doc(r.out, 'Deployment', 'rel-my-app-web');
    expect(web).toContain('team: web');
    expect(doc(r.out, 'Deployment', 'rel-my-app-worker')).not.toContain('prometheus.io/scrape');
  });
});

describe('the chart under helm', () => {
  helmTest('lints and renders for postgres and mysql', async () => {
    for (const database of ['postgres', 'mysql'] as const) {
      const p = await sample({}, database);
      const dir = await chartDir(genHelm(p));
      const lint = helm(['lint', dir, ...SECRETS]);
      expect(lint.err + lint.out).toMatch(/0 chart\(s\) failed/);
      const r = helm(['template', 'rel', dir, ...SECRETS]);
      expect(r.err).toBe('');
      expect(r.code).toBe(0);
    }
  });

  helmTest('a required secret that is not given stops the render', async () => {
    const dir = await chartDir(genHelm(await sample()));
    const r = helm(['template', 'rel', dir, '--set', 'config.AUTHX_FROM=a@b.c']);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('secrets.AUTHX_SECRET is required');
    const noFrom = helm([
      'template',
      'rel',
      dir,
      '--set',
      'secrets.AUTHX_SECRET=x',
      '--set',
      'secrets.DATABASE_URL=x',
    ]);
    expect(noFrom.err).toContain('config.AUTHX_FROM is required');
  });

  helmTest('units, probes, shutdown settings and the migrate hook', async () => {
    const dir = await chartDir(genHelm(await sample({ synthetic: [realtime] })));
    const out = helm(['template', 'rel', dir, ...SECRETS, '--set', 'host=app.example.com']).out;

    expect(kinds(out)).toEqual(
      [
        'ConfigMap',
        'Deployment',
        'Deployment',
        'Deployment',
        'HorizontalPodAutoscaler',
        'HorizontalPodAutoscaler',
        'Ingress',
        'Job',
        'Secret',
        'Service',
        'Service',
        'ConfigMap',
        'Secret',
      ].sort()
    );
    const api = doc(out, 'Deployment', 'rel-my-app-api');
    expect(api).toContain('{ path: /health/ready, port: http }');
    expect(api).toContain('{ path: /health, port: http }');
    expect(api).toContain('terminationGracePeriodSeconds: 40');
    expect(api).toMatch(/name: TRUST_PROXY\n\s+value: "1"/);
    expect(api).toMatch(/name: LOG_LEVEL\n\s+value: "info"/);
    expect(api).toMatch(/preStop:\n\s+exec:\n\s+command: \["sleep", "10"\]/);
    expect(api).toContain('maxUnavailable: 0');
    expect(api).toContain('runAsNonRoot: true');
    expect(api).toMatch(/requests:\n\s+cpu: 50m/);
    expect(api).toContain('checksum/config:');
    expect(api).not.toContain('replicas:');

    const worker = doc(out, 'Deployment', 'rel-my-app-worker');
    expect(worker).toContain('replicas: 1');
    expect(worker).toContain('containerPort: 3001');
    expect(worker).toMatch(/name: HEALTH_PORT\n\s+value: "3001"/);
    expect(worker).toContain('dist/worker.js');
    expect(worker).not.toContain('preStop');

    const web = doc(out, 'Deployment', 'rel-my-app-web');
    expect(web).toContain('name: API_INTERNAL_URL');
    expect(web).toContain('"http://rel-my-app-api:3000"');
    expect(web).not.toContain('secretRef');

    // The migrate Job and the config it reads are hooks, config first, and the Job is not retried.
    const job = doc(out, 'Job', 'rel-my-app-migrate');
    expect(job).toContain('helm.sh/hook: pre-install,pre-upgrade');
    expect(job).toContain('backoffLimit: 0');
    expect(job).toContain('restartPolicy: Never');
    expect(job).toContain('dist/migrate.js');
    const weight = (d: string): number => Number(/hook-weight: "(-?\d+)"/.exec(d)![1]);
    const hookCm = doc(out, 'ConfigMap', 'rel-my-app-migrate-env');
    const hookSecret = doc(out, 'Secret', 'rel-my-app-migrate-secret');
    expect(weight(hookCm)).toBeLessThan(weight(job));
    expect(weight(hookSecret)).toBeLessThan(weight(job));
    expect(job).toContain('name: rel-my-app-migrate-env');
    expect(job).toContain('name: rel-my-app-migrate-secret');
    // The release's own copies are not hooks.
    expect(doc(out, 'Secret', 'rel-my-app-secret')).not.toContain('helm.sh/hook');
    expect(doc(out, 'ConfigMap', 'rel-my-app-env')).not.toContain('helm.sh/hook');

    // Realtime is off until asked for.
    expect(out).not.toContain('rel-my-app-realtime');
  });

  helmTest(
    'config and secrets: defaults and the host reach the ConfigMap, values the Secret',
    async () => {
      const dir = await chartDir(genHelm(await sample()));
      const out = helm(['template', 'rel', dir, ...SECRETS, '--set', 'host=app.example.com']).out;
      const cm = doc(out, 'ConfigMap', 'rel-my-app-env');
      expect(cm).toContain('APP_URL: "http://app.example.com"');
      expect(cm).toContain('AUTHX_RATE: "100"');
      expect(cm).toContain('AUTHX_FROM: "a@b.c"');
      expect(cm).not.toContain('s3cret');
      const secret = doc(out, 'Secret', 'rel-my-app-secret');
      expect(secret).toContain('AUTHX_SECRET: "s3cret"');
      expect(secret).toContain('DATABASE_URL: "postgres://x"');
      expect(secret).not.toContain('AUTHX_OPTIONAL_SECRET');

      const https = helm([
        'template',
        'rel',
        dir,
        ...SECRETS,
        '--set',
        'host=app.example.com',
        '--set',
        'ingress.tls[0].secretName=t',
      ]).out;
      expect(doc(https, 'ConfigMap', 'rel-my-app-env')).toContain(
        'APP_URL: "https://app.example.com"'
      );
    }
  );

  helmTest('an existing Secret replaces the generated one', async () => {
    const dir = await chartDir(genHelm(await sample()));
    const out = helm([
      'template',
      'rel',
      dir,
      '--set',
      'existingSecret=mine',
      '--set',
      'config.AUTHX_FROM=a@b.c',
    ]).out;
    expect(out).not.toContain('name: rel-my-app-secret');
    expect(out).not.toContain('rel-my-app-migrate-secret');
    expect(doc(out, 'Deployment', 'rel-my-app-api')).toContain('name: mine');
    expect(doc(out, 'Job', 'rel-my-app-migrate')).toContain('name: mine');
  });

  helmTest(
    'ingress: /api to the api, everything else to the web, realtime first when separate',
    async () => {
      const dir = await chartDir(genHelm(await sample({ synthetic: [realtime] })));
      const plain = helm([
        'template',
        'rel',
        dir,
        ...SECRETS,
        '--set',
        'host=h.example.com',
        '--set',
        'ingress.className=traefik',
      ]).out;
      const ing = doc(plain, 'Ingress', 'rel-my-app');
      expect(ing).toContain('ingressClassName: traefik');
      expect(ing).toContain('host: "h.example.com"');
      expect(ing.indexOf('path: /api')).toBeLessThan(ing.indexOf('path: /\n'));
      expect(ing).toContain('name: rel-my-app-api');
      expect(ing).toContain('name: rel-my-app-web');
      expect(ing).not.toContain('/api/realtime');

      const sep = helm(['template', 'rel', dir, ...SECRETS, '--set', 'realtime.separate=true']).out;
      const ing2 = doc(sep, 'Ingress', 'rel-my-app');
      expect(ing2.indexOf('path: /api/realtime')).toBeGreaterThan(-1);
      expect(ing2).toContain('name: rel-my-app-realtime');
      const rt = doc(sep, 'Deployment', 'rel-my-app-realtime');
      expect(rt).toContain('dist/realtime.js');
      expect(rt).toContain('replicas: 2');
      expect(kinds(sep).filter(k => k === 'Service')).toHaveLength(3);
    }
  );

  helmTest(
    'autoscaling: replicas are the HPA floor; without it they are the Deployment count',
    async () => {
      const dir = await chartDir(genHelm(await sample()));
      const hpa = doc(
        helm(['template', 'rel', dir, ...SECRETS, '--set', 'api.replicas=3']).out,
        'HorizontalPodAutoscaler',
        'rel-my-app-api'
      );
      expect(hpa).toContain('minReplicas: 3');
      expect(hpa).toContain('maxReplicas: 6');
      const fixed = helm([
        'template',
        'rel',
        dir,
        ...SECRETS,
        '--set',
        'api.autoscaling.enabled=false',
        '--set',
        'api.replicas=4',
      ]).out;
      expect(doc(fixed, 'Deployment', 'rel-my-app-api')).toContain('replicas: 4');
      expect(() => doc(fixed, 'HorizontalPodAutoscaler', 'rel-my-app-api')).toThrow();
    }
  );

  helmTest(
    'backing services: hooks created first, connection string published to the Secret',
    async () => {
      const dir = await chartDir(genHelm(await sample()));
      const out = helm([
        'template',
        'rel',
        dir,
        '--set',
        'secrets.AUTHX_SECRET=x',
        '--set',
        'config.AUTHX_FROM=a@b.c',
        '--set',
        'backingServices.enabled=true',
      ]).out;
      const pgDep = doc(out, 'Deployment', 'rel-my-app-postgres');
      expect(pgDep).toContain('helm.sh/hook: pre-install');
      expect(pgDep).toContain('image: "postgres:17"');
      const weight = (d: string): number => Number(/hook-weight: "(-?\d+)"/.exec(d)![1]);
      expect(weight(doc(out, 'PersistentVolumeClaim', 'rel-my-app-postgres'))).toBeLessThan(
        weight(pgDep)
      );
      expect(weight(pgDep)).toBeLessThan(weight(doc(out, 'Secret', 'rel-my-app-migrate-secret')));
      expect(doc(out, 'Secret', 'rel-my-app-secret')).toContain(
        'DATABASE_URL: "postgres://app:app@rel-my-app-postgres:5432/app"'
      );
      expect(doc(out, 'Job', 'rel-my-app-migrate')).toContain(
        'nc -z -w 2 rel-my-app-postgres 5432'
      );

      // An explicit value wins over the published one.
      const own = helm([
        'template',
        'rel',
        dir,
        '--set',
        'secrets.AUTHX_SECRET=x',
        '--set',
        'secrets.DATABASE_URL=postgres://mine',
        '--set',
        'config.AUTHX_FROM=a@b.c',
        '--set',
        'backingServices.enabled=true',
      ]).out;
      expect(doc(own, 'Secret', 'rel-my-app-secret')).toContain('DATABASE_URL: "postgres://mine"');
      // Off by default.
      expect(helm(['template', 'rel', dir, ...SECRETS]).out).not.toContain('rel-my-app-postgres');
    }
  );

  helmTest('mysql project publishes a mysql connection string', async () => {
    const dir = await chartDir(genHelm(await sample({}, 'mysql')));
    const out = helm([
      'template',
      'rel',
      dir,
      '--set',
      'secrets.AUTHX_SECRET=x',
      '--set',
      'config.AUTHX_FROM=a@b.c',
      '--set',
      'backingServices.enabled=true',
    ]).out;
    expect(doc(out, 'Secret', 'rel-my-app-secret')).toContain(
      'DATABASE_URL: "mysql://root:app@rel-my-app-mysql:3306/app"'
    );
    expect(doc(out, 'Deployment', 'rel-my-app-mysql')).toContain('mountPath: /var/lib/mysql');
  });
});

describe('deploy images', () => {
  test('parses its flags and keeps the deploy subcommand apart from registry', () => {
    const a = parseArgs([
      'deploy',
      'images',
      '--tag',
      'v1',
      '--push',
      '--registry',
      'ghcr.io/acme',
    ]);
    expect(a.command).toBe('deploy images');
    expect(a.flags).toEqual({ tag: 'v1', push: true, registry: 'ghcr.io/acme' });
    expect(parseArgs(['--cwd', 'x', 'deploy', 'images']).command).toBe('deploy images');
    expect(parseArgs(['registry', 'build', '--out', 'o']).command).toBe('registry build');
    expect(() => parseArgs(['deploy'])).toThrow(/deploy images/);
    expect(() => parseArgs(['deploy', 'images', '--bogus'])).toThrow(/Unknown option/);
  });

  test('finds the tarballs of linked checkouts in the root manifest', () => {
    const manifest = JSON.stringify({
      devDependencies: { '@morojs/stacks': 'file:/tmp/l/morojs-stacks-1.0.0.tgz' },
      pnpm: {
        overrides: {
          '@morojs/stacks': 'file:/tmp/l/morojs-stacks-1.0.0.tgz',
          '@morojs/moro': 'file:/tmp/l/morojs-moro-1.9.5.tgz',
          other: '^1.0.0',
        },
      },
    });
    expect(linkedTarballs(manifest)).toEqual([
      '/tmp/l/morojs-moro-1.9.5.tgz',
      '/tmp/l/morojs-stacks-1.0.0.tgz',
    ]);
    expect(linkedTarballs('{"overrides":{"a":"^1"}}')).toEqual([]);
  });

  test('refuses a bad tag, a bad registry prefix and a folder that is not a project', async () => {
    const p = await project({ synthetic: [dbProvider('postgres')] });
    await expect(deployImages({ cwd: tmpdir() })).rejects.toThrow(/No moro.stack.json/);
    await writeFile(join(p.root, 'moro.stack.json'), JSON.stringify(p.stack));
    await expect(deployImages({ cwd: p.root, tag: 'bad tag' })).rejects.toThrow(/valid image tag/);
    await expect(deployImages({ cwd: p.root, registry: 'Bad Prefix' })).rejects.toThrow(
      /valid registry prefix/
    );
  });
});
