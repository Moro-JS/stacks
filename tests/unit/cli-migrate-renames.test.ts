// Declared renames: which ones are pending, the statements, and the snapshot patch, against the
// snapshots drizzle-kit really writes for each dialect.
import { beforeAll, describe, expect, test } from '@jest/globals';
import {
  hasRenames,
  patchSnapshot,
  pendingRenames,
  renameStatements,
  type SnapshotDialect,
} from '../../src/cli/migrate-renames.js';
import { table, t } from '../../src/kit/index.js';
import {
  DIALECTS,
  snapshotOf,
  versionOne,
  versionTwo,
  type Dialect,
  type Snapshot,
} from './helpers/drizzle-snapshots.js';

const SNAPSHOT_DIALECT: Record<Dialect, SnapshotDialect> = {
  postgres: 'postgresql',
  mysql: 'mysql',
  sqlite: 'sqlite',
};

const one: Record<string, Snapshot> = {};
const two: Record<string, Snapshot> = {};

beforeAll(async () => {
  for (const d of DIALECTS) {
    one[d] = await snapshotOf(d, versionOne());
    two[d] = await snapshotOf(d, versionTwo());
  }
}, 120_000);

const defs = (): ReturnType<typeof table>[] => Object.values(versionTwo());
const key = (d: Dialect, name: string): string => (d === 'postgres' ? `public.${name}` : name);
const colName = (c: unknown): string =>
  typeof c === 'string' ? c : (c as { expression: string }).expression;

describe.each(DIALECTS)('declared renames (%s)', dialect => {
  test('a declared rename is pending while the snapshot has the old name only', () => {
    const pending = pendingRenames(one[dialect]!, defs());
    expect(pending.tables).toEqual([{ from: 'ren_members', to: 'ren_people' }]);
    expect(pending.columns).toEqual([{ table: 'ren_orgs', from: 'slug', to: 'code' }]);
  });

  test('nothing is pending once the snapshot has the new names', () => {
    expect(hasRenames(pendingRenames(two[dialect]!, defs()))).toBe(false);
  });

  test('a column declared in a table that is itself renamed is found under the old table name', () => {
    const orgs = versionOne().orgs;
    const members = table(
      'ren_people',
      {
        id: t.id(),
        orgId: t.fk(() => orgs, { onDelete: 'cascade' }),
        label: t.string(30).renamedFrom('name'),
      },
      { renamedFrom: 'ren_members' }
    );
    const pending = pendingRenames(one[dialect]!, [orgs, members]);
    expect(pending.tables).toEqual([{ from: 'ren_members', to: 'ren_people' }]);
    expect(pending.columns).toEqual([{ table: 'ren_people', from: 'name', to: 'label' }]);
  });

  test('statements: tables first, quoted for the dialect', () => {
    const q = dialect === 'postgres' ? '"' : '`';
    expect(
      renameStatements(SNAPSHOT_DIALECT[dialect], pendingRenames(one[dialect]!, defs()))
    ).toEqual([
      `ALTER TABLE ${q}ren_members${q} RENAME TO ${q}ren_people${q};`,
      `ALTER TABLE ${q}ren_orgs${q} RENAME COLUMN ${q}slug${q} TO ${q}code${q};`,
    ]);
  });

  test('the patched snapshot has the new names everywhere', () => {
    const before = JSON.stringify(one[dialect]);
    const patched = patchSnapshot(one[dialect]!, pendingRenames(one[dialect]!, defs()));
    // The input is not modified.
    expect(JSON.stringify(one[dialect])).toBe(before);

    expect(Object.keys(patched.tables).sort()).toEqual(
      [key(dialect, 'ren_orgs'), key(dialect, 'ren_people')].sort()
    );
    const orgs = patched.tables[key(dialect, 'ren_orgs')];
    const people = patched.tables[key(dialect, 'ren_people')];
    expect(people.name).toBe('ren_people');

    // The column: key and name.
    expect(Object.keys(orgs.columns)).toEqual(['id', 'code', 'title']);
    expect(orgs.columns.code.name).toBe('code');

    // The unique on the renamed column, whichever way the dialect stores it.
    const uniques = [
      ...Object.values<Snapshot>(orgs.uniqueConstraints ?? {}),
      ...Object.values<Snapshot>(orgs.indexes).filter(i => i.isUnique),
    ];
    expect(uniques.map(u => u.columns.map(colName))).toContainEqual(['code']);
    expect(JSON.stringify(orgs)).not.toContain('"slug"');

    // The composite unique and the index of the renamed table keep their columns.
    const peopleUniques = [
      ...Object.values<Snapshot>(people.uniqueConstraints ?? {}),
      ...Object.values<Snapshot>(people.indexes).filter(i => i.isUnique),
    ];
    expect(peopleUniques.map(u => u.columns.map(colName))).toContainEqual(['org_id', 'name']);

    // The foreign key of the renamed table: its own side and the table it points at.
    const fk = Object.values<Snapshot>(people.foreignKeys)[0]!;
    expect(fk.tableFrom).toBe('ren_people');
    expect(fk.tableTo).toBe('ren_orgs');
    expect(fk.columnsFrom).toEqual(['org_id']);
    expect(fk.columnsTo).toEqual(['id']);
    expect(JSON.stringify(patched)).not.toContain('ren_members"');
  });

  test('a foreign key from another table follows a renamed target column and table', () => {
    // members -> orgs.id ; rename orgs.id's table and the referenced column through a declared pair.
    const orgs1 = table('ren_orgs', { id: t.id(), slug: t.string(64) });
    const kids1 = table('ren_kids', {
      id: t.id(),
      orgId: t.fk(() => orgs1, { onDelete: 'cascade' }),
    });
    const orgs2 = table(
      'ren_groups',
      { id: t.id(), slug: t.string(64) },
      { renamedFrom: 'ren_orgs' }
    );
    const kids2 = table('ren_kids', {
      id: t.id(),
      orgId: t.fk(() => orgs2, { onDelete: 'cascade' }),
    });
    return snapshotOf(dialect, { orgs1, kids1 }).then(snap => {
      const patched = patchSnapshot(snap, pendingRenames(snap, [orgs2, kids2]));
      const fk = Object.values<Snapshot>(patched.tables[key(dialect, 'ren_kids')].foreignKeys)[0]!;
      expect(fk.tableTo).toBe('ren_groups');
      expect(fk.tableFrom).toBe('ren_kids');
    });
  });

  test('a column rename moves columnsTo of a foreign key in another table', () => {
    const base = table('ren_things', { id: t.id(), ref: t.string(20).unique() });
    const kid = table('ren_kids', {
      id: t.id(),
      thingId: t.fk(() => base, { onDelete: 'cascade' }),
    });
    return snapshotOf(dialect, { base, kid }).then(snap => {
      // Hand-built pending rename: the target column of the key is "id".
      const patched = patchSnapshot(snap, {
        tables: [],
        columns: [{ table: 'ren_things', from: 'id', to: 'uid' }],
      });
      const fk = Object.values<Snapshot>(patched.tables[key(dialect, 'ren_kids')].foreignKeys)[0]!;
      expect(fk.columnsTo).toEqual(['uid']);
      expect(Object.keys(patched.tables[key(dialect, 'ren_things')].columns)[0]).toBe('uid');
    });
  });
});
