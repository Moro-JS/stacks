// Run with: npx tsx --test tests/integration/sqlite-additive-migration.itest.ts
// No Docker: SQLite runs on a temporary file. Uses the repository's own drizzle-kit.
//
// A new module version adds a bounded column to a table that already holds rows. The generated
// CHECK constraints are table-level, so drizzle-kit recreates the table; the migration it writes
// must still apply to the existing rows, and the new column's limit must be enforced afterwards.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { mkdir, readdir, readFile, rm, symlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { table, t } from '../../src/kit/index.js';
import { writeDbPackage } from '../../src/codegen/drizzle/index.js';
import { generateMigration } from '../../src/cli/migrate.js';
import { repairSqliteMigration } from '../../src/cli/migrate-sqlite.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const dir = join(root, 'tests/.tmp/sqlite-additive');
const dbFile = join(dir, 'app.db');
const env = { ...process.env, DATABASE_URL: `file:${dbFile}` };

const kit = (command: 'generate' | 'migrate'): string =>
  execFileSync(
    join(root, 'node_modules/.bin/drizzle-kit'),
    [command, '--config', 'drizzle.config.ts'],
    { cwd: dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  );

const v1 = table('notes_entries', {
  id: t.id(),
  body: t.string(500),
  createdAt: t.createdAt(),
});
const v2 = table('notes_entries', {
  id: t.id(),
  body: t.string(500),
  title: t.string(100).nullable(),
  views: t.int().nullable(),
  createdAt: t.createdAt(),
});

const write = (tables: Record<string, unknown>): Promise<unknown> =>
  writeDbPackage(dir, {
    dialect: 'sqlite',
    modules: [{ module: 'notes', tables: tables as never }],
    migrationsDir: './drizzle',
  });

describe('adding a bounded column to a populated SQLite table', () => {
  before(async () => {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
  });
  after(() => rm(dir, { recursive: true, force: true }));

  test('the generated migration applies, keeps rows, and the limits hold', async () => {
    await write({ notes: v1 });
    kit('generate');
    kit('migrate');
    const first = new Database(dbFile);
    first
      .prepare(
        "INSERT INTO notes_entries (id, body, created_at) VALUES ('a', 'hello', 1), ('b', 'world', 2)"
      )
      .run();
    first.close();

    await write({ notes: v2 });
    kit('generate');
    const migrations = (await readdir(join(dir, 'drizzle'))).filter(f => f.endsWith('.sql')).sort();
    assert.equal(migrations.length, 2);
    const second = migrations[1]!;
    // As drizzle-kit writes it, the copy names columns the old table does not have.
    assert.match(await readFile(join(dir, 'drizzle', second), 'utf8'), /SELECT[^;]*"title"/);
    assert.equal(await repairSqliteMigration(join(dir, 'drizzle'), second), true);
    const sql = await readFile(join(dir, 'drizzle', second), 'utf8');
    assert.doesNotMatch(sql, /SELECT[^;]*"(title|views)"/);
    // The limits stay in the table definition.
    assert.match(
      sql,
      /notes_entries_title_len" CHECK\(length\("__new_notes_entries"\."title"\) <= 100\)/
    );

    kit('migrate');

    const db = new Database(dbFile);
    try {
      const rows = db.prepare('SELECT id, body, title, views FROM notes_entries ORDER BY id').all();
      assert.deepEqual(rows, [
        { id: 'a', body: 'hello', title: null, views: null },
        { id: 'b', body: 'world', title: null, views: null },
      ]);
      db.prepare(
        "INSERT INTO notes_entries (id, body, title, created_at) VALUES ('c', 'x', ?, 3)"
      ).run('t'.repeat(100));
      assert.throws(
        () =>
          db
            .prepare(
              "INSERT INTO notes_entries (id, body, title, created_at) VALUES ('d', 'x', ?, 4)"
            )
            .run('t'.repeat(101)),
        /CHECK constraint failed/
      );
      assert.throws(
        () => db.prepare("UPDATE notes_entries SET body = ? WHERE id = 'a'").run('b'.repeat(501)),
        /CHECK constraint failed/
      );
    } finally {
      db.close();
    }
  });
});

// The rule that an added column is nullable or has a default holds on every dialect. Generation
// needs no database, so this runs for all three without Docker.
describe('a NOT NULL column added without a default', () => {
  for (const dialect of ['sqlite', 'postgres', 'mysql'] as const) {
    test(`is refused on ${dialect}, and the run leaves no migration behind`, async () => {
      const ws = join(root, 'tests/.tmp', `additions-${dialect}`);
      const dbDir = join(ws, 'packages/db');
      const history = join(ws, 'apps/api/drizzle');
      await rm(ws, { recursive: true, force: true });
      await mkdir(ws, { recursive: true });
      await symlink(join(root, 'node_modules'), join(ws, 'node_modules'), 'dir');
      try {
        const generate = (tables: Record<string, unknown>) =>
          generateMigration(ws, join(dbDir, 'drizzle.config.ts'), env, {
            history,
            tables: async () => [{ module: 'notes', tables: tables as never }],
          });
        const write = (tables: Record<string, unknown>) =>
          writeDbPackage(dbDir, {
            dialect,
            modules: [{ module: 'notes', tables: tables as never }],
            migrationsDir: '../../apps/api/drizzle',
          });
        await write({ notes: v1 });
        await generate({ notes: v1 });
        const journal = await readFile(join(history, 'meta/_journal.json'), 'utf8');
        const files = await readdir(history);

        const required = table('notes_entries', {
          id: t.id(),
          body: t.string(500),
          owner: t.string(40),
          createdAt: t.createdAt(),
        });
        await write({ notes: required });
        await assert.rejects(
          generate({ notes: required }),
          /NOT NULL column "owner".*"notes_entries"/
        );
        assert.deepEqual(await readdir(history), files);
        assert.equal(await readFile(join(history, 'meta/_journal.json'), 'utf8'), journal);
        assert.deepEqual((await readdir(join(history, 'meta'))).sort(), [
          '0000_snapshot.json',
          '_journal.json',
        ]);

        // With a default it is accepted.
        const defaulted = table('notes_entries', {
          id: t.id(),
          body: t.string(500),
          owner: t.string(40).default('nobody'),
          createdAt: t.createdAt(),
        });
        await write({ notes: defaulted });
        assert.equal((await generate({ notes: defaulted })).unchanged, false);
      } finally {
        await rm(ws, { recursive: true, force: true });
      }
    });
  }
});
