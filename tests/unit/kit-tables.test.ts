import { describe, test, expect } from '@jest/globals';
import {
  table,
  t,
  isTableDef,
  newId,
  validateModuleTables,
  type ModuleTables,
} from '../../src/kit/index.js';
import { generateSchemaSource } from '../../src/codegen/drizzle/index.js';

const orgs = table('tenancy_orgs', {
  id: t.id(),
  name: t.string(120),
  slug: t.string(64).unique(),
});

function check(tables: ModuleTables['tables'], module = 'tenancy'): void {
  validateModuleTables([{ module, tables }]);
}

describe('t builders', () => {
  test('modifiers return new builders and leave the original untouched', () => {
    const base = t.string(10);
    const modified = base.nullable().unique().default('x');
    expect(base.def).toEqual({ kind: 'string', nullable: false, unique: false, length: 10 });
    expect(modified.def).toMatchObject({ nullable: true, unique: true, default: 'x' });
  });

  test('fk carries target thunk and onDelete', () => {
    const def = t.fk(() => orgs, { onDelete: 'cascade' }).def;
    expect(def.kind).toBe('fk');
    expect(def.onDelete).toBe('cascade');
    expect(def.target?.()).toBe(orgs);
  });

  test('enum records its values', () => {
    expect(t.enum(['a', 'b']).def.values).toEqual(['a', 'b']);
  });
});

describe('table()', () => {
  test('produces a branded plain-data definition', () => {
    expect(isTableDef(orgs)).toBe(true);
    expect(orgs.name).toBe('tenancy_orgs');
    expect(Object.keys(orgs.columns)).toEqual(['id', 'name', 'slug']);
    expect(isTableDef({ name: 'x' })).toBe(false);
    expect(isTableDef(null)).toBe(false);
    expect(isTableDef(JSON.parse(JSON.stringify({ ...orgs })))).toBe(true);
  });

  test('tenantScoped adds an indexed orgId ref', () => {
    const scoped = table('tenancy_items', { id: t.id() }, { tenantScoped: true });
    expect(scoped.columns.orgId.kind).toBe('ref');
    expect(scoped.indexes).toContainEqual(['orgId']);
    expect(scoped.tenantScoped).toBe(true);
  });

  test('tenantScoped conflicts with an existing orgId', () => {
    expect(() =>
      table('tenancy_items', { id: t.id(), orgId: t.ref() }, { tenantScoped: true })
    ).toThrow(/orgId/);
  });

  test('unknown column in uniques or indexes throws, and the types reject it', () => {
    expect(() =>
      table('tenancy_items', { id: t.id() }, { uniques: [['id', 'nope' as 'id']] })
    ).toThrow(/unknown column "nope"/);
    // @ts-expect-error 'nope' is not a column key of this table
    const bad = () => table('tenancy_items', { id: t.id() }, { indexes: [['nope']] });
    expect(bad).toThrow();
  });

  test('rejects a non-builder column', () => {
    expect(() => table('tenancy_items', { id: {} as never })).toThrow(/not a t\.\* builder/);
  });

  test('newId returns distinct uuids', () => {
    expect(newId()).toMatch(/^[0-9a-f-]{36}$/);
    expect(newId()).not.toBe(newId());
  });
});

describe('validateModuleTables', () => {
  test('accepts a valid module', () => {
    const members = table('tenancy_members', {
      id: t.id(),
      orgId: t.fk(() => orgs, { onDelete: 'cascade' }),
      role: t.enum(['owner', 'member']).default('member'),
    });
    expect(() => check({ orgs, members })).not.toThrow();
  });

  test('table name must be <module>_<snake_case>', () => {
    const bad = table('orgs', { id: t.id() });
    expect(() => check({ bad })).toThrow(/module "tenancy", table "orgs".*tenancy_/);
    const camel = table('tenancy_myOrgs', { id: t.id() });
    expect(() => check({ camel })).toThrow(/snake_case/);
    const other = table('billing_orgs', { id: t.id() });
    expect(() => check({ other })).toThrow(/module "tenancy", table "billing_orgs"/);
  });

  test('two tables sharing a database name', () => {
    const a = table('tenancy_same', { id: t.id() });
    const b = table('tenancy_same', { id: t.id() });
    expect(() => check({ a, b })).toThrow(/already used/);
    expect(() =>
      validateModuleTables([
        { module: 'tenancy', tables: { a } },
        { module: 'tenancy', tables: { b } },
      ])
    ).toThrow(/already used/);
  });

  test('string and token need a positive length', () => {
    const noLen = table('tenancy_a', { id: t.id(), name: t.string(undefined as never) });
    expect(() => check({ noLen })).toThrow(
      /module "tenancy", table "tenancy_a", column "name".*length/
    );
    const noTok = table('tenancy_b', { id: t.id(), key: t.token(0) });
    expect(() => check({ noTok })).toThrow(/column "key"/);
  });

  test('unique or indexed strings are capped at 255', () => {
    const unique = table('tenancy_a', { id: t.id(), s: t.string(300).unique() });
    expect(() => check({ unique })).toThrow(/column "s".*255/);
    const indexed = table('tenancy_b', { id: t.id(), s: t.token(256) }, { indexes: [['s']] });
    expect(() => check({ indexed })).toThrow(/column "s".*255/);
    const composite = table('tenancy_c', { id: t.id(), s: t.string(256) }, { uniques: [['s']] });
    expect(() => check({ composite })).toThrow(/255/);
    const plain = table('tenancy_d', { id: t.id(), s: t.string(1000) });
    expect(() => check({ plain })).not.toThrow();
  });

  test('text and json cannot be unique, indexed or defaulted', () => {
    const u = table('tenancy_a', { id: t.id(), body: t.text().unique() });
    expect(() => check({ u })).toThrow(/column "body".*unique or indexed/);
    const i = table('tenancy_b', { id: t.id(), data: t.json() }, { indexes: [['data']] });
    expect(() => check({ i })).toThrow(/column "data"/);
    const d = table('tenancy_c', { id: t.id(), body: t.text().default('x' as never) });
    expect(() => check({ d })).toThrow(/column "body".*default/);
    const j = table('tenancy_d', { id: t.id(), data: t.json().default('{}' as never) });
    expect(() => check({ j })).toThrow(/column "data".*default/);
  });

  test('fk must point at a table of the same module', () => {
    const elsewhere = table('billing_plans', { id: t.id() });
    const child = table('tenancy_child', {
      id: t.id(),
      planId: t.fk(() => elsewhere, { onDelete: 'restrict' }),
    });
    expect(() => check({ child })).toThrow(
      /module "tenancy", table "tenancy_child", column "planId".*t\.ref\(\)/
    );
  });

  test('fk set null requires nullable', () => {
    const child = table('tenancy_child', {
      id: t.id(),
      orgId: t.fk(() => orgs, { onDelete: 'set null' }),
    });
    expect(() => check({ orgs, child })).toThrow(/column "orgId".*nullable/);
  });

  test('exactly one t.id() named id', () => {
    const none = table('tenancy_a', { name: t.string(5) });
    expect(() => check({ none })).toThrow(/module "tenancy", table "tenancy_a".*no t\.id/);
    const two = table('tenancy_b', { id: t.id(), other: t.id() });
    expect(() => check({ two })).toThrow(/more than one/);
    const misnamed = table('tenancy_c', { key: t.id() });
    expect(() => check({ misnamed })).toThrow(/named "id"/);
  });

  test('enum rules and default checks', () => {
    const badDefault = table('tenancy_a', {
      id: t.id(),
      role: t.enum(['a', 'b']).default('c' as never),
    });
    expect(() => check({ badDefault })).toThrow(/column "role".*enum values/);
    const empty = table('tenancy_b', { id: t.id(), role: t.enum([]) });
    expect(() => check({ empty })).toThrow(/at least one/);
    const wrongType = table('tenancy_c', { id: t.id(), n: t.int().default('x' as never) });
    expect(() => check({ wrongType })).toThrow(/column "n".*does not match/);
    const tooLong = table('tenancy_d', { id: t.id(), s: t.string(2).default('abc') });
    expect(() => check({ tooLong })).toThrow(/longer than the column length/);
    const onId = table('tenancy_e', { id: t.id().default('x' as never) });
    expect(() => check({ onId })).toThrow(/cannot have a default/);
  });
});

describe('every column type on every dialect', () => {
  const every = table('tenancy_every', {
    id: t.id(),
    ref: t.ref(),
    fk: t.fk(() => every, { onDelete: 'set null' }).nullable(),
    token: t.token(40).unique(),
    string: t.string(40),
    text: t.text(),
    int: t.int(),
    bigint: t.bigint(),
    bool: t.bool(),
    timestamp: t.timestamp(),
    createdAt: t.createdAt(),
    updatedAt: t.updatedAt(),
    json: t.json(),
    kind: t.enum(['a', 'b']),
  });
  const kinds = Object.values(every.columns).map(c => c.kind);

  test('the sample covers every column kind the builders offer', () => {
    const offered = Object.keys(t).sort();
    expect([...new Set(kinds)].sort()).toEqual(offered);
  });

  test.each(['postgres', 'mysql', 'sqlite'] as const)('%s generates a column for each', dialect => {
    const src = generateSchemaSource({ module: 'tenancy', tables: { every } }, dialect);
    for (const key of Object.keys(every.columns)) expect(src).toContain(`  ${key}: `);
  });

  test('sqlite stores every kind in a type it compares exactly or numerically', () => {
    const src = generateSchemaSource({ module: 'tenancy', tables: { every } }, 'sqlite');
    expect(src).toContain("timestamp: integer('timestamp', { mode: 'timestamp_ms' })");
    expect(src).toContain("bool: integer('bool', { mode: 'boolean' })");
    expect(src).toContain("json: text('json', { mode: 'json' })");
    expect(src).toContain("token: text('token')");
    expect(src).not.toMatch(/varchar|collate|nocase/i);
  });
});

describe('declared renames', () => {
  test('a column and a table record what they used to be called', () => {
    const def = table(
      'tenancy_groups',
      { id: t.id(), code: t.string(20).renamedFrom('slug') },
      { renamedFrom: 'tenancy_teams' }
    );
    expect(def.columns.code!.renamedFrom).toBe('slug');
    expect(def.renamedFrom).toBe('tenancy_teams');
    expect(table('tenancy_x', { id: t.id() }).renamedFrom).toBeUndefined();
    check({ def });
  });

  test('the declaration does not change the generated schema', () => {
    const plain = table('tenancy_groups', { id: t.id(), code: t.string(20) });
    const declared = table(
      'tenancy_groups',
      { id: t.id(), code: t.string(20).renamedFrom('slug') },
      { renamedFrom: 'tenancy_teams' }
    );
    for (const dialect of ['postgres', 'mysql', 'sqlite'] as const) {
      const src = (d: typeof plain): string =>
        generateSchemaSource({ module: 'tenancy', tables: { g: d } }, dialect);
      expect(src(declared)).toBe(src(plain));
    }
  });

  test.each([
    [
      'a column renamed to itself',
      () => table('t_a', { id: t.id(), x: t.text().renamedFrom('x') }),
    ],
    [
      'old and new both present',
      () => table('t_a', { id: t.id(), x: t.text().renamedFrom('y'), y: t.text() }),
    ],
    [
      'a chain within one definition',
      () =>
        table('t_a', {
          id: t.id(),
          x: t.text().renamedFrom('y'),
          y: t.text().renamedFrom('z'),
        }),
    ],
    [
      'two columns from the same old key',
      () =>
        table('t_a', { id: t.id(), x: t.text().renamedFrom('z'), y: t.text().renamedFrom('z') }),
    ],
    ['a malformed old key', () => table('t_a', { id: t.id(), x: t.text().renamedFrom('Bad_Key') })],
    ['a table renamed to itself', () => table('t_a', { id: t.id() }, { renamedFrom: 't_a' })],
    ['a malformed old table name', () => table('t_a', { id: t.id() }, { renamedFrom: 'Old' })],
  ])('refuses %s', (_label, make) => {
    expect(make).toThrow(/renamedFrom/);
  });

  test('the old table name must not be another table of the modules, and must keep the prefix', () => {
    const a = table('tenancy_a', { id: t.id() }, { renamedFrom: 'tenancy_b' });
    const b = table('tenancy_b', { id: t.id() });
    expect(() => check({ a, b })).toThrow(/still the name of another table/);
    const wrong = table('tenancy_a', { id: t.id() }, { renamedFrom: 'other_a' });
    expect(() => check({ wrong })).toThrow(/must start with "tenancy_"/);
  });
});
