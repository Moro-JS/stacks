import { describe, test, expect } from '@jest/globals';
import { table, t } from '../../src/kit/tables/index.js';
import {
  generateDbPackage,
  generateSchemaSource,
  type ModuleTables,
} from '../../src/codegen/drizzle/index.js';

const orgs = table('tenancy_orgs', {
  id: t.id(),
  name: t.string(120),
  slug: t.string(64).unique(),
  ownerId: t.ref(),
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
    token: t.token(64).nullable(),
    meta: t.json().nullable(),
    active: t.bool().default(true),
    seen: t.int().default(0),
    big: t.bigint().nullable(),
    at: t.timestamp().nullable(),
    note: t.text().nullable(),
  },
  { uniques: [['orgId', 'userId']], indexes: [['userId']] }
);

const mod: ModuleTables = { module: 'tenancy', tables: { orgs, members } };

describe('generateSchemaSource (postgres)', () => {
  const src = generateSchemaSource(mod, 'postgres');

  test('uses pg-core, varchar ids and tz-aware ms timestamps in date mode', () => {
    expect(src).toContain("from 'drizzle-orm/pg-core'");
    expect(src).toContain("id: varchar('id', { length: 36 }).primaryKey()");
    expect(src).toContain(
      "timestamp('created_at', { precision: 3, withTimezone: true, mode: 'date' }).notNull().$defaultFn(() => new Date())"
    );
    expect(src).toContain('.$onUpdateFn(() => new Date())');
    expect(src).not.toContain('varcharBin');
  });

  test('maps the other column types', () => {
    expect(src).toContain("meta: jsonb('meta')");
    expect(src).toContain("active: boolean('active').notNull().default(true)");
    expect(src).toContain("seen: integer('seen').notNull().default(0)");
    expect(src).toContain("big: bigint('big', { mode: 'number' })");
    expect(src).toContain("note: text('note')");
    expect(src).toContain(
      "role: varchar('role', { length: 16, enum: ['owner', 'admin', 'member'] }).notNull().default('member')"
    );
  });

  test('writes named foreign key, unique and index constraints', () => {
    expect(src).toContain("foreignKey({ name: 'tenancy_members_org_id_fk'");
    expect(src).toContain(".onDelete('cascade')");
    expect(src).toContain("unique('tenancy_orgs_slug_uq').on(t.slug)");
    expect(src).toContain("unique('tenancy_members_org_id_user_id_uq').on(t.orgId, t.userId)");
    expect(src).toContain("index('tenancy_members_user_id_idx').on(t.userId)");
    expect(src).toContain('foreignColumns: [orgs.id]');
  });

  test('snake_cases column names and keeps export names', () => {
    expect(src).toContain("ownerId: varchar('owner_id'");
    expect(src).toContain("export const orgs = pgTable('tenancy_orgs'");
  });
});

describe('generateSchemaSource (mysql)', () => {
  const src = generateSchemaSource(mod, 'mysql');

  test('uses mysql-core and datetime(3) in date mode', () => {
    expect(src).toContain("from 'drizzle-orm/mysql-core'");
    expect(src).toContain("datetime('created_at', { fsp: 3, mode: 'date' })");
    expect(src).toContain("meta: json('meta')");
    expect(src).toContain("seen: int('seen')");
  });

  test('id, ref, fk and token columns are case-sensitive; string columns are not', () => {
    expect(src).toContain('collate utf8mb4_bin');
    expect(src).toContain("id: varcharBin('id', { length: 36 }).primaryKey()");
    expect(src).toContain("ownerId: varcharBin('owner_id', { length: 36 })");
    expect(src).toContain("orgId: varcharBin('org_id', { length: 36 })");
    expect(src).toContain("token: varcharBin('token', { length: 64 })");
    expect(src).toContain("name: varchar('name', { length: 120 })");
  });

  test('omits the custom type when no table is generated', () => {
    const plain = table('tenancy_plain', { id: t.id(), name: t.string(5) });
    expect(generateSchemaSource({ module: 'tenancy', tables: { plain } }, 'mysql')).toContain(
      'varcharBin'
    );
    expect(generateSchemaSource({ module: 'tenancy', tables: {} }, 'mysql')).not.toContain(
      'customType'
    );
  });

  test('enum length is the longest value, minimum 16', () => {
    const long = table('tenancy_long', {
      id: t.id(),
      kind: t.enum(['a', 'a-really-long-enum-value']),
    });
    const out = generateSchemaSource({ module: 'tenancy', tables: { long } }, 'mysql');
    expect(out).toContain("length: 24, enum: ['a', 'a-really-long-enum-value']");
  });
});

describe('generateSchemaSource (sqlite)', () => {
  const src = generateSchemaSource(mod, 'sqlite');

  test('uses sqlite-core with text ids and millisecond integer timestamps', () => {
    expect(src).toContain("from 'drizzle-orm/sqlite-core'");
    expect(src).toContain("export const orgs = sqliteTable('tenancy_orgs'");
    expect(src).toContain("id: text('id').primaryKey()");
    expect(src).toContain("ownerId: text('owner_id').notNull()");
    expect(src).toContain(
      "createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().$defaultFn(() => new Date())"
    );
    expect(src).toContain('.$onUpdateFn(() => new Date())');
    expect(src).not.toContain('varcharBin');
  });

  test('maps the other column types', () => {
    expect(src).toContain("meta: text('meta', { mode: 'json' })");
    expect(src).toContain("active: integer('active', { mode: 'boolean' }).notNull().default(true)");
    expect(src).toContain("seen: integer('seen', { mode: 'number' }).notNull().default(0)");
    expect(src).toContain("big: integer('big', { mode: 'number' })");
    expect(src).toContain("note: text('note')");
    expect(src).toContain(
      "role: text('role', { enum: ['owner', 'admin', 'member'] }).notNull().default('member')"
    );
  });

  test('writes named foreign key, unique and index constraints', () => {
    expect(src).toContain("foreignKey({ name: 'tenancy_members_org_id_fk'");
    expect(src).toContain(".onDelete('cascade')");
    expect(src).toContain("unique('tenancy_orgs_slug_uq').on(t.slug)");
    expect(src).toContain("index('tenancy_members_user_id_idx').on(t.userId)");
    expect(src).toContain('(t): SQLiteTableExtraConfigValue[] =>');
  });

  test('states the lengths and the int range SQLite would otherwise ignore', () => {
    expect(src).toContain("import { sql } from 'drizzle-orm';");
    expect(src).toContain("check('tenancy_orgs_name_len', sql`length(${t.name}) <= 120`)");
    expect(src).toContain("check('tenancy_orgs_id_len', sql`length(${t.id}) <= 36`)");
    expect(src).toContain("check('tenancy_members_token_len', sql`length(${t.token}) <= 64`)");
    expect(src).toContain(
      "check('tenancy_members_seen_range', sql`${t.seen} between -2147483648 and 2147483647`)"
    );
    // Free-length columns have nothing to check.
    expect(src).not.toContain('tenancy_members_note_len');
  });
});

describe('long constraint names', () => {
  test('are shortened deterministically to 63 characters', () => {
    const name = 'tenancy_' + 'x'.repeat(40);
    const long = table(
      name,
      { id: t.id(), aVeryLongColumnNameIndeed: t.string(10), anotherLongColumnName: t.string(10) },
      { uniques: [['aVeryLongColumnNameIndeed', 'anotherLongColumnName']] }
    );
    const src = generateSchemaSource({ module: 'tenancy', tables: { long } }, 'postgres');
    const match = /unique\('([^']+)'\)/.exec(src);
    expect(match?.[1].length).toBe(63);
    expect(generateSchemaSource({ module: 'tenancy', tables: { long } }, 'postgres')).toBe(src);
  });
});

describe('generateDbPackage', () => {
  const other = table('billing_plans', { id: t.id(), name: t.string(40) });
  const input = (dialect: 'postgres' | 'mysql' | 'sqlite') => ({
    dialect,
    modules: [
      { module: 'tenancy', tables: { orgs, members } },
      { module: 'billing', tables: { other } },
    ],
  });

  test('emits the documented file set for every dialect', () => {
    for (const dialect of ['postgres', 'mysql', 'sqlite'] as const) {
      const files = generateDbPackage(input(dialect));
      expect(Object.keys(files)).toEqual([
        'drizzle.config.ts',
        'package.json',
        'src/client.ts',
        'src/dialect.ts',
        ...(dialect === 'sqlite' ? ['src/for-update.ts'] : []),
        'src/helpers.ts',
        'src/index.ts',
        'src/migrate.ts',
        'src/schema/billing.ts',
        'src/schema/index.ts',
        'src/schema/tenancy.ts',
        'src/types.ts',
      ]);
      expect(files['src/dialect.ts']).toContain(
        `export const dialect: 'postgres' | 'mysql' | 'sqlite' = '${dialect}';`
      );
      expect(files['src/index.ts']).toContain('insertIfAbsent');
      expect(files['src/schema/index.ts']).toContain("export * as billing from './billing.js';");
    }
  });

  test('client and helpers match the dialect', () => {
    const pg = generateDbPackage(input('postgres'));
    expect(pg['src/client.ts']).toContain("from 'drizzle-orm/node-postgres'");
    expect(pg['src/helpers.ts']).toContain('.returning()');
    expect(pg['src/helpers.ts']).toContain('onConflictDoNothing()');
    expect(pg['src/helpers.ts']).toContain("'23505'");
    expect(pg['src/helpers.ts']).toContain("'40P01'");
    expect(pg['src/helpers.ts']).toContain("'40001'");
    expect(pg['src/helpers.ts']).toContain('export async function retryTransaction');
    expect(pg['src/helpers.ts']).toContain("date_trunc('milliseconds', now())");
    expect(pg['src/client.ts']).toContain("pool.on('error'");
    expect(pg['src/client.ts']).toContain('connectionTimeoutMillis');
    expect(pg['src/client.ts']).toContain('CreateDbOptions');
    expect(pg['src/index.ts']).toContain('isDeadlock,');
    expect(pg['src/index.ts']).toContain('retryTransaction,');
    expect(pg['src/index.ts']).toContain('dbNow,');
    expect(pg['src/index.ts']).toContain('type CreateDbOptions');
    expect(JSON.parse(pg['package.json']).dependencies.pg).toBeDefined();

    const my = generateDbPackage(input('mysql'));
    expect(my['src/client.ts']).toContain("from 'drizzle-orm/mysql2'");
    expect(my['src/helpers.ts']).toContain('onDuplicateKeyUpdate');
    expect(my['src/helpers.ts']).not.toContain('.returning()');
    expect(my['src/helpers.ts']).not.toContain('.ignore()');
    expect(my['src/helpers.ts']).toContain('ER_LOCK_DEADLOCK');
    expect(my['src/helpers.ts']).toContain('e.errno === 1213');
    expect(my['src/helpers.ts']).not.toContain('1205');
    expect(my['src/helpers.ts']).toContain('utc_timestamp(3)');
    expect(my['src/client.ts']).toContain('connectTimeout: timeoutMs');
    expect(my['src/client.ts']).toContain('waiting for a database connection');
    expect(JSON.parse(my['package.json']).dependencies.mysql2).toBeDefined();
    expect(JSON.parse(my['package.json']).name).toBe('@stack/db');
  });

  test('sqlite client, helpers and row-lock clause', () => {
    const lite = generateDbPackage(input('sqlite'));
    expect(lite['src/client.ts']).toContain("from 'drizzle-orm/libsql'");
    expect(lite['src/client.ts']).toContain("from '@libsql/client'");
    expect(lite['src/client.ts']).toContain('PRAGMA journal_mode = WAL');
    expect(lite['src/client.ts']).toContain('PRAGMA foreign_keys');
    expect(lite['src/client.ts']).toContain('class WriteLock');
    expect(lite['src/client.ts']).toContain('connectTimeoutMs');
    expect(lite['src/client.ts']).toContain('max is accepted for parity and ignored');
    expect(lite['src/helpers.ts']).toContain('.returning()');
    expect(lite['src/helpers.ts']).toContain('onConflictDoNothing()');
    expect(lite['src/helpers.ts']).toContain('onConflictDoUpdate');
    expect(lite['src/helpers.ts']).toContain('SQLITE_CONSTRAINT_UNIQUE');
    expect(lite['src/helpers.ts']).toContain('SQLITE_CONSTRAINT_PRIMARYKEY');
    expect(lite['src/helpers.ts']).toContain('SQLITE_(BUSY|LOCKED)');
    expect(lite['src/helpers.ts']).toContain('export async function retryTransaction');
    expect(lite['src/helpers.ts']).toContain("strftime('%s', 'now')");
    expect(lite['src/index.ts']).toContain('dbNow,');
    expect(lite['src/helpers.ts']).toContain('export function like');
    expect(lite['src/index.ts']).toContain("like,\n} from './helpers.js'");
    expect(lite['src/index.ts']).not.toMatch(/\n  like,\n  lt,/);
    expect(generateDbPackage(input('postgres'))['src/index.ts']).toMatch(/\n  like,\n  lt,/);
    expect(lite['src/migrate.ts']).toContain('drizzle-orm/libsql/migrator');
    expect(lite['src/migrate.ts']).toContain('finally');
    expect(lite['src/for-update.ts']).toContain("declare module 'drizzle-orm/sqlite-core");
    expect(lite['src/for-update.ts']).toContain("for(strength: 'update' | 'share'");
    expect(lite['src/client.ts']).toContain("import './for-update.js';");
    const pkg = JSON.parse(lite['package.json']);
    expect(pkg.dependencies['@libsql/client']).toBeDefined();
    expect(pkg.dependencies['drizzle-orm']).toBeDefined();
    expect(pkg.dependencies.pg).toBeUndefined();
  });

  test('every dialect exports dbTime and a dbNow that selects as a Date', () => {
    for (const dialect of ['postgres', 'mysql', 'sqlite'] as const) {
      const files = generateDbPackage(input(dialect));
      expect(files['src/helpers.ts']).toContain(
        'export async function dbTime(db: DbOrTx): Promise<Date>'
      );
      expect(files['src/helpers.ts']).toContain('.mapWith(toDate)');
      expect(files['src/helpers.ts']).toContain("typeof value === 'number'");
      expect(files['src/index.ts']).toContain('dbTime,');
    }
  });

  test('only sqlite carries the row-lock shim', () => {
    for (const dialect of ['postgres', 'mysql'] as const) {
      const files = generateDbPackage(input(dialect));
      expect(files['src/for-update.ts']).toBeUndefined();
      expect(files['src/client.ts']).not.toContain('for-update');
    }
  });

  test('is deterministic regardless of module order', () => {
    const a = generateDbPackage(input('postgres'));
    const reversed = input('postgres');
    reversed.modules.reverse();
    const b = generateDbPackage(reversed);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    for (const dialect of ['mysql', 'sqlite'] as const) {
      expect(JSON.stringify(generateDbPackage(input(dialect)))).toBe(
        JSON.stringify(generateDbPackage(input(dialect)))
      );
    }
  });

  test('rejects unknown dialects', () => {
    expect(() => generateDbPackage({ dialect: 'oracle' as never, modules: [] })).toThrow(
      /Unknown dialect/
    );
  });

  test('rejects invalid definitions with module and table in the message', () => {
    const bad = table('wrong_name', { id: t.id() });
    expect(() =>
      generateDbPackage({ dialect: 'postgres', modules: [{ module: 'tenancy', tables: { bad } }] })
    ).toThrow(/module "tenancy", table "wrong_name"/);
  });

  test('writes a drizzle-kit config listing each module file, sorted', () => {
    const config = generateDbPackage(input('postgres'))['drizzle.config.ts'];
    expect(config).toContain("dialect: 'postgresql'");
    expect(config.indexOf('./src/schema/billing.ts')).toBeLessThan(
      config.indexOf('./src/schema/tenancy.ts')
    );
    expect(config).toContain('process.env.DATABASE_URL');
    expect(config).toContain('out: "../../apps/api/drizzle"');
    expect(generateDbPackage(input('mysql'))['drizzle.config.ts']).toContain("dialect: 'mysql'");
    expect(generateDbPackage(input('sqlite'))['drizzle.config.ts']).toContain("dialect: 'sqlite'");

    const custom = generateDbPackage({ ...input('postgres'), migrationsDir: './drizzle' });
    expect(custom['drizzle.config.ts']).toContain('out: "./drizzle"');
  });

  test('self and mutual foreign keys carry an explicit config return type', () => {
    const cats = table('tenancy_cats', {
      id: t.id(),
      parentId: t.fk(() => cats, { onDelete: 'set null' }).nullable(),
    });
    const pg = generateSchemaSource({ module: 'tenancy', tables: { cats } }, 'postgres');
    expect(pg).toContain('(t): PgTableExtraConfigValue[] =>');
    expect(pg).toContain('type PgTableExtraConfigValue');
    const my = generateSchemaSource({ module: 'tenancy', tables: { cats } }, 'mysql');
    expect(my).toContain('(t): MySqlTableExtraConfigValue[] =>');
    const lite = generateSchemaSource({ module: 'tenancy', tables: { cats } }, 'sqlite');
    expect(lite).toContain('(t): SQLiteTableExtraConfigValue[] =>');
    expect(lite).toContain('type SQLiteTableExtraConfigValue');
  });

  test('augments the kit types and declares the peer dependency', () => {
    for (const dialect of ['postgres', 'mysql', 'sqlite'] as const) {
      const files = generateDbPackage(input(dialect));
      expect(files['src/types.ts']).toContain("declare module '@morojs/stacks/kit'");
      expect(files['src/types.ts']).toContain('db: Db;');
      expect(files['src/types.ts']).toContain('tx: Tx;');
      expect(files['src/index.ts']).toContain("import './types.js';");
      expect(JSON.parse(files['package.json']).peerDependencies).toEqual({
        '@morojs/stacks': '*',
      });
    }
  });

  test('migrate, ping and the pool size option are generated per dialect', () => {
    const pg = generateDbPackage(input('postgres'));
    expect(pg['src/migrate.ts']).toContain('drizzle-orm/node-postgres/migrator');
    expect(pg['src/migrate.ts']).toContain('finally');
    expect(pg['src/helpers.ts']).toContain('export async function ping');
    const my = generateDbPackage(input('mysql'));
    expect(my['src/migrate.ts']).toContain('drizzle-orm/mysql2/migrator');
    expect(my['src/client.ts']).toContain('connectionLimit');
    expect(my['src/helpers.ts']).toContain('export async function ping');
    expect(generateDbPackage(input('sqlite'))['src/helpers.ts']).toContain(
      'export async function ping'
    );
    expect(pg['src/index.ts']).toContain("export { migrate } from './migrate.js';");
    expect(pg['src/index.ts']).toContain('ping,');
  });

  test('an empty project has an empty schema list and index', () => {
    for (const dialect of ['postgres', 'mysql', 'sqlite'] as const) {
      const files = generateDbPackage({ dialect, modules: [] });
      expect(files['src/schema/index.ts']).toContain('export {};');
      expect(files['drizzle.config.ts']).toMatch(/schema: \[\s*\],/);
      expect(Object.keys(files).filter(f => f.startsWith('src/schema/'))).toEqual([
        'src/schema/index.ts',
      ]);
    }
  });
});
