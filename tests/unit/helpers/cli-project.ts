import { afterAll } from '@jest/globals';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseManifest } from '../../../src/kit/manifest.js';
import type { InstalledModule, PackageManager, Project } from '../../../src/cli/types.js';

const REGISTRY = fileURLToPath(new URL('../../../registry/', import.meta.url));

/** A project in a temp folder; real registry modules are copied in, synthetic ones are written. */
export async function makeProject(
  opts: {
    database?: 'postgres' | 'mysql' | 'sqlite';
    pm?: PackageManager;
    real?: string[];
    synthetic?: { manifest: Record<string, unknown>; files?: Record<string, string> }[];
  } = {}
): Promise<Project> {
  const root = await mkdtemp(join(tmpdir(), 'stacks-gen-'));
  const modules: InstalledModule[] = [];
  const add = async (name: string, raw: unknown) => {
    modules.push({ name, dir: join(root, 'modules', name), manifest: parseManifest(raw) });
  };
  for (const name of opts.real ?? []) {
    const src = join(
      REGISTRY,
      name.startsWith('db-') || name === 'queue-db' ? 'providers' : 'modules',
      name
    );
    await cp(src, join(root, 'modules', name), { recursive: true });
    await add(name, JSON.parse(await readFile(join(src, 'module.json'), 'utf8')));
  }
  for (const s of opts.synthetic ?? []) {
    const name = s.manifest.name as string;
    for (const [rel, content] of Object.entries(s.files ?? {})) {
      await mkdir(join(root, 'modules', name, rel, '..'), { recursive: true });
      await writeFile(join(root, 'modules', name, rel), content);
    }
    await add(name, s.manifest);
  }
  modules.sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const app of ['api', 'web']) {
    await mkdir(join(root, 'apps', app), { recursive: true });
    await writeFile(
      join(root, 'apps', app, 'package.json'),
      JSON.stringify(
        { name: `@app/${app}`, private: true, dependencies: { next: '^16.0.0' } },
        null,
        2
      ) + '\n'
    );
  }
  return {
    root,
    stack: {
      name: 'my-app',
      stacks: '1.0.0',
      packageManager: opts.pm ?? 'pnpm',
      database: opts.database ?? 'postgres',
      providers: {},
      modules: modules.map(m => m.name),
      registries: {},
    },
    lock: { lockfileVersion: 1, modules: {} },
    modules,
  };
}

const cleanup: string[] = [];
export async function project(opts?: Parameters<typeof makeProject>[0]) {
  const p = await makeProject(opts);
  cleanup.push(p.root);
  return p;
}
afterAll(async () => {
  for (const d of cleanup) await rm(d, { recursive: true, force: true });
});

/** A minimal feature module; `extra` overrides or adds manifest fields. */
export function feature(
  name: string,
  extra: Record<string, unknown> = {},
  files: Record<string, string> = {}
) {
  return {
    manifest: {
      name,
      version: '1.0.0',
      kind: 'feature',
      description: 'x',
      stacks: '^1.0.0',
      publisher: 'me',
      license: 'MIT',
      ...extra,
    },
    files,
  };
}

/** A database provider shaped like the real ones, so tests do not depend on registry contents. */
export function dbProvider(dialect: 'postgres' | 'mysql' | 'sqlite') {
  if (dialect === 'sqlite') {
    return feature('db-sqlite', {
      kind: 'provider',
      slot: 'db',
      provides: ['db'],
      databases: ['sqlite'],
      env: {
        DATABASE_URL: {
          required: true,
          secret: true,
          default: 'file:./data/app.db',
          description: 'Path of the SQLite database file, as a file: URL',
        },
      },
    });
  }
  const pg = dialect === 'postgres';
  return feature(pg ? 'db-postgres' : 'db-mysql', {
    kind: 'provider',
    slot: 'db',
    provides: ['db'],
    env: {
      DATABASE_URL: {
        required: true,
        secret: true,
        default: pg
          ? 'postgres://app:app@localhost:5432/app'
          : 'mysql://root:app@localhost:3306/app',
        description: pg ? 'PostgreSQL connection string' : 'MySQL connection string',
      },
    },
    services: pg
      ? {
          postgres: {
            image: 'postgres:17',
            port: 5432,
            env: { POSTGRES_USER: 'app', POSTGRES_PASSWORD: 'app', POSTGRES_DB: 'app' },
            healthcheck: 'pg_isready -U app -d app',
          },
        }
      : {
          mysql: {
            image: 'mysql:8.4',
            port: 3306,
            env: { MYSQL_ROOT_PASSWORD: 'app', MYSQL_DATABASE: 'app' },
            healthcheck: 'mysqladmin ping -h 127.0.0.1 -uroot -papp --silent',
          },
        },
  });
}

/** A module with one table, loadable by gen without any installed dependency. */
export function withTables(name: string, extra: Record<string, unknown> = {}) {
  const prefix = name.replace(/-/g, '_');
  return feature(
    name,
    { server: { tables: './server/tables.ts' }, ...extra },
    {
      'server/tables.ts':
        `import { table, t } from '@morojs/stacks/kit';\n` +
        `export const things = table('${prefix}_things', { id: t.id(), label: t.string(40) });\n`,
    }
  );
}
