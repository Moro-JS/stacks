// Declared renames. A table or column definition can say what it used to be called
// (`renamedFrom`), so `migrate` can write the rename itself instead of letting drizzle-kit ask
// "created or renamed?" at a terminal, where a wrong answer drops the column and its data.
//
// The rename goes into its own migration (drizzle-kit's `generate --custom`, which writes an empty
// SQL file, a journal entry and a copy of the previous snapshot). The statements are written into
// the file and the new snapshot is patched to the new names, so the normal generate that follows
// sees nothing to ask about.
import { snake } from '../codegen/drizzle/names.js';
import type { TableDef } from '../kit/tables/index.js';

export type SnapshotDialect = 'postgresql' | 'mysql' | 'sqlite';

export interface PendingRenames {
  /** Table renames, `from` and `to` being database names. */
  tables: { from: string; to: string }[];
  /** Column renames; `table` is the name the table has AFTER the table renames. */
  columns: { table: string; from: string; to: string }[];
}

/* eslint-disable @typescript-eslint/no-explicit-any */
type Snapshot = Record<string, any>;

/** The snapshot's table whose database name is `name`, with the key it is stored under. */
function findTable(snapshot: Snapshot, name: string): { key: string; table: Snapshot } | undefined {
  for (const [key, table] of Object.entries<Snapshot>(snapshot.tables ?? {})) {
    if (table.name === name) return { key, table };
  }
  return undefined;
}

/**
 * The declared renames that still apply: the snapshot has the old name and lacks the new one.
 * A declaration stays in a definition for good; once the snapshot has the new name it does nothing.
 */
export function pendingRenames(snapshot: Snapshot, defs: readonly TableDef[]): PendingRenames {
  const out: PendingRenames = { tables: [], columns: [] };
  for (const def of defs) {
    let lookup = def.name;
    if (
      def.renamedFrom !== undefined &&
      findTable(snapshot, def.renamedFrom) &&
      !findTable(snapshot, def.name)
    ) {
      out.tables.push({ from: def.renamedFrom, to: def.name });
      lookup = def.renamedFrom;
    }
    const existing = findTable(snapshot, lookup)?.table;
    if (!existing) continue;
    for (const [key, column] of Object.entries(def.columns)) {
      if (column.renamedFrom === undefined) continue;
      const from = snake(column.renamedFrom);
      const to = snake(key);
      if (existing.columns?.[from] && !existing.columns?.[to]) {
        out.columns.push({ table: def.name, from, to });
      }
    }
  }
  return out;
}

export const hasRenames = (r: PendingRenames): boolean =>
  r.tables.length > 0 || r.columns.length > 0;

/** The statements of the rename migration: tables first, so column renames use the new names. */
export function renameStatements(dialect: SnapshotDialect, renames: PendingRenames): string[] {
  const q = (name: string): string => (dialect === 'postgresql' ? `"${name}"` : `\`${name}\``);
  return [
    ...renames.tables.map(r => `ALTER TABLE ${q(r.from)} RENAME TO ${q(r.to)};`),
    ...renames.columns.map(
      r => `ALTER TABLE ${q(r.table)} RENAME COLUMN ${q(r.from)} TO ${q(r.to)};`
    ),
  ];
}

/** Same object with one key renamed in place (order kept). */
function renameKey<T>(obj: Record<string, T>, from: string, to: string): Record<string, T> {
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k === from ? to : k, v]));
}

function mapColumns(list: unknown, rename: (c: string) => string): unknown {
  if (!Array.isArray(list)) return list;
  return list.map(c => {
    if (typeof c === 'string') return rename(c);
    // PostgreSQL indexes list `{ expression, isExpression, ... }`.
    if (
      c &&
      typeof c === 'object' &&
      c.isExpression === false &&
      typeof c.expression === 'string'
    ) {
      return { ...c, expression: rename(c.expression) };
    }
    return c;
  });
}

/**
 * Returns the snapshot with the renames applied: the table key and name, the column key and name,
 * and every reference to them in indexes, unique constraints, composite keys and foreign keys of
 * any table. Foreign key, unique, index and check NAMES and check expressions stay as they are; the generate that
 * follows sees they differ from the schema and replaces them.
 */
export function patchSnapshot(snapshot: Snapshot, renames: PendingRenames): Snapshot {
  const next: Snapshot = JSON.parse(JSON.stringify(snapshot));
  for (const { from, to } of renames.tables) {
    const found = findTable(next, from);
    if (!found) continue;
    // PostgreSQL stores the table as "<schema>.<name>".
    const newKey = found.key.endsWith(from)
      ? `${found.key.slice(0, found.key.length - from.length)}${to}`
      : to;
    found.table.name = to;
    // MySQL names a primary key "<table>_<column>"; it is only a label there (the key is
    // always PRIMARY), and a changed label would make drizzle-kit drop and re-add the key.
    found.table.compositePrimaryKeys = Object.fromEntries(
      Object.entries<Snapshot>(found.table.compositePrimaryKeys ?? {}).map(([name, pk]) => {
        const renamed = name.startsWith(`${from}_`) ? `${to}_${name.slice(from.length + 1)}` : name;
        return [renamed, { ...pk, name: pk.name === name ? renamed : pk.name }];
      })
    );
    next.tables = renameKey(next.tables, found.key, newKey);
    for (const table of Object.values<Snapshot>(next.tables)) {
      for (const fk of Object.values<Snapshot>(table.foreignKeys ?? {})) {
        if (fk.tableFrom === from) fk.tableFrom = to;
        if (fk.tableTo === from) fk.tableTo = to;
      }
    }
  }
  for (const { table: tableName, from, to } of renames.columns) {
    const found = findTable(next, tableName);
    if (!found) continue;
    const rename = (c: string): string => (c === from ? to : c);
    const table = found.table;
    if (table.columns?.[from]) {
      table.columns = renameKey(table.columns, from, to);
      table.columns[to].name = to;
    }
    for (const index of Object.values<Snapshot>(table.indexes ?? {})) {
      index.columns = mapColumns(index.columns, rename);
    }
    for (const group of ['uniqueConstraints', 'compositePrimaryKeys']) {
      for (const c of Object.values<Snapshot>(table[group] ?? {})) {
        c.columns = mapColumns(c.columns, rename);
      }
    }
    for (const other of Object.values<Snapshot>(next.tables)) {
      for (const fk of Object.values<Snapshot>(other.foreignKeys ?? {})) {
        if (fk.tableFrom === tableName) fk.columnsFrom = mapColumns(fk.columnsFrom, rename);
        if (fk.tableTo === tableName) fk.columnsTo = mapColumns(fk.columnsTo, rename);
      }
    }
  }
  return next;
}
