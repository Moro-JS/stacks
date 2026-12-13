import { afterEach, describe, expect, test } from '@jest/globals';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createProject,
  genCommand,
  InputError,
  loadProject,
  UsageError,
} from '../../src/cli/index.js';
import { deployImages } from '../../src/cli/deploy.js';
import { generateFirstMigration } from '../../src/cli/migrate.js';
import { makeStyle, reportCreate } from '../../src/cli/report.js';
import { ensureSqliteFolder, sqliteFilePath } from '../../src/cli/sqlite.js';
import { HOST_ENV_KEYS } from '../../src/kit/index.js';
import { cleanTempDirs, tempDir } from './helpers/cli-fixtures.js';

afterEach(cleanTempDirs);

const combos = [
  ['postgres', 'pnpm'],
  ['postgres', 'npm'],
  ['mysql', 'pnpm'],
  ['mysql', 'npm'],
  ['sqlite', 'pnpm'],
  ['sqlite', 'npm'],
] as const;

describe.each(combos)('create --no-install (%s, %s)', (database, pm) => {
  test('writes the project, installs the providers and leaves gen with nothing to do', async () => {
    const cwd = await tempDir();
    const r = await createProject({
      name: 'my-app',
      database,
      packageManager: pm,
      registry: 'bundled',
      install: false,
      cwd,
    });
    const root = join(cwd, 'my-app');
    expect(r.root).toBe(root);
    expect(r.install).toBeUndefined();
    expect(r.installed.map(i => i.name).sort()).toEqual([`db-${database}`, 'queue-db']);
    expect(r.nextSteps).toEqual(['cd my-app', `${pm} install`, `${pm} run dev`]);
    // Without an install there is no drizzle-kit, so the first migration waits for migrate.
    expect(r.migration).toBeUndefined();
    expect(r.notes.join('\n').includes('"migrate"')).toBe(true);

    for (const f of [
      'package.json',
      'tsconfig.base.json',
      '.gitignore',
      '.env',
      '.env.example',
      'moro.stack.json',
      'moro.lock.json',
      'apps/api/src/api.ts',
      'apps/api/src/modules.gen.ts',
      'apps/web/package.json',
      'packages/db/drizzle.config.ts',
      'packages/db/src/schema/queue-db.ts',
      'deploy/compose.yaml',
      'modules/queue-db/module.json',
      `modules/db-${database}/module.json`,
    ]) {
      expect(existsSync(join(root, f))).toBe(true);
    }
    expect(existsSync(join(root, 'pnpm-workspace.yaml'))).toBe(pm === 'pnpm');

    const stack = JSON.parse(await readFile(join(root, 'moro.stack.json'), 'utf8'));
    expect(stack).toMatchObject({
      name: 'my-app',
      packageManager: pm,
      database,
      providers: { db: `db-${database}`, queue: 'queue-db' },
      modules: [],
      registries: { default: 'bundled' },
    });
    const lock = JSON.parse(await readFile(join(root, 'moro.lock.json'), 'utf8'));
    expect(Object.keys(lock.modules).sort()).toEqual([`db-${database}`, 'queue-db']);
    expect(lock.modules['queue-db'].source).toEqual({ type: 'registry', registry: 'default' });

    const env = await readFile(join(root, '.env'), 'utf8');
    for (const line of [
      'APP_URL=http://localhost:3100',
      'PORT=3000',
      'HEALTH_PORT=3001',
      'LOG_LEVEL=info',
      'API_INTERNAL_URL=http://localhost:3000',
    ]) {
      expect(env).toContain(line);
    }
    expect(env).toContain('DATABASE_URL=');
    // The kit refuses TRUST_PROXY=true; nothing written here may set it.
    expect(env).not.toMatch(/^TRUST_PROXY=true/m);
    expect(await readFile(join(root, '.env.example'), 'utf8')).toContain('TRUST_PROXY=false');
    expect(await readFile(join(root, 'README.md'), 'utf8')).not.toContain('TRUST_PROXY=true');

    // A SQLite project has no chart and no values file; the others keep both.
    expect(existsSync(join(root, 'deploy/helm'))).toBe(database !== 'sqlite');
    expect(existsSync(join(root, 'deploy/values.yaml'))).toBe(database !== 'sqlite');
    if (database === 'sqlite') {
      expect(env).toContain('DATABASE_URL=file:../../data/app.db');
      expect(await readFile(join(root, '.env.example'), 'utf8')).toContain(
        'DATABASE_URL=file:../../data/app.db'
      );
      expect(await readFile(join(root, '.gitignore'), 'utf8')).toMatch(/^\/data$/m);
      expect(await readFile(join(root, '.dockerignore'), 'utf8')).toMatch(/^data$/m);
    }

    const check = await genCommand({ cwd: root, check: true });
    expect(check.upToDate).toBe(true);
    expect((await loadProject(root)).modules).toHaveLength(2);
  }, 60_000);
});

describe('create errors', () => {
  const base = { registry: 'bundled', install: false } as const;

  test('refuses a folder that exists and is not empty', async () => {
    const cwd = await tempDir();
    await mkdir(join(cwd, 'taken'));
    await writeFile(join(cwd, 'taken', 'x'), '1');
    await expect(
      createProject({ ...base, name: 'taken', database: 'postgres', cwd })
    ).rejects.toThrow(InputError);
    expect(await readFile(join(cwd, 'taken', 'x'), 'utf8')).toBe('1');
  });

  test('accepts an existing empty folder', async () => {
    const cwd = await tempDir();
    await mkdir(join(cwd, 'empty'));
    const r = await createProject({ ...base, name: 'empty', database: 'postgres', cwd });
    expect(existsSync(join(r.root, 'moro.stack.json'))).toBe(true);
  }, 60_000);

  test('refuses an invalid name', async () => {
    const cwd = await tempDir();
    await expect(
      createProject({ ...base, name: 'Bad Name', database: 'postgres', cwd })
    ).rejects.toThrow(/Invalid project name/);
  });

  test('needs a database', async () => {
    const cwd = await tempDir();
    await expect(createProject({ ...base, name: 'a', cwd })).rejects.toThrow(UsageError);
    await expect(
      createProject({ ...base, name: 'a', database: 'oracle' as never, cwd })
    ).rejects.toThrow(/Unknown database "oracle"/);
  });

  test('an unknown module stops before anything is written to the module folders', async () => {
    const cwd = await tempDir();
    await expect(
      createProject({ ...base, name: 'a', database: 'postgres', modules: ['no-such-module'], cwd })
    ).rejects.toThrow(/no-such-module/);
    expect(existsSync(join(cwd, 'a', 'modules', 'no-such-module'))).toBe(false);
  }, 60_000);

  test('an unknown stack is an input error', async () => {
    const cwd = await tempDir();
    await expect(
      createProject({ ...base, name: 'a', database: 'postgres', stack: 'no-such-stack', cwd })
    ).rejects.toThrow(/Unknown stack "no-such-stack"/);
    expect(existsSync(join(cwd, 'a'))).toBe(false);
  }, 60_000);

  test('a stack and modules together are refused', async () => {
    const cwd = await tempDir();
    await expect(
      createProject({ ...base, name: 'a', database: 'postgres', stack: 's', modules: ['m'], cwd })
    ).rejects.toThrow(UsageError);
  });
});

describe('SQLite projects', () => {
  const create = async (database: 'sqlite' | 'postgres' = 'sqlite') => {
    const cwd = await tempDir();
    return createProject({
      name: 'lite',
      database,
      packageManager: 'npm',
      registry: 'bundled',
      install: false,
      cwd,
    });
  };

  test('create never writes TRUST_PROXY=true, and takes host keys from the kit', async () => {
    const r = await create();
    const env = await readFile(join(r.root, '.env'), 'utf8');
    for (const [key, entry] of Object.entries(HOST_ENV_KEYS)) {
      if (key === 'TRUST_PROXY') continue;
      if (env.includes(`${key}=`)) expect(env).toContain(`${key}=${entry.default}`);
    }
    expect(env).not.toMatch(/^TRUST_PROXY=/m);
  }, 60_000);

  test('migrate generates the first migration with the installed drizzle-kit and makes the data folder', async () => {
    const r = await create();
    // A stand-in drizzle-kit: it writes the file the real one would, so the CLI's handling is tested.
    const bin = join(r.root, 'node_modules/.bin');
    await mkdir(bin, { recursive: true });
    await writeFile(
      join(bin, 'drizzle-kit'),
      `#!/usr/bin/env node
const fs = require('node:fs');
fs.mkdirSync('../../apps/api/drizzle/meta', { recursive: true });
fs.writeFileSync('../../apps/api/drizzle/0000_first.sql', 'select 1;');
fs.writeFileSync('../../apps/api/drizzle/meta/_journal.json', '{}');
console.log('created');
`,
      { mode: 0o755 }
    );
    expect(await generateFirstMigration(r.root)).toBe('0000_first.sql');
    expect(await generateFirstMigration(r.root)).toBeUndefined();
  }, 60_000);

  test('the data folder is made for the file DATABASE_URL names, from apps/api', async () => {
    const r = await create();
    ensureSqliteFolder(r.root, 'file:../../data/app.db');
    expect(existsSync(join(r.root, 'data'))).toBe(true);
    expect(sqliteFilePath('file:../../data/app.db', join(r.root, 'apps/api'))).toBe(
      join(r.root, 'data/app.db')
    );
    expect(sqliteFilePath('file::memory:', r.root)).toBeUndefined();
    expect(sqliteFilePath('postgres://x', r.root)).toBeUndefined();
  }, 60_000);

  test('deploy images refuses before asking about Docker, and says what to do', async () => {
    const r = await create();
    await expect(deployImages({ cwd: r.root })).rejects.toThrow(/SQLite.*Kubernetes/s);
    await expect(deployImages({ cwd: r.root })).rejects.toMatchObject({
      hint: expect.stringContaining('PostgreSQL or MySQL'),
    });
  }, 60_000);

  test('gen removes a stale chart', async () => {
    const r = await create();
    await mkdir(join(r.root, 'deploy/helm/templates'), { recursive: true });
    await writeFile(join(r.root, 'deploy/helm/Chart.yaml'), 'x');
    const g = await genCommand({ cwd: r.root });
    expect(g.result.deleted).toContain('deploy/helm/Chart.yaml');
    expect(existsSync(join(r.root, 'deploy/helm'))).toBe(false);
  }, 60_000);

  test('the report names the first migration when there is one', () => {
    const lines = reportCreate(
      {
        root: '/p',
        name: 'lite',
        packageManager: 'npm',
        database: 'sqlite',
        installed: [],
        notes: [],
        gen: { written: [], deleted: [], unchanged: 0 },
        migration: '0000_first.sql',
        nextSteps: [],
      },
      makeStyle(false)
    );
    expect(lines.join('\n')).toContain('generated the first migration (0000_first.sql)');
  });
});
