// The rule that a column added to an existing table is nullable or has a default, judged on
// snapshots drizzle-kit really writes for each dialect.
import { beforeAll, describe, expect, test } from '@jest/globals';
import { InputError } from '../../src/cli/errors.js';
import { assertAdditionsAllowed, findRequiredAdditions } from '../../src/cli/migrate-additions.js';
import { patchSnapshot, pendingRenames } from '../../src/cli/migrate-renames.js';
import { table, t } from '../../src/kit/index.js';
import {
  DIALECTS,
  snapshotOf,
  versionOne,
  versionTwo,
  type Dialect,
  type Snapshot,
} from './helpers/drizzle-snapshots.js';

const base: Record<string, Snapshot> = {};
const variants: Record<string, Record<string, Snapshot>> = {};

const notes = (extra: Record<string, ReturnType<typeof t.string>>) =>
  table('ren_notes', { id: t.id(), body: t.string(100), ...extra });

const VARIANTS = {
  nullable: () => notes({ title: t.string(50).nullable() }),
  withDefault: () => notes({ title: t.string(50).default('x') }),
  required: () => notes({ title: t.string(50) }),
};

beforeAll(async () => {
  for (const d of DIALECTS) {
    base[d] = await snapshotOf(d, { notes: notes({}) });
    variants[d] = {};
    for (const [name, make] of Object.entries(VARIANTS)) {
      variants[d]![name] = await snapshotOf(d, { notes: make() });
    }
    variants[d]!.newTable = await snapshotOf(d, {
      notes: notes({}),
      extra: table('ren_extra', { id: t.id(), label: t.string(20) }),
    });
  }
}, 180_000);

describe.each(DIALECTS)('added columns (%s)', (dialect: Dialect) => {
  test('a nullable column is allowed', () => {
    expect(findRequiredAdditions(base[dialect]!, variants[dialect]!.nullable!)).toEqual([]);
  });

  test('a column with a default is allowed', () => {
    expect(findRequiredAdditions(base[dialect]!, variants[dialect]!.withDefault!)).toEqual([]);
  });

  test('a NOT NULL column without a default is refused, naming table and column', () => {
    expect(findRequiredAdditions(base[dialect]!, variants[dialect]!.required!)).toEqual([
      { table: 'ren_notes', column: 'title' },
    ]);
    let error: unknown;
    try {
      assertAdditionsAllowed(base[dialect]!, variants[dialect]!.required!);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(InputError);
    expect((error as InputError).message).toContain('"title"');
    expect((error as InputError).message).toContain('"ren_notes"');
  });

  test('a brand-new table is exempt', () => {
    expect(findRequiredAdditions(base[dialect]!, variants[dialect]!.newTable!)).toEqual([]);
  });

  test('a renamed column or table is not an addition', async () => {
    const one = await snapshotOf(dialect, versionOne());
    const patched = patchSnapshot(one, pendingRenames(one, Object.values(versionTwo())));
    // The real flow: the patched snapshot is the base the schema change is judged against.
    expect(findRequiredAdditions(patched, await snapshotOf(dialect, versionTwo()))).toEqual([]);
    // The snapshot of the renamed schema, as drizzle-kit writes it after an interactive answer,
    // records the rename in _meta; without the patch the new names would look added.
    const asked = JSON.parse(JSON.stringify(await snapshotOf(dialect, versionTwo())));
    expect(findRequiredAdditions(one, asked).length).toBeGreaterThan(0);
    asked._meta = {
      ...asked._meta,
      tables: { '"ren_members"': '"ren_people"' },
      columns: { '"ren_orgs"."slug"': '"ren_orgs"."code"' },
    };
    expect(findRequiredAdditions(one, asked)).toEqual([]);
  });
});
