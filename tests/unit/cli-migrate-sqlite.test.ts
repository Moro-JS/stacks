// The SQLite repair of drizzle-kit's table-recreate migrations (see src/cli/migrate-sqlite.ts).
import { describe, expect, test } from '@jest/globals';
import { InputError } from '../../src/cli/errors.js';
import { contextFromSnapshots, fixSqliteRecreates } from '../../src/cli/migrate-sqlite.js';

const recreate = (
  table: string,
  columns: { name: string; def: string }[],
  quote = '`',
  select = columns.map(c => c.name)
): string => {
  const q = (s: string): string => `${quote}${s}${quote}`;
  const names = columns.map(c => `"${c.name}"`).join(', ');
  return `PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE ${q(`__new_${table}`)} (
${columns.map(c => `\t${q(c.name)} ${c.def},`).join('\n')}
\tCONSTRAINT "${table}_id_len" CHECK(length("__new_${table}"."id") <= 36)
);
--> statement-breakpoint
INSERT INTO ${q(`__new_${table}`)}(${names}) SELECT ${select.map(s => `"${s}"`).join(', ')} FROM ${q(table)};--> statement-breakpoint
DROP TABLE ${q(table)};--> statement-breakpoint
ALTER TABLE ${q(`__new_${table}`)} RENAME TO ${q(table)};--> statement-breakpoint
PRAGMA foreign_keys=ON;`;
};

const ID = { name: 'id', def: 'text PRIMARY KEY NOT NULL' };
const BODY = { name: 'body', def: 'text NOT NULL' };
const TITLE = { name: 'title', def: 'text' };

describe('fixSqliteRecreates', () => {
  test('leaves a column the old table has, drops one it lacks', () => {
    const sql = recreate('notes', [ID, BODY, TITLE]);
    const out = fixSqliteRecreates(sql, { previous: { notes: ['id', 'body'] } });
    expect(out).toContain(
      'INSERT INTO `__new_notes`("id", "body") SELECT "id", "body" FROM `notes`;'
    );
    // Everything else, the CHECK constraints included, is untouched.
    expect(out).toContain('CHECK(length("__new_notes"."id") <= 36)');
    expect(out).toContain('`title` text,');
  });

  test('is a no-op when the old table has every column', () => {
    const sql = recreate('notes', [ID, BODY]);
    expect(fixSqliteRecreates(sql, { previous: { notes: ['id', 'body'] } })).toBe(sql);
  });

  test('handles several recreated tables in one file', () => {
    const sql = `${recreate('a', [ID, TITLE])}\n--> statement-breakpoint\n${recreate('b', [ID, BODY, { name: 'note', def: "text DEFAULT 'x' NOT NULL" }])}`;
    const out = fixSqliteRecreates(sql, { previous: { a: ['id'], b: ['id', 'body'] } });
    expect(out).toContain('INSERT INTO `__new_a`("id") SELECT "id" FROM `a`;');
    expect(out).toContain('INSERT INTO `__new_b`("id", "body") SELECT "id", "body" FROM `b`;');
  });

  test('leaves a table without a previous entry alone', () => {
    const sql = recreate('fresh', [ID, TITLE]);
    expect(fixSqliteRecreates(sql, { previous: { other: ['id'] } })).toBe(sql);
  });

  test('works with double-quoted table names', () => {
    const sql = recreate('notes', [ID, BODY, TITLE], '"');
    const out = fixSqliteRecreates(sql, { previous: { notes: ['id', 'body'] } });
    expect(out).toContain(
      'INSERT INTO "__new_notes"("id", "body") SELECT "id", "body" FROM "notes";'
    );
  });

  test('selects a renamed column under its old name', () => {
    // drizzle-kit selects the new name; the old table still has the old one.
    const sql = recreate('notes', [ID, { name: 'text', def: 'text NOT NULL' }, TITLE]);
    const out = fixSqliteRecreates(sql, {
      previous: { notes: ['id', 'body'] },
      columnRenames: { notes: { text: 'body' } },
    });
    expect(out).toContain(
      'INSERT INTO `__new_notes`("id", "text") SELECT "id", "body" FROM `notes`;'
    );
  });

  test('a NOT NULL column with a default is dropped from the copy and takes the default', () => {
    const sql = recreate('notes', [ID, { name: 'n', def: 'integer DEFAULT 0 NOT NULL' }]);
    const out = fixSqliteRecreates(sql, { previous: { notes: ['id'] } });
    expect(out).toContain('("id") SELECT "id" FROM');
  });

  test('refuses a new NOT NULL column without a default, naming table and column', () => {
    const sql = recreate('notes', [ID, { name: 'owner', def: 'text NOT NULL' }]);
    let error: unknown;
    try {
      fixSqliteRecreates(sql, { previous: { notes: ['id'] } });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(InputError);
    expect((error as InputError).message).toContain('"owner"');
    expect((error as InputError).message).toContain('"notes"');
  });
});

describe('contextFromSnapshots', () => {
  test('reads columns, column renames and table renames', () => {
    const ctx = contextFromSnapshots(
      { tables: { notes: { columns: { id: {}, body: {} } } } },
      {
        tables: {},
        _meta: {
          tables: { '"old_t"': '"new_t"' },
          columns: { '"notes"."body"': '"notes"."text"' },
        },
      }
    );
    expect(ctx.previous).toEqual({ notes: ['id', 'body'] });
    expect(ctx.columnRenames).toEqual({ notes: { text: 'body' } });
    expect(ctx.tableRenames).toEqual({ new_t: 'old_t' });
  });
});
