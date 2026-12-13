// Real drizzle-kit snapshots for the three dialects, so tests never invent the JSON. `generate`
// needs no database connection.
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import process from 'node:process';
import { join } from 'node:path';
import { writeDbPackage } from '../../../src/codegen/drizzle/index.js';
import { table, t, type TableDef } from '../../../src/kit/index.js';

export type Dialect = 'postgres' | 'mysql' | 'sqlite';
export const DIALECTS: Dialect[] = ['postgres', 'mysql', 'sqlite'];
export type Snapshot = Record<string, any>;

/** The snapshot drizzle-kit writes for the first migration of these tables. */
export async function snapshotOf(
  dialect: Dialect,
  tables: Record<string, TableDef>
): Promise<Snapshot> {
  const dir = await mkdtemp(join(tmpdir(), 'stacks-snapshot-'));
  try {
    await symlink(join(process.cwd(), 'node_modules'), join(dir, 'node_modules'));
    await writeDbPackage(dir, {
      dialect,
      modules: [{ module: 'ren', tables }],
      migrationsDir: './drizzle',
    });
    execFileSync(
      join(process.cwd(), 'node_modules/.bin/drizzle-kit'),
      ['generate', '--config', 'drizzle.config.ts'],
      { cwd: dir, env: { ...process.env, DATABASE_URL: 'unused://x' }, stdio: 'pipe' }
    );
    return JSON.parse(await readFile(join(dir, 'drizzle/meta/0000_snapshot.json'), 'utf8'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Version 1: an index, a unique, a composite unique, and a foreign key from another table. */
export function versionOne() {
  const orgs = table(
    'ren_orgs',
    { id: t.id(), slug: t.string(64).unique(), title: t.string(50) },
    { indexes: [['title']] }
  );
  const members = table(
    'ren_members',
    { id: t.id(), orgId: t.fk(() => orgs, { onDelete: 'cascade' }), name: t.string(30) },
    { indexes: [['name']], uniques: [['orgId', 'name']] }
  );
  return { orgs, members };
}

/** Version 2: the unique column and the table are renamed, both declared. */
export function versionTwo() {
  const orgs = table(
    'ren_orgs',
    { id: t.id(), code: t.string(64).unique().renamedFrom('slug'), title: t.string(50) },
    { indexes: [['title']] }
  );
  const people = table(
    'ren_people',
    { id: t.id(), orgId: t.fk(() => orgs, { onDelete: 'cascade' }), name: t.string(30) },
    { indexes: [['name']], uniques: [['orgId', 'name']], renamedFrom: 'ren_members' }
  );
  return { orgs, people };
}
