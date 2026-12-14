import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProject, doctor, NotInProjectError } from '../../src/cli/index.js';
import { disposeBundledRegistry } from '../../src/cli/registries.js';

let base: string;
let scratch: string;
let n = 0;

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'stacks-doctor-'));
  const r = await createProject({
    name: 'healthy',
    database: 'postgres',
    packageManager: 'npm',
    registry: 'bundled',
    install: false,
    cwd: scratch,
  });
  base = r.root;
}, 60_000);

afterAll(async () => {
  disposeBundledRegistry();
  await rm(scratch, { recursive: true, force: true });
});

/** A fresh copy of the healthy project to break. */
async function copy(): Promise<string> {
  const dest = join(scratch, `copy-${n++}`);
  await cp(base, dest, { recursive: true });
  return dest;
}

async function failing(root: string, replicas = false): Promise<string[]> {
  const r = await doctor({ cwd: root, replicas });
  return r.checks.filter(c => !c.ok).map(c => c.id);
}

async function editManifest(
  root: string,
  name: string,
  change: (m: Record<string, unknown>) => void
) {
  const path = join(root, 'modules', name, 'module.json');
  const m = JSON.parse(await readFile(path, 'utf8'));
  change(m);
  await writeFile(path, `${JSON.stringify(m, null, 2)}\n`);
}

describe('doctor', () => {
  test('a generated project passes every check, with a fix on none', async () => {
    const r = await doctor({ cwd: base });
    expect(r.ok).toBe(true);
    expect(r.checks.map(c => c.id)).toEqual([
      'capabilities',
      'dialect',
      'kit-version',
      'lockfile',
      'generated',
      'env',
      'single-copy',
    ]);
    expect(r.checks.every(c => c.fix === undefined)).toBe(true);
  });

  test('works from a folder inside the project, fails outside one', async () => {
    expect((await doctor({ cwd: join(base, 'apps/api') })).ok).toBe(true);
    await expect(doctor({ cwd: tmpdir() })).rejects.toThrow(NotInProjectError);
  });

  test('a required capability with no provider', async () => {
    const root = await copy();
    await editManifest(root, 'queue-db', m => (m.requires = ['db', 'storage']));
    const r = await doctor({ cwd: root });
    const c = r.checks.find(x => x.id === 'capabilities')!;
    expect(c.ok).toBe(false);
    expect(c.problems.join()).toContain('storage');
    expect(c.fix).toBeTruthy();
  });

  test('two providers for one capability', async () => {
    const root = await copy();
    await cp(join(root, 'modules/queue-db'), join(root, 'modules/queue-two'), { recursive: true });
    await editManifest(root, 'queue-two', m => (m.name = 'queue-two'));
    const r = await doctor({ cwd: root });
    expect(r.checks.find(x => x.id === 'capabilities')!.problems.join()).toContain(
      'provided by both'
    );
  });

  test('a module that does not support the dialect', async () => {
    const root = await copy();
    await editManifest(root, 'queue-db', m => (m.databases = ['mysql']));
    expect(await failing(root)).toContain('dialect');
  });

  test('a kit version outside the module range', async () => {
    const root = await copy();
    await editManifest(root, 'queue-db', m => (m.stacks = '^99.0.0'));
    expect(await failing(root)).toContain('kit-version');
  });

  test('a module folder not in the lockfile, and a lock entry without a folder', async () => {
    const root = await copy();
    const lockPath = join(root, 'moro.lock.json');
    const lock = JSON.parse(await readFile(lockPath, 'utf8'));
    delete lock.modules['queue-db'];
    lock.modules.ghost = lock.modules['db-postgres'];
    await writeFile(lockPath, JSON.stringify(lock));
    const c = (await doctor({ cwd: root })).checks.find(x => x.id === 'lockfile')!;
    expect(c.ok).toBe(false);
    expect(c.problems.join('\n')).toContain('modules/queue-db is not recorded');
    expect(c.problems.join('\n')).toContain('"ghost"');
  });

  test('derived files out of date', async () => {
    const root = await copy();
    await writeFile(join(root, 'apps/api/src/modules.gen.ts'), '// hand edited\n');
    const c = (await doctor({ cwd: root })).checks.find(x => x.id === 'generated')!;
    expect(c.ok).toBe(false);
    expect(c.problems.join()).toContain('modules.gen.ts');
    expect(c.fix).toContain('gen');
  });

  test('a required env key that is not set', async () => {
    const root = await copy();
    const env = (await readFile(join(root, '.env'), 'utf8')).replace(/^DATABASE_URL=.*\n/m, '');
    await writeFile(join(root, '.env'), env);
    const c = (await doctor({ cwd: root })).checks.find(x => x.id === 'env')!;
    expect(c.ok).toBe(false);
    expect(c.problems.join()).toContain('DATABASE_URL');
  });

  test('two copies of a single-copy library', async () => {
    const root = await copy();
    for (const dir of ['node_modules/drizzle-orm', 'apps/api/node_modules/drizzle-orm']) {
      await mkdir(join(root, dir), { recursive: true });
      await writeFile(join(root, dir, 'package.json'), '{"name":"drizzle-orm"}');
    }
    const c = (await doctor({ cwd: root })).checks.find(x => x.id === 'single-copy')!;
    expect(c.ok).toBe(false);
    expect(c.problems[0]).toContain('drizzle-orm resolves to 2 copies');
  });

  test('a library that is not installed is not a failure', async () => {
    expect((await doctor({ cwd: base })).checks.find(x => x.id === 'single-copy')!.ok).toBe(true);
  });

  test('--replicas passes on a plain project', async () => {
    const r = await doctor({ cwd: base, replicas: true });
    expect(r.ok).toBe(true);
    expect(r.checks.map(c => c.id)).toEqual(
      expect.arrayContaining([
        'replicas-cache',
        'replicas-realtime',
        'replicas-rate-limit',
        'replicas-database',
      ])
    );
  });

  test('--replicas says why a SQLite project cannot scale, with the same fix as deploy and gen', async () => {
    const root = await copy();
    const file = join(root, 'moro.stack.json');
    const stack = JSON.parse(await readFile(file, 'utf8'));
    await writeFile(file, JSON.stringify({ ...stack, database: 'sqlite' }));
    const r = await doctor({ cwd: root, replicas: true });
    const check = r.checks.find(c => c.id === 'replicas-database')!;
    expect(check.ok).toBe(false);
    expect(check.problems.join(' ')).toMatch(/cannot run more than one replica/);
    expect(check.fix).toContain('PostgreSQL or MySQL');
  });

  describe('rate-limit', () => {
    const manifestOf = (name: string, extra: Record<string, unknown>) =>
      JSON.stringify({
        name,
        version: '1.0.0',
        kind: 'feature',
        description: `${name}.`,
        stacks: '^1.1.0',
        publisher: 'x',
        license: 'MIT',
        ...extra,
      });
    async function install(root: string, cache: 'cache-memory' | 'cache-redis') {
      for (const [name, extra] of [
        ['rate-limit', { requires: ['cache'] }],
        [
          cache,
          {
            kind: 'provider',
            slot: 'cache',
            provides: ['cache'],
            description: cache === 'cache-memory' ? 'In-process cache.' : 'Cache on Redis.',
          },
        ],
      ] as const) {
        await mkdir(join(root, 'modules', name), { recursive: true });
        await writeFile(join(root, 'modules', name, 'module.json'), manifestOf(name, extra));
      }
    }
    const find = async (root: string, id: string) =>
      (await doctor({ cwd: root, replicas: true })).checks.find(c => c.id === id);

    test('counting in cache-memory is reported with the real replica count and the fix', async () => {
      const root = await copy();
      await install(root, 'cache-memory');
      await mkdir(join(root, 'deploy'), { recursive: true });
      await writeFile(join(root, 'deploy/values.yaml'), 'api:\n  replicas: 4\n');
      const c = (await find(root, 'replicas-rate-limit-store'))!;
      expect(c.ok).toBe(false);
      expect(c.problems).toEqual([
        'rate-limit counts requests in cache-memory, which is private to each process: with 4 replicas a caller can make 4 times the configured number of requests.',
      ]);
      expect(c.fix).toBe(
        'Install cache-redis (morojs-stacks add cache-redis --replace) so every replica counts into the same limit.'
      );
    });

    test('the chart default of 2 replicas is used when the values do not say', async () => {
      const root = await copy();
      await install(root, 'cache-memory');
      expect((await find(root, 'replicas-rate-limit-store'))!.problems[0]).toContain(
        'with 2 replicas a caller can make 2 times'
      );
    });

    test('a shared cache passes, and nothing is added without rate-limit', async () => {
      const root = await copy();
      await install(root, 'cache-redis');
      expect((await find(root, 'replicas-rate-limit-store'))!.ok).toBe(true);
      expect(await find(await copy(), 'replicas-rate-limit-store')).toBeUndefined();
    });

    test('an api without TRUST_PROXY is reported; the chart default and a number pass', async () => {
      const root = await copy();
      await install(root, 'cache-redis');
      expect((await find(root, 'replicas-rate-limit-proxy'))!.ok).toBe(true);
      await mkdir(join(root, 'deploy'), { recursive: true });
      await writeFile(join(root, 'deploy/values.yaml'), 'trustProxy: ""\n');
      const c = (await find(root, 'replicas-rate-limit-proxy'))!;
      expect(c.ok).toBe(false);
      expect(c.problems[0]).toContain('every caller shares the ingress address');
      expect(c.fix).toContain('trustProxy: 1');
      await writeFile(join(root, 'deploy/values.yaml'), 'trustProxy: 2 # a CDN and an ingress\n');
      expect((await find(root, 'replicas-rate-limit-proxy'))!.ok).toBe(true);
    });
  });

  test('--replicas reports storage-local only when it is installed', async () => {
    const root = await copy();
    expect((await doctor({ cwd: root, replicas: true })).checks.map(c => c.id)).not.toContain(
      'replicas-storage'
    );
    await mkdir(join(root, 'modules/storage-local'), { recursive: true });
    await writeFile(
      join(root, 'modules/storage-local/module.json'),
      JSON.stringify({
        name: 'storage-local',
        version: '1.0.0',
        kind: 'provider',
        slot: 'storage',
        provides: ['storage'],
        description: 'Files on local disk.',
        stacks: '^1.0.0',
        publisher: 'x',
        license: 'MIT',
      })
    );
    const r = await doctor({ cwd: root, replicas: true });
    const c = r.checks.find(x => x.id === 'replicas-storage')!;
    expect(c.ok).toBe(false);
    expect(c.problems[0]).toBe(
      "storage-local keeps files on each pod's own disk, so with more than one replica a file written by one pod is missing on the others and its signed links answer 404. Install storage-s3, or run one replica."
    );
  });

  test('--replicas reports an in-memory cache, realtime without a backplane and rate limits', async () => {
    const root = await copy();
    await mkdir(join(root, 'modules/cache-memory'), { recursive: true });
    const manifest = (extra: object) => ({
      version: '1.0.0',
      kind: 'provider',
      stacks: '^1.0.0',
      publisher: 'x',
      license: 'MIT',
      ...extra,
    });
    await writeFile(
      join(root, 'modules/cache-memory/module.json'),
      JSON.stringify(
        manifest({
          name: 'cache-memory',
          slot: 'cache',
          provides: ['cache'],
          description: 'In-memory cache.',
        })
      )
    );
    await mkdir(join(root, 'modules/rt/server'), { recursive: true });
    await writeFile(
      join(root, 'modules/rt/module.json'),
      JSON.stringify(
        manifest({ name: 'rt', slot: 'realtime', provides: ['realtime'], description: 'Sockets.' })
      )
    );
    await writeFile(
      join(root, 'modules/rt/server/index.ts'),
      "import { middleware } from '@morojs/moro';\nexport const x = middleware.rateLimit({ requests: 5, window: 1000 });\n"
    );
    const ids = await failing(root, true);
    expect(ids).toEqual(
      expect.arrayContaining(['replicas-cache', 'replicas-realtime', 'replicas-rate-limit'])
    );
  });
});

describe('explainCopies', () => {
  test('names the peer, down the chain, that makes two copies differ', async () => {
    const { explainCopies } = await import('../../src/cli/doctor.js');
    const { mkdir, symlink, writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { mkdtemp, rm } = await import('node:fs/promises');
    const root = await mkdtemp(join(tmpdir(), 'stacks-copies-'));
    const pkg = async (dir: string, name: string, version: string) => {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'package.json'), JSON.stringify({ name, version }));
    };
    const store = join(root, 'store');
    await pkg(join(store, 'esbuild@1/node_modules/esbuild'), 'esbuild', '0.25.12');
    await pkg(join(store, 'esbuild@2/node_modules/esbuild'), 'esbuild', '0.28.2');
    await pkg(join(store, 'vite@1/node_modules/vite'), 'vite', '8.0.0');
    await pkg(join(store, 'vite@2/node_modules/vite'), 'vite', '8.0.0');
    await symlink(
      join(store, 'esbuild@1/node_modules/esbuild'),
      join(store, 'vite@1/node_modules/esbuild')
    );
    await symlink(
      join(store, 'esbuild@2/node_modules/esbuild'),
      join(store, 'vite@2/node_modules/esbuild')
    );
    for (const n of ['1', '2']) {
      await pkg(join(store, `lib@${n}/node_modules/lib`), 'lib', '1.0.0');
      await symlink(
        join(store, `vite@${n}/node_modules/vite`),
        join(store, `lib@${n}/node_modules/vite`)
      );
    }
    const why = explainCopies(
      join(store, 'lib@1/node_modules/lib'),
      join(store, 'lib@2/node_modules/lib')
    );
    await rm(root, { recursive: true, force: true });
    expect(why).toEqual(['vite > esbuild: 0.25.12 in the first copy, 0.28.2 in the second']);
  });
});

describe('usesFrameworkRateLimit', () => {
  test('matches each way MoroJS rate limiting is written', async () => {
    const { usesFrameworkRateLimit: uses } = await import('../../src/cli/doctor-replicas.js');
    expect(uses('app.use(middleware.rateLimit({ requests: 5, window: 1000 }));')).toBe(true);
    expect(uses("import { rateLimit } from '@morojs/moro';\napp.use(rateLimit({}));")).toBe(true);
    expect(uses("app.get('/x').rateLimit({ requests: 10, window: 60000 }).handler(h);")).toBe(true);
    expect(
      uses("ctx.route({ path: '/x', rateLimit: { requests: 10, window: 60000 }, handler })")
    ).toBe(true);
  });
  test('does not match Better Auth, which keeps its counters in the database', async () => {
    const { usesFrameworkRateLimit: uses } = await import('../../src/cli/doctor-replicas.js');
    expect(
      uses(
        "betterAuth({ rateLimit: { enabled: true, storage: 'database', window: 60, max: 100 } })"
      )
    ).toBe(false);
    expect(uses('const rateLimit = options.rateLimit ?? { max: 100, window: 60 };')).toBe(false);
    expect(uses("export const rateLimits = table('auth_rate_limits', {});")).toBe(false);
    expect(uses('// middleware.rateLimit() would be per process\nconst x = 1;')).toBe(false);
    expect(
      uses("import { rateLimit } from 'better-auth/x';\nconst a = { rateLimit: rateLimit() };")
    ).toBe(false);
  });
  test('the real auth module is not flagged', async () => {
    const { usesFrameworkRateLimit: uses } = await import('../../src/cli/doctor-replicas.js');
    const { readFile } = await import('node:fs/promises');
    for (const f of ['auth.ts', 'index.ts']) {
      expect(
        uses(await readFile(join(process.cwd(), 'registry/modules/auth/server', f), 'utf8'))
      ).toBe(false);
    }
  });
});
