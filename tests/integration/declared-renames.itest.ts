// Run with: npx tsx --test tests/integration/declared-renames.itest.ts
// SQLite always runs (a temporary file, no Docker). PostgreSQL and MySQL run when the test
// servers from tests/integration/compose.yaml are reachable (`npm run db:up`), and are skipped
// otherwise.
//
// A new module version renames a bounded, uniquely indexed column and a whole table, declared with
// `.renamedFrom(...)` and `renamedFrom:`. The migration generation must not ask drizzle-kit
// anything, the rows must keep their values under the new names, the unique and the length limit
// must hold under the new names, and a third run must generate nothing.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import net from 'node:net';
import process from 'node:process';
import { mkdir, readdir, readFile, rm, symlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import mysql from 'mysql2/promise';
import pg from 'pg';
import { table, t } from '../../src/kit/index.js';
import { writeDbPackage } from '../../src/codegen/drizzle/index.js';
import { generateMigration } from '../../src/cli/migrate.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

type Dialect = 'postgres' | 'mysql' | 'sqlite';

const orgs1 = table('ren_orgs', {
  id: t.id(),
  slug: t.string(64).unique(),
  title: t.string(50),
});
const members1 = table('ren_members', {
  id: t.id(),
  orgId: t.fk(() => orgs1, { onDelete: 'cascade' }),
  name: t.string(30),
});

const orgs2 = table('ren_orgs', {
  id: t.id(),
  code: t.string(64).unique().renamedFrom('slug'),
  title: t.string(50),
});
const people2 = table(
  'ren_people',
  {
    id: t.id(),
    orgId: t.fk(() => orgs2, { onDelete: 'cascade' }),
    name: t.string(30),
  },
  { renamedFrom: 'ren_members' }
);

function reachable(port: number): Promise<boolean> {
  return new Promise(done => {
    const socket = net.connect({ port, host: '127.0.0.1', timeout: 500 });
    socket.once('connect', () => {
      socket.destroy();
      done(true);
    });
    socket.once('error', () => done(false));
    socket.once('timeout', () => {
      socket.destroy();
      done(false);
    });
  });
}

type Row = Record<string, unknown>;

const targets: { dialect: Dialect; port?: number }[] = [
  { dialect: 'sqlite' },
  { dialect: 'postgres', port: 55432 },
  { dialect: 'mysql', port: 53306 },
];

for (const target of targets) {
  const { dialect } = target;
  describe(`declared renames (${dialect})`, () => {
    const ws = join(root, 'tests/.tmp', `renames-${dialect}`);
    const dbDir = join(ws, 'packages/db');
    const history = join(ws, 'apps/api/drizzle');
    const dbName = 'rename_test';
    const url =
      dialect === 'sqlite'
        ? `file:${join(ws, 'data/app.db')}`
        : dialect === 'postgres'
          ? `postgres://stack:stack@127.0.0.1:55432/${dbName}`
          : `mysql://root:stack@127.0.0.1:53306/${dbName}`;
    const env = { ...process.env, DATABASE_URL: url };
    const q = (name: string): string => (dialect === 'postgres' ? `"${name}"` : `\`${name}\``);
    let up = true;
    // eslint-disable-next-line no-unused-vars
    let exec: (sql: string, params?: unknown[]) => Promise<Row[]>;
    let close: () => Promise<unknown> = async () => undefined;

    const kit = (command: string): string =>
      execFileSync(
        join(root, 'node_modules/.bin/drizzle-kit'),
        [command, '--config', 'drizzle.config.ts'],
        { cwd: dbDir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
      );
    const write = (tables: Record<string, unknown>): Promise<unknown> =>
      writeDbPackage(dbDir, {
        dialect,
        modules: [{ module: 'ren', tables: tables as never }],
        migrationsDir: '../../apps/api/drizzle',
      });
    // The project's own generation step, as `migrate` runs it.
    const generate = (tables: unknown[]) =>
      generateMigration(ws, join(dbDir, 'drizzle.config.ts'), env, {
        history,
        tables: async () => [
          {
            module: 'ren',
            tables: Object.fromEntries(tables.map((d, i) => [`t${i}`, d])) as never,
          },
        ],
      });
    const sqlFiles = async (): Promise<string[]> =>
      (await readdir(history)).filter(f => f.endsWith('.sql')).sort();

    before(async () => {
      if (target.port && !(await reachable(target.port))) {
        up = false;
        return;
      }
      await rm(ws, { recursive: true, force: true });
      await mkdir(join(ws, 'data'), { recursive: true });
      await symlink(join(root, 'node_modules'), join(ws, 'node_modules'), 'dir');
      if (dialect === 'sqlite') return;
      if (dialect === 'postgres') {
        const admin = new pg.Client({
          connectionString: 'postgres://stack:stack@127.0.0.1:55432/stack',
        });
        await admin.connect();
        await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
        await admin.query(`CREATE DATABASE ${dbName}`);
        await admin.end();
        const client = new pg.Client({ connectionString: url });
        await client.connect();
        exec = async (sql, params) => {
          let n = 0;
          return (
            await client.query(
              sql.replace(/\?/g, () => `$${++n}`),
              params
            )
          ).rows;
        };
        close = () => client.end();
      } else {
        const admin = await mysql.createConnection('mysql://root:stack@127.0.0.1:53306/stack');
        await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
        await admin.query(`CREATE DATABASE ${dbName}`);
        await admin.end();
        const client = await mysql.createConnection(url);
        exec = async (sql, params) => (await client.query(sql, params))[0] as Row[];
        close = () => client.end();
      }
    });
    after(async () => {
      await close();
      // KEEP_RENAMES=1 leaves the workspace for inspection.
      if (process.env.KEEP_RENAMES) return;
      await rm(ws, { recursive: true, force: true });
    });

    test('renames a column and a table, keeps the data, and settles', async ctx => {
      if (!up) return ctx.skip('the test database server is not running');
      // Version 1, applied, with rows.
      await write({ orgs: orgs1, members: members1 });
      await generate([orgs1, members1]);
      kit('migrate');
      let sqlite: Database.Database | undefined;
      if (dialect === 'sqlite') {
        const file = new Database(join(ws, 'data/app.db'));
        sqlite = file;
        file.pragma('foreign_keys = ON');
        exec = async (sql, params = []) => {
          const st = file.prepare(sql);
          return st.reader ? (st.all(...params) as Row[]) : (st.run(...params), []);
        };
      }
      try {
        const org = (
          id: string,
          c: string,
          code: string,
          title: string,
          params = [id, code, title]
        ) => exec(`INSERT INTO ${q('ren_orgs')} (id, ${q(c)}, title) VALUES (?, ?, ?)`, params);
        await org('o1', 'slug', 'acme', 'Acme');
        await org('o2', 'slug', 'globex', 'Globex');
        await exec(`INSERT INTO ${q('ren_members')} (id, org_id, name) VALUES (?, ?, ?)`, [
          'm1',
          'o1',
          'Ann',
        ]);

        // Version 2: both renames are declared, so no question is asked and nothing is dropped.
        await write({ orgs: orgs2, people: people2 });
        const before = await sqlFiles();
        await generate([orgs2, people2]);
        const added = (await sqlFiles()).filter(f => !before.includes(f));
        assert.ok(added.length >= 1);
        const rename = await readFile(join(history, added[0]!), 'utf8');
        assert.ok(
          rename.includes(`ALTER TABLE ${q('ren_members')} RENAME TO ${q('ren_people')};`),
          rename
        );
        assert.ok(
          rename.includes(
            `ALTER TABLE ${q('ren_orgs')} RENAME COLUMN ${q('slug')} TO ${q('code')};`
          ),
          rename
        );
        kit('migrate');

        assert.deepEqual(
          await exec(`SELECT id, ${q('code')}, title FROM ${q('ren_orgs')} ORDER BY id`),
          [
            { id: 'o1', code: 'acme', title: 'Acme' },
            { id: 'o2', code: 'globex', title: 'Globex' },
          ]
        );
        assert.deepEqual(await exec(`SELECT id, org_id, name FROM ${q('ren_people')}`), [
          { id: 'm1', org_id: 'o1', name: 'Ann' },
        ]);
        // The unique holds under the new name.
        await assert.rejects(org('o3', 'code', 'acme', 'Dup'));
        // So does the length limit (a CHECK on SQLite, varchar(64) elsewhere).
        await assert.rejects(org('o4', 'code', 'x'.repeat(65), 'Long'));
        // And the foreign key of the renamed table still points at the orgs.
        await assert.rejects(
          exec(`INSERT INTO ${q('ren_people')} (id, org_id, name) VALUES (?, ?, ?)`, [
            'm2',
            'nope',
            'Bob',
          ])
        );

        // A third run has nothing to do.
        const settled = await sqlFiles();
        const again = await generate([orgs2, people2]);
        assert.equal(again.unchanged, true);
        assert.deepEqual(await sqlFiles(), settled);
      } finally {
        sqlite?.close();
      }
    });
  });
}
