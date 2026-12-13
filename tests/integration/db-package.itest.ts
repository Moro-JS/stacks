// Run with: npx tsx --test tests/integration/db-package.itest.ts
// Needs the compose databases from tests/integration/compose.yaml.
// A non-UTC zone makes any local-time storage visible in the UTC assertions below.
process.env.TZ = 'America/New_York';

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';
import mysql from 'mysql2/promise';
import { table, t } from '../../src/kit/index.js';
import { writeDbPackage } from '../../src/codegen/drizzle/index.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const bin = (name: string): string => join(root, 'node_modules/.bin', name);

const orgs = table('tenancy_orgs', {
  id: t.id(),
  name: t.string(120),
  slug: t.string(64).unique(),
  createdAt: t.createdAt(),
  updatedAt: t.updatedAt(),
});

const members = table(
  'tenancy_members',
  {
    id: t.id(),
    orgId: t.fk(() => orgs, { onDelete: 'cascade' }),
    userId: t.ref(),
    role: t.enum(['owner', 'admin', 'member']).default('member'),
    createdAt: t.createdAt(),
  },
  { uniques: [['orgId', 'userId']], indexes: [['userId']] }
);

const things = table('tenancy_things', {
  id: t.id(),
  apiKey: t.token(64).unique(),
  meta: t.json(),
  active: t.bool().default(true),
  attempts: t.int().default(0),
  big: t.bigint(),
  seenAt: t.timestamp().nullable(),
});

const categories = table('tenancy_categories', {
  id: t.id(),
  name: t.string(40),
  parentId: t.fk(() => categories, { onDelete: 'set null' }).nullable(),
});

// Two tables that reference each other: both sides nullable so rows can be created in turn.
const chickens = table('tenancy_chickens', {
  id: t.id(),
  eggId: t.fk(() => eggs, { onDelete: 'set null' }).nullable(),
});
const eggs = table('tenancy_eggs', {
  id: t.id(),
  chickenId: t.fk(() => chickens, { onDelete: 'set null' }).nullable(),
});

const modules = [
  { module: 'tenancy', tables: { orgs, members, things, categories, chickens, eggs } },
];

type Dialect = 'postgres' | 'mysql' | 'sqlite';

interface Target {
  dialect: Dialect;
  url: string;
  admin: { url: string };
}

const targets: Target[] = [
  {
    dialect: 'postgres',
    url: 'postgres://stack:stack@127.0.0.1:55432/spike_kit',
    admin: { url: 'postgres://stack:stack@127.0.0.1:55432/stack' },
  },
  {
    dialect: 'mysql',
    url: 'mysql://root:stack@127.0.0.1:53306/spike_kit',
    admin: { url: 'mysql://root:stack@127.0.0.1:53306/stack' },
  },
  {
    dialect: 'sqlite',
    url: `file:${join(root, 'tests/.tmp/sqlite-data/spike_kit.db')}`,
    admin: { url: '' },
  },
];

async function resetDatabase(target: Target): Promise<void> {
  if (target.dialect === 'sqlite') {
    const dir = join(root, 'tests/.tmp/sqlite-data');
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
  } else if (target.dialect === 'postgres') {
    const client = new pg.Client({ connectionString: target.admin.url });
    await client.connect();
    await client.query('DROP DATABASE IF EXISTS spike_kit WITH (FORCE)');
    await client.query('CREATE DATABASE spike_kit');
    await client.end();
  } else {
    const conn = await mysql.createConnection(target.admin.url);
    await conn.query('DROP DATABASE IF EXISTS spike_kit');
    await conn.query('CREATE DATABASE spike_kit');
    await conn.end();
  }
}

// The consumer file is typechecked against the generated package, so row types are covered too.
const consumer = `import { createDb, dialect, insertIfAbsent, insertReturning, upsert, affectedRows, isUniqueViolation, eq, like, ping, migrate, dbNow, dbTime, type CreateDbOptions, isDeadlock, retryTransaction, type DbOrTx, type Db } from './src/index.js';
import { orgs, members, things, categories, chickens, eggs } from './src/schema/tenancy.js';
import type { StackDb, StackTx } from '@morojs/stacks/kit';

// The generated package augments StackTypes, so these must be the Drizzle types, not unknown.
type IsUnknown<T> = unknown extends T ? true : false;
export const dbTyped: IsUnknown<StackDb> = false;
export const txTyped: IsUnknown<StackTx> = false;
export function kitSelect(db: StackDb) {
  return db.select().from(orgs);
}
export function kitTxSelect(tx: StackTx) {
  return tx.select().from(orgs);
}
export function projectDbIsStackDb(url: string) {
  return kitSelect(createDb(url, { max: 2 }).db);
}
export const readiness = [ping, migrate, isDeadlock, dbNow, dbTime];
export const opts: CreateDbOptions = { max: 1, connectTimeoutMs: 50, onError: () => undefined };
export function retries(db: Db, tx: StackTx) {
  // A transaction cannot be retried from inside itself.
  // @ts-expect-error retryTransaction takes a database, not a transaction
  void retryTransaction(tx, async () => 1);
  return retryTransaction(db, async t => (await t.select().from(orgs)).length);
}

// The portable row-lock clause must type-check on every dialect, in the positions modules use.
export async function locking(db: Db) {
  return db.transaction(async tx => {
    const one = await tx.select({ id: orgs.id }).from(orgs).where(eq(orgs.id, 'x')).for('update');
    const batch = await tx
      .select({ org: orgs, at: dbNow })
      .from(orgs)
      .where(eq(orgs.name, 'n'))
      .orderBy(orgs.createdAt)
      .limit(5)
      .for('update', { skipLocked: true });
    const ids: string[] = [...one.map(r => r.id), ...batch.map(r => r.org.id)];
    void like(orgs.name, 'n%');
    return ids;
  });
}

export async function sample(db: DbOrTx) {
  const org = await insertReturning(db, orgs, { id: 'x', name: 'n', slug: 's' });
  const created: Date = org.createdAt;
  const row = await insertReturning(db, members, { id: 'm', orgId: org.id, userId: 'u' });
  const role: 'owner' | 'admin' | 'member' = row.role;
  await upsert(db, orgs, { id: 'x', name: 'n', slug: 's' }, { target: orgs.slug, set: { name: 'm' } });
  const meta: unknown = (await db.select().from(things).where(eq(things.active, true)))[0]?.meta;
  // Must compile on every dialect, not only the one generated.
  const flavour: string = dialect === 'postgres' ? 'pg' : 'my';
  const added: boolean = await insertIfAbsent(db, orgs, { id: 'x', name: 'n', slug: 's' });
  return { created, role, meta, flavour, added, affectedRows, isUniqueViolation, createDb };
}
`;

for (const target of targets) {
  describe(`generated @stack/db (${target.dialect})`, () => {
    const dir = join(root, 'tests/.tmp', `db-${target.dialect}`);
    const sqlite = target.dialect === 'sqlite';
    const noSqlite = {
      skip: sqlite
        ? 'a server-database behaviour; the SQLite equivalent is tested separately'
        : false,
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let mod: any;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let schema: any;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let handle: { db: any; close: () => Promise<unknown> };

    before(async () => {
      await rm(dir, { recursive: true, force: true });
      await resetDatabase(target);
      await writeDbPackage(dir, { dialect: target.dialect, modules, migrationsDir: './drizzle' });
      await writeFile(join(dir, 'check.ts'), consumer);
      // Two copies of the same package name would trip jest-haste-map in the unit run.
      const pkgPath = join(dir, 'package.json');
      const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
      assert.equal(pkg.name, '@stack/db');
      await writeFile(pkgPath, JSON.stringify({ ...pkg, name: `@stack/db-${target.dialect}` }));

      const opts = {
        cwd: dir,
        encoding: 'utf8' as const,
        stdio: 'pipe' as const,
        env: { ...process.env, DATABASE_URL: target.url },
      };
      execFileSync(bin('drizzle-kit'), ['generate', '--config', 'drizzle.config.ts'], opts);

      mod = await import(pathToFileURL(join(dir, 'src/index.ts')).href);
      const migrationsFolder = join(dir, 'drizzle');
      await mod.migrate({ url: target.url, migrationsFolder });
      schema = await import(pathToFileURL(join(dir, 'src/schema/tenancy.ts')).href);
      handle = mod.createDb(target.url);
    });

    after(async () => {
      await handle?.close();
    });

    test('typechecks, including a consumer of the generated types', async () => {
      const tsconfig = join(root, 'tests/.tmp', `tsconfig.db-${target.dialect}.json`);
      await writeFile(
        tsconfig,
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            esModuleInterop: true,
            types: ['node'],
            typeRoots: [join(root, 'node_modules/@types')],
            paths: { '@morojs/stacks/kit': [join(root, 'src/kit/index.ts')] },
          },
          include: [`db-${target.dialect}/src`, `db-${target.dialect}/check.ts`],
        })
      );
      try {
        execFileSync(bin('tsc'), ['-p', tsconfig], { cwd: root, encoding: 'utf8', stdio: 'pipe' });
      } catch (err) {
        assert.fail((err as { stdout?: string }).stdout ?? String(err));
      }
    });

    test('migration was produced', async () => {
      const files = await readdir(join(dir, 'drizzle'));
      assert.ok(files.some(f => f.endsWith('.sql')));
    });

    test('a Date with milliseconds round-trips exactly', async () => {
      const { db } = handle;
      const when = new Date('2024-05-06T07:08:09.123Z');
      await db
        .insert(schema.things)
        .values({ id: 'd1', apiKey: 'k-date', meta: {}, big: 1, seenAt: when });
      const [row] = await db.select().from(schema.things).where(mod.eq(schema.things.id, 'd1'));
      assert.equal(row.seenAt.getTime(), when.getTime());
      assert.equal(row.seenAt.toISOString(), '2024-05-06T07:08:09.123Z');
    });

    test('token columns are case-sensitive', async () => {
      const { db } = handle;
      await db.insert(schema.things).values({ id: 'c1', apiKey: 'ABC', meta: {}, big: 1 });
      await db.insert(schema.things).values({ id: 'c2', apiKey: 'abc', meta: {}, big: 1 });
      const rows = await db.select().from(schema.things).where(mod.eq(schema.things.apiKey, 'abc'));
      assert.deepEqual(
        rows.map((r: { id: string }) => r.id),
        ['c2']
      );
      await assert.rejects(
        db.insert(schema.things).values({ id: 'c3', apiKey: 'abc', meta: {}, big: 1 }),
        (err: unknown) => mod.isUniqueViolation(err)
      );
    });

    test('json, boolean, int, bigint and enum default round-trip', async () => {
      const { db } = handle;
      const meta = { a: [1, 2, { b: null }], s: 'x' };
      const big = 9_007_199_254_740_000;
      await db
        .insert(schema.things)
        .values({ id: 'j1', apiKey: 'k-json', meta, big, active: false, attempts: 7 });
      const [row] = await db.select().from(schema.things).where(mod.eq(schema.things.id, 'j1'));
      assert.deepEqual(row.meta, meta);
      assert.strictEqual(row.active, false);
      assert.strictEqual(row.attempts, 7);
      assert.strictEqual(row.big, big);
      assert.strictEqual(row.seenAt, null);

      const [defaults] = await db
        .select()
        .from(schema.things)
        .where(mod.eq(schema.things.id, 'c1'));
      assert.strictEqual(defaults.active, true);
      assert.strictEqual(defaults.attempts, 0);

      const org = await mod.insertReturning(db, schema.orgs, {
        id: 'o-enum',
        name: 'n',
        slug: 'enum',
      });
      const member = await mod.insertReturning(db, schema.members, {
        id: 'm-enum',
        orgId: org.id,
        userId: 'u1',
      });
      assert.equal(member.role, 'member');
    });

    test('onDelete cascade removes dependent rows', async () => {
      const { db } = handle;
      await mod.insertReturning(db, schema.orgs, { id: 'o-cas', name: 'n', slug: 'cascade' });
      await db.insert(schema.members).values({ id: 'm-cas', orgId: 'o-cas', userId: 'u-cas' });
      await db.delete(schema.orgs).where(mod.eq(schema.orgs.id, 'o-cas'));
      const rows = await db.select().from(schema.members).where(mod.eq(schema.members.id, 'm-cas'));
      assert.equal(rows.length, 0);
    });

    test('foreign key rejects a missing parent', async () => {
      const { db } = handle;
      await assert.rejects(
        db.insert(schema.members).values({ id: 'm-orphan', orgId: 'nope', userId: 'u' })
      );
    });

    test('insertReturning returns the full row', async () => {
      const { db } = handle;
      const before = Date.now();
      const row = await mod.insertReturning(db, schema.orgs, {
        id: 'o-ret',
        name: 'Ret',
        slug: 'ret',
      });
      assert.equal(row.id, 'o-ret');
      assert.equal(row.name, 'Ret');
      assert.ok(row.createdAt instanceof Date);
      assert.ok(row.createdAt.getTime() >= before - 1000);
      assert.ok(row.updatedAt instanceof Date);
    });

    test('upsert inserts then updates, and refreshes updatedAt', async () => {
      const { db } = handle;
      const values = { id: 'o-up', name: 'first', slug: 'upsert' };
      await mod.upsert(db, schema.orgs, values, {
        target: schema.orgs.slug,
        set: { name: 'second' },
      });
      const [a] = await db.select().from(schema.orgs).where(mod.eq(schema.orgs.slug, 'upsert'));
      assert.equal(a.name, 'first');
      await new Promise(r => setTimeout(r, 15));
      await mod.upsert(
        db,
        schema.orgs,
        { ...values, id: 'o-up2' },
        {
          target: schema.orgs.slug,
          set: { name: 'second' },
        }
      );
      const rows = await db.select().from(schema.orgs).where(mod.eq(schema.orgs.slug, 'upsert'));
      assert.equal(rows.length, 1);
      assert.equal(rows[0].name, 'second');
      assert.equal(rows[0].id, 'o-up');
      assert.ok(rows[0].updatedAt.getTime() > a.updatedAt.getTime());
    });

    test('affectedRows counts updates and deletes', async () => {
      const { db } = handle;
      for (const n of [1, 2, 3]) {
        await db.insert(schema.orgs).values({ id: `o-aff${n}`, name: 'aff', slug: `aff${n}` });
      }
      const updated = await db
        .update(schema.orgs)
        .set({ name: 'aff2' })
        .where(mod.eq(schema.orgs.name, 'aff'));
      assert.equal(mod.affectedRows(updated), 3);
      const none = await db
        .update(schema.orgs)
        .set({ name: 'x' })
        .where(mod.eq(schema.orgs.id, 'missing'));
      assert.equal(mod.affectedRows(none), 0);
      const deleted = await db.delete(schema.orgs).where(mod.eq(schema.orgs.name, 'aff2'));
      assert.equal(mod.affectedRows(deleted), 3);
    });

    test('isUniqueViolation distinguishes duplicates from other errors', async () => {
      const { db } = handle;
      await db.insert(schema.orgs).values({ id: 'o-dup', name: 'n', slug: 'dup' });
      const dup = await db
        .insert(schema.orgs)
        .values({ id: 'o-dup2', name: 'n', slug: 'dup' })
        .then(
          () => null,
          (e: unknown) => e
        );
      assert.ok(dup);
      assert.equal(mod.isUniqueViolation(dup), true);
      const other = await db
        .insert(schema.members)
        .values({ id: 'm-x', orgId: 'nope', userId: 'u' })
        .then(
          () => null,
          (e: unknown) => e
        );
      assert.ok(other);
      assert.equal(mod.isUniqueViolation(other), false);
    });

    test('a throwing transaction rolls back', async () => {
      const { db } = handle;
      await assert.rejects(
        db.transaction(async (tx: unknown) => {
          await mod.insertReturning(tx, schema.orgs, { id: 'o-tx', name: 'n', slug: 'tx' });
          throw new Error('boom');
        }),
        /boom/
      );
      const rows = await db.select().from(schema.orgs).where(mod.eq(schema.orgs.id, 'o-tx'));
      assert.equal(rows.length, 0);

      const row = await db.transaction((tx: unknown) =>
        mod.insertReturning(tx, schema.orgs, { id: 'o-tx2', name: 'n', slug: 'tx2' })
      );
      assert.equal(row.id, 'o-tx2');
    });
    test('timestamps are stored as UTC wall-clock time, whatever the process zone', async () => {
      const { db } = handle;
      assert.equal(new Date('2024-01-15T12:00:00Z').getHours(), 7, 'process zone is New York');
      const when = new Date('2024-07-04T23:30:45.678Z');
      await db
        .insert(schema.things)
        .values({ id: 'utc1', apiKey: 'k-utc', meta: {}, big: 1, seenAt: when });
      if (target.dialect === 'sqlite') {
        // Stored as UTC epoch milliseconds, whatever the process zone.
        const rows = await db.all(
          mod.sql`select seen_at as v from tenancy_things where id = 'utc1'`
        );
        assert.equal(rows[0].v, Date.UTC(2024, 6, 4, 23, 30, 45, 678));
        return;
      }
      const raw =
        target.dialect === 'postgres'
          ? await db.execute(
              mod.sql`select to_char(seen_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.MS') as v from tenancy_things where id = 'utc1'`
            )
          : (
              await db.execute(
                mod.sql`select cast(seen_at as char) as v from tenancy_things where id = 'utc1'`
              )
            )[0];
      const value = (Array.isArray(raw) ? raw[0] : raw.rows[0]).v;
      assert.equal(value, '2024-07-04 23:30:45.678');
    });

    test('self-referencing foreign key works and sets null on delete', async () => {
      const { db } = handle;
      await db.insert(schema.categories).values({ id: 'cat-root', name: 'root' });
      await db
        .insert(schema.categories)
        .values({ id: 'cat-kid', name: 'kid', parentId: 'cat-root' });
      await assert.rejects(
        db.insert(schema.categories).values({ id: 'cat-bad', name: 'x', parentId: 'nope' })
      );
      await db.delete(schema.categories).where(mod.eq(schema.categories.id, 'cat-root'));
      const [kid] = await db
        .select()
        .from(schema.categories)
        .where(mod.eq(schema.categories.id, 'cat-kid'));
      assert.strictEqual(kid.parentId, null);
    });

    test('mutually referencing tables work', async () => {
      const { db } = handle;
      await db.insert(schema.chickens).values({ id: 'ch1' });
      await db.insert(schema.eggs).values({ id: 'eg1', chickenId: 'ch1' });
      await db
        .update(schema.chickens)
        .set({ eggId: 'eg1' })
        .where(mod.eq(schema.chickens.id, 'ch1'));
      await assert.rejects(
        db.update(schema.chickens).set({ eggId: 'nope' }).where(mod.eq(schema.chickens.id, 'ch1'))
      );
      await db.delete(schema.eggs).where(mod.eq(schema.eggs.id, 'eg1'));
      const [chicken] = await db
        .select()
        .from(schema.chickens)
        .where(mod.eq(schema.chickens.id, 'ch1'));
      assert.strictEqual(chicken.eggId, null);
    });

    test('insertIfAbsent inserts once, leaves the row alone, and reports honestly', async () => {
      const { db } = handle;
      assert.equal(
        await mod.insertIfAbsent(db, schema.orgs, { id: 'o-ia', name: 'first', slug: 'ia' }),
        true
      );
      assert.equal(
        await mod.insertIfAbsent(db, schema.orgs, { id: 'o-ia2', name: 'second', slug: 'ia' }),
        false
      );
      const rows = await db.select().from(schema.orgs).where(mod.eq(schema.orgs.slug, 'ia'));
      assert.equal(rows.length, 1);
      assert.equal(rows[0].id, 'o-ia');
      assert.equal(rows[0].name, 'first');
    });

    test('insertIfAbsent still throws for errors other than the duplicate', async () => {
      const { db } = handle;
      await assert.rejects(
        mod.insertIfAbsent(db, schema.members, { id: 'm-ia', orgId: 'nope', userId: 'u' }),
        (err: unknown) => !mod.isUniqueViolation(err)
      );
    });

    test('a false insertIfAbsent leaves the transaction usable', async () => {
      const { db } = handle;
      await mod.insertIfAbsent(db, schema.orgs, { id: 'o-iat', name: 'n', slug: 'iat' });
      const count = await db.transaction(async (tx: any) => {
        const added = await mod.insertIfAbsent(tx, schema.orgs, {
          id: 'o-iat2',
          name: 'n',
          slug: 'iat',
        });
        assert.equal(added, false);
        const rows = await tx.select().from(schema.orgs).where(mod.eq(schema.orgs.slug, 'iat'));
        await tx.insert(schema.orgs).values({ id: 'o-iat3', name: 'n', slug: 'iat3' });
        return rows.length;
      });
      assert.equal(count, 1);
      const rows = await db.select().from(schema.orgs).where(mod.eq(schema.orgs.id, 'o-iat3'));
      assert.equal(rows.length, 1);
    });

    test('select ... for update locks the row until the transaction commits', async () => {
      const { db } = handle;
      await db.insert(schema.orgs).values({ id: 'o-lock', name: 'n', slug: 'lock' });
      const lock = (tx: any) =>
        tx.select().from(schema.orgs).where(mod.eq(schema.orgs.id, 'o-lock')).for('update');
      const events: string[] = [];
      let releaseA!: () => void;
      const aHolds = new Promise<void>(r => (releaseA = r));
      let aLocked!: () => void;
      const aReady = new Promise<void>(r => (aLocked = r));

      const a = db.transaction(async (tx: any) => {
        await lock(tx);
        events.push('A locked');
        aLocked();
        await aHolds;
        events.push('A commit');
      });
      await aReady;
      const b = db.transaction(async (tx: any) => {
        await lock(tx);
        events.push('B locked');
      });
      // B must still be waiting well after it started.
      await new Promise(r => setTimeout(r, 1000));
      assert.deepEqual(events, ['A locked']);
      releaseA();
      await Promise.all([a, b]);
      assert.deepEqual(events, ['A locked', 'A commit', 'B locked']);
    });

    test('insertIfAbsent reports false for a duplicate primary key with identical values', async () => {
      const { db } = handle;
      const row = { id: 'o-pk', name: 'same', slug: 'pk' };
      assert.equal(await mod.insertIfAbsent(db, schema.orgs, row), true);
      assert.equal(await mod.insertIfAbsent(db, schema.orgs, row), false);
    });

    test('insertIfAbsent reports false for a secondary unique key with a different id', async () => {
      const { db } = handle;
      assert.equal(
        await mod.insertIfAbsent(db, schema.orgs, { id: 'o-sk1', name: 'a', slug: 'sk' }),
        true
      );
      assert.equal(
        await mod.insertIfAbsent(db, schema.orgs, { id: 'o-sk2', name: 'b', slug: 'sk' }),
        false
      );
      const rows = await db.select().from(schema.orgs).where(mod.eq(schema.orgs.slug, 'sk'));
      assert.deepEqual(
        rows.map((r: { id: string }) => r.id),
        ['o-sk1']
      );
    });

    test('insertIfAbsent inside a transaction: false for each duplicate kind, then still usable', async () => {
      const { db } = handle;
      await mod.insertIfAbsent(db, schema.orgs, { id: 'o-tx-ia', name: 'a', slug: 'tx-ia' });
      await db.transaction(async (tx: any) => {
        assert.equal(
          await mod.insertIfAbsent(tx, schema.orgs, { id: 'o-tx-ia', name: 'a', slug: 'tx-ia' }),
          false
        );
        assert.equal(
          await mod.insertIfAbsent(tx, schema.orgs, { id: 'o-tx-ia9', name: 'a', slug: 'tx-ia' }),
          false
        );
        assert.equal(
          await mod.insertIfAbsent(tx, schema.orgs, { id: 'o-tx-ia3', name: 'a', slug: 'tx-ia3' }),
          true
        );
      });
      const rows = await db.select().from(schema.orgs).where(mod.eq(schema.orgs.id, 'o-tx-ia3'));
      assert.equal(rows.length, 1);
    });

    test('migrate is a no-op the second time and always closes its connection', async () => {
      const { db } = handle;
      const countSql =
        target.dialect === 'postgres'
          ? mod.sql`select count(*)::int as c from drizzle.__drizzle_migrations`
          : mod.sql`select count(*) as c from __drizzle_migrations`;
      const read = async () => {
        if (target.dialect === 'sqlite') return Number((await db.all(countSql))[0].c);
        const raw = await db.execute(countSql);
        return Number((Array.isArray(raw) ? raw[0][0] : raw.rows[0]).c);
      };
      const before = await read();
      assert.ok(before >= 1);
      await mod.migrate({ url: target.url, migrationsFolder: join(dir, 'drizzle') });
      assert.equal(await read(), before);
      await assert.rejects(
        mod.migrate({ url: target.url, migrationsFolder: join(dir, 'does-not-exist') })
      );
    });

    test('ping resolves, and rejects on a closed pool or an unreachable port', async () => {
      const { db } = handle;
      await mod.ping(db);
      await db.transaction(async (tx: unknown) => mod.ping(tx));

      const closed = mod.createDb(target.url);
      await closed.close();
      await assert.rejects(mod.ping(closed.db));

      if (target.dialect === 'sqlite') {
        // A file the process cannot create: opening fails straight away rather than at first use.
        // A path below a regular file cannot be created on any platform.
        const blocker = join(root, 'tests/.tmp/sqlite-data/not-a-directory');
        await writeFile(blocker, '');
        await assert.rejects(async () => mod.ping(mod.createDb(`file:${blocker}/x/app.db`).db));
        return;
      }
      const unreachable = mod.createDb(target.url.replace(/:\d+\//, ':1/'));
      await assert.rejects(mod.ping(unreachable.db));
      await unreachable.close().catch(() => undefined);
    });

    test('createDb max bounds the pool', async () => {
      const small = mod.createDb(target.url, { max: 1 });
      try {
        let release!: () => void;
        const held = new Promise<void>(r => (release = r));
        let started!: () => void;
        const ready = new Promise<void>(r => (started = r));
        const tx = small.db.transaction(async () => {
          started();
          await held;
        });
        await ready;
        let pinged = false;
        const waiting = mod.ping(small.db).then(() => (pinged = true));
        await new Promise(r => setTimeout(r, 500));
        // SQLite ignores max: in WAL mode a read is not held up by an open write transaction.
        assert.equal(
          pinged,
          sqlite,
          sqlite ? 'a read does not wait' : 'second connection must wait for the only one'
        );
        release();
        await tx;
        await waiting;
        assert.equal(pinged, true);
      } finally {
        await small.close();
      }
    });

    test('skipLocked lets two concurrent claimers take disjoint batches', async () => {
      const { db } = handle;
      const ids = Array.from({ length: 20 }, (_, i) => `q-${String(i).padStart(2, '0')}`);
      await db.insert(schema.categories).values(ids.map((id: string) => ({ id, name: 'queue' })));
      if (sqlite) {
        // One writer at a time: the claimers take turns, so the batches are disjoint because the
        // second one starts only after the first has marked its rows.
        const events: string[] = [];
        const claim = (label: string) =>
          db.transaction(async (tx: any) => {
            events.push(`${label} begin`);
            const rows = await tx
              .select({ id: schema.categories.id })
              .from(schema.categories)
              .where(mod.eq(schema.categories.name, 'queue'))
              .orderBy(schema.categories.id)
              .limit(10)
              .for('update', { skipLocked: true });
            const mine = rows.map((r: { id: string }) => r.id);
            await tx
              .update(schema.categories)
              .set({ name: `claimed-${label}` })
              .where(mod.inArray(schema.categories.id, mine));
            await new Promise(r => setTimeout(r, 200));
            events.push(`${label} commit`);
            return mine;
          });
        const [aIds, bIds] = await Promise.all([claim('A'), claim('B')]);
        assert.equal(aIds.length, 10);
        assert.equal(bIds.length, 10);
        assert.deepEqual([...aIds, ...bIds].sort(), ids);
        const first = events[0].slice(0, 1);
        const second = first === 'A' ? 'B' : 'A';
        assert.deepEqual(events, [
          `${first} begin`,
          `${first} commit`,
          `${second} begin`,
          `${second} commit`,
        ]);
        return;
      }
      const claim = (tx: any) =>
        tx
          .select({ id: schema.categories.id })
          .from(schema.categories)
          .where(mod.eq(schema.categories.name, 'queue'))
          .limit(10)
          .for('update', { skipLocked: true });

      let aClaimed!: () => void;
      const aReady = new Promise<void>(r => (aClaimed = r));
      let bClaimed!: () => void;
      const bReady = new Promise<void>(r => (bClaimed = r));
      const a = db.transaction(async (tx: any) => {
        const rows = await claim(tx);
        aClaimed();
        await bReady; // hold A's locks until B has claimed
        return rows.map((r: { id: string }) => r.id);
      });
      await aReady;
      const b = db.transaction(async (tx: any) => {
        // B must not wait for A, whose locks are still held.
        const rows = await Promise.race([
          claim(tx),
          new Promise((_, rej) => setTimeout(() => rej(new Error('B blocked on A')), 5000)),
        ]);
        bClaimed();
        return (rows as { id: string }[]).map(r => r.id);
      });
      const [aIds, bIds] = await Promise.all([a, b]);
      assert.equal(aIds.length, 10);
      assert.equal(bIds.length, 10);
      assert.deepEqual([...aIds, ...bIds].sort(), ids);
    });
    describe('deadlocks', () => {
      const lockRow = (tx: any, id: string) =>
        tx.select().from(schema.categories).where(mod.eq(schema.categories.id, id)).for('update');

      // Each body locks its own row, waits until both have, then reaches for the other's row.
      function bodies(prefix: string) {
        const arrived = [false, false];
        const ran = { count: 0 };
        const sync = async (i: number) => {
          // Rendezvous per attempt, but only while the other side is still expected to come.
          arrived[i] = true;
          for (let n = 0; n < 200 && !arrived[1 - i]; n++)
            await new Promise(r => setTimeout(r, 10));
        };
        const body = (i: number) => async (tx: any) => {
          ran.count++;
          await lockRow(tx, `${prefix}${i}`);
          await sync(i);
          await lockRow(tx, `${prefix}${1 - i}`);
          return i;
        };
        return { body, ran, reset: () => arrived.fill(false) };
      }

      async function seed(prefix: string) {
        await db_(handle)
          .insert(schema.categories)
          .values([
            { id: `${prefix}0`, name: 'dl' },
            { id: `${prefix}1`, name: 'dl' },
          ]);
      }
      const db_ = (h: { db: any }) => h.db;

      test(
        'a real deadlock aborts exactly one side with an error isDeadlock recognises',
        noSqlite,
        async () => {
          await seed('dla');
          const { db } = handle;
          const { body } = bodies('dla');
          const started = Date.now();
          const results = await Promise.allSettled([
            db.transaction(body(0)),
            db.transaction(body(1)),
          ]);
          const failed = results.filter(r => r.status === 'rejected') as PromiseRejectedResult[];
          assert.equal(failed.length, 1, 'exactly one transaction is the victim');
          assert.equal(mod.isDeadlock(failed[0].reason), true);
          assert.equal(mod.isUniqueViolation(failed[0].reason), false);
          console.log(
            `# ${target.dialect}: deadlock detected after ${Date.now() - started} ms, victim: ${results.findIndex(r => r.status === 'rejected') === 0 ? 'first-started' : 'second-started'}`
          );
        }
      );

      test('retryTransaction reruns the victim so both complete', noSqlite, async () => {
        await seed('dlb');
        const { db } = handle;
        const { body, ran, reset } = bodies('dlb');
        // The retried body finds nobody to rendezvous with once the other side has committed.
        const run = (i: number) => mod.retryTransaction(db, body(i), { baseDelayMs: 5 });
        reset();
        const results = await Promise.all([run(0), run(1)]);
        assert.deepEqual(results.sort(), [0, 1]);
        assert.ok(ran.count > 2, `bodies ran ${ran.count} times`);
      });

      test('retries: 0 surfaces the deadlock', noSqlite, async () => {
        await seed('dlc');
        const { db } = handle;
        const { body } = bodies('dlc');
        const results = await Promise.allSettled([
          mod.retryTransaction(db, body(0), { retries: 0 }),
          mod.retryTransaction(db, body(1), { retries: 0 }),
        ]);
        const failed = results.filter(r => r.status === 'rejected') as PromiseRejectedResult[];
        assert.equal(failed.length, 1);
        assert.equal(mod.isDeadlock(failed[0].reason), true);
      });

      test('retryTransaction does not retry other errors and rethrows them unchanged', async () => {
        const { db } = handle;
        await db.insert(schema.orgs).values({ id: 'o-rt', name: 'n', slug: 'rt' });
        let runs = 0;
        let thrown: unknown;
        await mod
          .retryTransaction(db, async (tx: any) => {
            runs++;
            await tx.insert(schema.orgs).values({ id: 'o-rt2', name: 'n', slug: 'rt' });
          })
          .catch((e: unknown) => (thrown = e));
        assert.equal(runs, 1);
        assert.equal(mod.isUniqueViolation(thrown), true);
        assert.equal(mod.isDeadlock(thrown), false);

        const sentinel = new Error('mine');
        await assert.rejects(
          mod.retryTransaction(db, async () => {
            throw sentinel;
          }),
          (e: unknown) => e === sentinel
        );
      });

      test('isDeadlock is false for unrelated errors', () => {
        assert.equal(mod.isDeadlock(new Error('x')), false);
        assert.equal(mod.isDeadlock({ code: 'ER_LOCK_WAIT_TIMEOUT', errno: 1205 }), false);
        assert.equal(mod.isDeadlock({ code: '55P03' }), false);
        assert.equal(mod.isDeadlock({ cause: { errno: 1213 } }), target.dialect === 'mysql');
        assert.equal(mod.isDeadlock({ cause: { code: '40P01' } }), target.dialect === 'postgres');
        assert.equal(mod.isDeadlock({ code: 'SQLITE_CONSTRAINT_UNIQUE' }), false);
        for (const code of ['SQLITE_BUSY', 'SQLITE_BUSY_SNAPSHOT', 'SQLITE_LOCKED']) {
          assert.equal(mod.isDeadlock({ cause: { code } }), sqlite, code);
          assert.equal(mod.isDeadlock({ cause: { extendedCode: code } }), sqlite, code);
        }
      });

      // SQLite has one writer, so no deadlock can form. What it has instead is a writer that
      // waits for the lock and gives up after connectTimeoutMs; that is the error isDeadlock
      // recognises, and retrying the whole transaction is the right response.
      describe('a second writer (sqlite)', { skip: !sqlite }, () => {
        const holdWriteLock = async (ms: number) => {
          let release!: () => void;
          const released = new Promise<void>(r => (release = r));
          let held!: () => void;
          const ready = new Promise<void>(r => (held = r));
          const tx = handle.db.transaction(async () => {
            held();
            await released;
          });
          await ready;
          setTimeout(release, ms);
          return tx;
        };

        test('waits for the first, without blocking the process', async () => {
          const impatient = mod.createDb(target.url);
          try {
            const holder = holdWriteLock(400);
            let ticks = 0;
            const timer = setInterval(() => ticks++, 20);
            const t0 = Date.now();
            await impatient.db.insert(schema.orgs).values({ id: 'o-w1', name: 'n', slug: 'w1' });
            clearInterval(timer);
            await holder;
            assert.ok(Date.now() - t0 >= 300, 'the write waited for the lock');
            assert.ok(ticks >= 8, `the event loop kept running while waiting (${ticks} ticks)`);
          } finally {
            await impatient.close();
          }
        });

        test('gives up after connectTimeoutMs with an error isDeadlock recognises', async () => {
          const impatient = mod.createDb(target.url, { connectTimeoutMs: 150 });
          try {
            const holder = holdWriteLock(700);
            const t0 = Date.now();
            const err = await impatient.db
              .transaction(async () => 1)
              .then(
                () => null,
                (e: unknown) => e
              );
            const elapsed = Date.now() - t0;
            assert.ok(err, 'the second writer failed');
            assert.equal(mod.isDeadlock(err), true);
            assert.equal(mod.isUniqueViolation(err), false);
            assert.ok(elapsed >= 100 && elapsed < 600, `failed after ${elapsed} ms`);
            await holder;
            await impatient.db.transaction(async () => 1); // the lock is free again
          } finally {
            await impatient.close();
          }
        });

        test('retryTransaction reruns it until the lock is free', async () => {
          const impatient = mod.createDb(target.url, { connectTimeoutMs: 100 });
          try {
            const holder = holdWriteLock(450);
            let runs = 0;
            const id = await mod.retryTransaction(
              impatient.db,
              async (tx: any) => {
                runs++;
                await tx.insert(schema.orgs).values({ id: 'o-w2', name: 'n', slug: 'w2' });
                return 'o-w2';
              },
              { retries: 10, baseDelayMs: 30 }
            );
            await holder;
            assert.equal(id, 'o-w2');
            assert.equal(runs, 1, 'the body only runs once the transaction has begun');
            const rows = await handle.db
              .select()
              .from(schema.orgs)
              .where(mod.eq(schema.orgs.id, 'o-w2'));
            assert.equal(rows.length, 1);
          } finally {
            await impatient.close();
          }
        });

        test('waits for a writer in another process, and stays usable afterwards', async () => {
          // Another process holds the file's write lock for 600 ms.
          const client = join(root, 'node_modules/@libsql/client');
          const holder = spawn(
            process.execPath,
            [
              '-e',
              `const { createClient } = require(${JSON.stringify(client)});
               (async () => {
                 const c = createClient({ url: ${JSON.stringify(target.url)} });
                 const tx = await c.transaction();
                 await tx.execute("insert into tenancy_orgs (id, name, slug, created_at, updated_at) values ('o-x1', 'n', 'x1', 0, 0)");
                 console.log('held');
                 setTimeout(async () => { await tx.commit(); process.exit(0); }, 600);
               })();`,
            ],
            { stdio: ['ignore', 'pipe', 'inherit'] }
          );
          const exited = new Promise(resolve => holder.on('exit', resolve));
          await new Promise(resolve => holder.stdout.once('data', resolve));
          try {
            for (const n of [1, 2, 3]) {
              const t0 = Date.now();
              await handle.db.transaction((tx: any) =>
                tx.insert(schema.orgs).values({ id: `o-x2${n}`, name: 'n', slug: `x2${n}` })
              );
              if (n === 1) assert.ok(Date.now() - t0 >= 400, 'the first write waited for the lock');
            }
          } finally {
            await exited;
          }
          const rows = await handle.db
            .select()
            .from(schema.orgs)
            .where(mod.eq(schema.orgs.id, 'o-x1'));
          assert.equal(rows.length, 1);
        });

        test('retryTransaction with retries: 0 surfaces the busy error', async () => {
          const impatient = mod.createDb(target.url, { connectTimeoutMs: 100 });
          try {
            const holder = holdWriteLock(500);
            await assert.rejects(
              mod.retryTransaction(impatient.db, async () => 1, { retries: 0 }),
              (e: unknown) => mod.isDeadlock(e)
            );
            await holder;
          } finally {
            await impatient.close();
          }
        });
      });
    });
    test(
      'a connection the server drops while idle does not crash the process',
      noSqlite,
      async () => {
        const errors: unknown[] = [];
        const small = mod.createDb(target.url, { max: 1, onError: (e: unknown) => errors.push(e) });
        try {
          const raw = await small.db.execute(
            target.dialect === 'postgres'
              ? mod.sql`select pg_backend_pid() as id`
              : mod.sql`select connection_id() as id`
          );
          const id = Number((Array.isArray(raw) ? raw[0][0] : raw.rows[0]).id);
          await handle.db.execute(
            target.dialect === 'postgres'
              ? mod.sql`select pg_terminate_backend(${id})`
              : mod.sql.raw(`kill ${id}`)
          );
          await new Promise(r => setTimeout(r, 750));
          if (target.dialect === 'postgres') {
            assert.ok(errors.length >= 1, 'onError was called for the terminated idle connection');
          }
          await mod.ping(small.db);
        } finally {
          await small.close();
        }
      }
    );

    test('waiting for a connection is bounded by connectTimeoutMs', noSqlite, async () => {
      const small = mod.createDb(target.url, { max: 1, connectTimeoutMs: 400 });
      try {
        let release!: () => void;
        const held = new Promise<void>(r => (release = r));
        let started!: () => void;
        const ready = new Promise<void>(r => (started = r));
        const tx = small.db.transaction(async () => {
          started();
          await held;
        });
        await ready;
        const t0 = Date.now();
        const err: any = await mod.ping(small.db).then(
          () => null,
          (e: unknown) => e
        );
        const elapsed = Date.now() - t0;
        assert.ok(err, 'the second query rejected');
        const text = `${err.message} ${err.cause?.message ?? ''}`;
        assert.match(text, /timeout|timed out/i);
        assert.ok(elapsed >= 300 && elapsed < 3000, `rejected after ${elapsed} ms`);
        release();
        await tx;
        await mod.ping(small.db); // the abandoned wait did not leak the connection
      } finally {
        await small.close();
      }
    });

    test('like treats a backslash as the escape character on every database', async () => {
      const { db } = handle;
      await db.insert(schema.categories).values([
        { id: 'like-1', name: 'lk_a_b.x' },
        { id: 'like-2', name: 'lk_axb.y' },
        { id: 'like-3', name: 'lk100%' },
        { id: 'like-4', name: 'lk100 percent' },
      ]);
      const names = async (pattern: string) =>
        (
          await db
            .select({ name: schema.categories.name })
            .from(schema.categories)
            .where(mod.like(schema.categories.name, pattern))
            .orderBy(schema.categories.name)
        ).map((r: { name: string }) => r.name);
      assert.deepEqual(await names('lk\\_a\\_b%'), ['lk_a_b.x']);
      assert.deepEqual(await names('lk100\\%'), ['lk100%']);
      assert.deepEqual((await names('lk100%')).sort(), ['lk100 percent', 'lk100%']);
    });

    test('dbTime returns the database clock as a Date, also inside a transaction', async () => {
      const { db } = handle;
      const outside: Date = await mod.dbTime(db);
      assert.ok(outside instanceof Date);
      assert.ok(Math.abs(outside.getTime() - Date.now()) < 2000);
      await db.transaction(async (tx: any) => {
        const inside = await mod.dbTime(tx);
        assert.ok(inside instanceof Date);
        assert.ok(Math.abs(inside.getTime() - Date.now()) < 2000);
      });
    });

    test('selecting dbNow yields a Date on every dialect', async () => {
      const [row] = await handle.db.select({ now: mod.dbNow }).from(schema.orgs).limit(1);
      assert.ok(row.now instanceof Date);
      assert.ok(Math.abs(row.now.getTime() - Date.now()) < 2000);
    });

    test('a value written with dbNow reads back as what dbTime returned', async () => {
      const { db } = handle;
      await db.transaction(async (tx: any) => {
        await tx
          .insert(schema.things)
          .values({ id: 'dbt-1', apiKey: 'k-dbt-1', meta: {}, big: 1, seenAt: mod.dbNow });
        const time: Date = await mod.dbTime(tx);
        const [row] = await tx
          .select()
          .from(schema.things)
          .where(mod.eq(schema.things.id, 'dbt-1'));
        assert.ok(
          Math.abs(row.seenAt.getTime() - time.getTime()) <= 50,
          `${row.seenAt.toISOString()} vs ${time.toISOString()}`
        );
      });
    });

    test('dbNow is the UTC database clock', async () => {
      const { db } = handle;
      const minute = 60_000;
      await db.insert(schema.things).values([
        { id: 'now-db', apiKey: 'k-now-db', meta: {}, big: 1, seenAt: mod.dbNow },
        {
          id: 'now-past',
          apiKey: 'k-now-past',
          meta: {},
          big: 1,
          seenAt: new Date(Date.now() - minute),
        },
        {
          id: 'now-future',
          apiKey: 'k-now-future',
          meta: {},
          big: 1,
          seenAt: new Date(Date.now() + minute),
        },
      ]);
      const [row] = await db.select().from(schema.things).where(mod.eq(schema.things.id, 'now-db'));
      assert.ok(Math.abs(row.seenAt.getTime() - Date.now()) < 2000, `${row.seenAt.toISOString()}`);
      const ids = (
        await db
          .select({ id: schema.things.id })
          .from(schema.things)
          .where(
            mod.and(
              mod.lte(schema.things.seenAt, mod.dbNow),
              mod.inArray(schema.things.id, ['now-past', 'now-future'])
            )
          )
      ).map((r: { id: string }) => r.id);
      assert.deepEqual(ids, ['now-past']);
    });

    describe('sqlite specifics', { skip: !sqlite }, () => {
      // Drizzle puts the driver's message on the cause.
      const failsWith = (pattern: RegExp) => (e: any) =>
        pattern.test(String(e.cause?.message ?? e.message));

      test('foreign keys are enforced on every connection, including a transaction', async () => {
        const { db } = handle;
        await db.insert(schema.orgs).values({ id: 'o-fk', name: 'n', slug: 'fk' });
        await db.insert(schema.members).values({ id: 'm-fk', orgId: 'o-fk', userId: 'u' });
        // A transaction runs on a connection of its own, and the pool opens more under load.
        await assert.rejects(
          db.transaction((tx: any) =>
            tx.insert(schema.members).values({ id: 'm-fk2', orgId: 'nope', userId: 'u' })
          ),
          failsWith(/FOREIGN KEY/i)
        );
        await Promise.all(
          Array.from({ length: 6 }, (_, i) =>
            assert.rejects(
              db.insert(schema.members).values({ id: `m-fk-p${i}`, orgId: 'nope', userId: 'u' })
            )
          )
        );
        await db.transaction((tx: any) =>
          tx.delete(schema.orgs).where(mod.eq(schema.orgs.id, 'o-fk'))
        );
        const rows = await db
          .select()
          .from(schema.members)
          .where(mod.eq(schema.members.id, 'm-fk'));
        assert.equal(rows.length, 0, 'the cascade ran inside the transaction');
      });

      test('the database file uses write-ahead logging', async () => {
        const rows = await handle.db.all(mod.sql`pragma journal_mode`);
        assert.equal(rows[0].journal_mode, 'wal');
      });

      test('string and token lengths are enforced like varchar(n)', async () => {
        const { db } = handle;
        await db.insert(schema.orgs).values({ id: 'o-len', name: 'x'.repeat(120), slug: 'len' });
        await assert.rejects(
          db.insert(schema.orgs).values({ id: 'o-len2', name: 'x'.repeat(121), slug: 'len2' }),
          failsWith(/CHECK/i)
        );
        await assert.rejects(
          db
            .insert(schema.things)
            .values({ id: 'th-len', apiKey: 'k'.repeat(65), meta: {}, big: 1 }),
          failsWith(/CHECK/i)
        );
        await assert.rejects(
          db.insert(schema.orgs).values({ id: 'i'.repeat(37), name: 'n', slug: 'len3' }),
          failsWith(/CHECK/i)
        );
        // Characters, not bytes: the same unit varchar(n) counts.
        await db.insert(schema.orgs).values({ id: 'o-len4', name: 'é'.repeat(120), slug: 'len4' });
        const violation = await db
          .insert(schema.orgs)
          .values({ id: 'o-len5', name: 'x'.repeat(121), slug: 'len5' })
          .then(
            () => null,
            (e: unknown) => e
          );
        assert.equal(mod.isUniqueViolation(violation), false);
      });

      test('int is held to 32 bits like the other databases', async () => {
        const { db } = handle;
        await db
          .insert(schema.things)
          .values({ id: 'int-ok', apiKey: 'k-int-ok', meta: {}, big: 1, attempts: 2147483647 });
        await assert.rejects(
          db
            .insert(schema.things)
            .values({ id: 'int-bad', apiKey: 'k-int-bad', meta: {}, big: 1, attempts: 2147483648 }),
          failsWith(/CHECK/i)
        );
      });

      test('createDb makes the directory of a file URL and takes the same options', async () => {
        const nested = join(root, 'tests/.tmp/sqlite-data/a/b/c.db');
        const errors: unknown[] = [];
        const made = mod.createDb(`file:${nested}`, {
          max: 1,
          onError: (e: unknown) => errors.push(e),
        });
        try {
          await mod.ping(made.db);
          assert.deepEqual(errors, []);
        } finally {
          await made.close();
        }
      });
    });
  });
}

for (const dialect of ['postgres', 'mysql', 'sqlite'] as const) {
  test(`an empty project generates a package that typechecks (${dialect})`, async () => {
    const dir = join(root, 'tests/.tmp', `db-${dialect}-empty`);
    await rm(dir, { recursive: true, force: true });
    await writeDbPackage(dir, { dialect, modules: [] });
    const pkgPath = join(dir, 'package.json');
    const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
    await writeFile(pkgPath, JSON.stringify({ ...pkg, name: `@stack/db-${dialect}-empty` }));
    // Importing the kit makes the package's StackTypes augmentation resolvable.
    await writeFile(
      join(dir, 'check.ts'),
      `import type { StackDb } from '@morojs/stacks/kit';\nimport { createDb } from './src/index.js';\nexport const f = (db: StackDb) => db.$count;\nexport const g = () => f(createDb('x').db);\n`
    );
    const tsconfig = join(root, 'tests/.tmp', `tsconfig.db-${dialect}-empty.json`);
    await writeFile(
      tsconfig,
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          esModuleInterop: true,
          types: ['node'],
          typeRoots: [join(root, 'node_modules/@types')],
          paths: { '@morojs/stacks/kit': [join(root, 'src/kit/index.ts')] },
        },
        include: [`db-${dialect}-empty/src`, `db-${dialect}-empty/check.ts`],
      })
    );
    try {
      execFileSync(bin('tsc'), ['-p', tsconfig], { cwd: root, encoding: 'utf8', stdio: 'pipe' });
    } catch (err) {
      assert.fail((err as { stdout?: string }).stdout ?? String(err));
    }
  });
}
