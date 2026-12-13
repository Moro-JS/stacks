// `migrate --check` against a real drizzle-kit: it must see a table that was added or dropped.
// The project borrows this repository's node_modules (drizzle-kit and drizzle-orm) by symlink.
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { add, createProject, migrate, remove } from '../../src/cli/index.js';
import { generateFirstMigration } from '../../src/cli/migrate.js';
import { disposeBundledRegistry } from '../../src/cli/registries.js';
import { manifestOf } from './helpers/cli-fixtures.js';

let scratch: string;
let root: string;

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'stacks-migrate-check-'));
  root = (
    await createProject({
      name: 'chk',
      database: 'sqlite',
      packageManager: 'npm',
      registry: 'bundled',
      install: false,
      cwd: scratch,
    })
  ).root;
  await symlink(join(process.cwd(), 'node_modules'), join(root, 'node_modules'));
  await generateFirstMigration(root);
  const mod = join(scratch, 'extra');
  await mkdir(join(mod, 'server'), { recursive: true });
  await writeFile(
    join(mod, 'module.json'),
    manifestOf({
      name: 'extra',
      kind: 'feature',
      databases: ['sqlite'],
      server: { tables: './server/tables.ts' },
    })
  );
  await writeFile(
    join(mod, 'server/tables.ts'),
    `import { table, t } from '@morojs/stacks/kit';\nexport const things = table('extra_things', { id: t.id(), name: t.string(20) });\n`
  );
}, 120_000);

afterAll(async () => {
  disposeBundledRegistry();
  await rm(scratch, { recursive: true, force: true });
});

describe('migrate --check', () => {
  test('is quiet when nothing changed', async () => {
    expect((await migrate({ cwd: root, check: true })).pending).toBe(false);
  }, 120_000);

  test('reports a pending migration after a table is added, and none once it is generated', async () => {
    await add({ cwd: root, modules: [join(scratch, 'extra')], noInstall: true });
    expect((await migrate({ cwd: root, check: true })).pending).toBe(true);
    await generateFirstMigration(root);
    expect((await migrate({ cwd: root, check: true })).pending).toBe(false);
  }, 120_000);

  test('reports a pending migration after a table is dropped', async () => {
    await remove({ cwd: root, modules: ['extra'], noInstall: true });
    expect((await migrate({ cwd: root, check: true })).pending).toBe(true);
  }, 120_000);
});
