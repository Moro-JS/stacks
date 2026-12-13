// The rule for adding a column to a table that exists: it must be nullable or have a default.
//
// Without one, PostgreSQL rejects the ALTER once the table has rows, MySQL silently fills an
// implicit value, and the pods of the previous version, which still run during a rollout and know
// nothing of the new column, cannot insert rows. The rule is checked on the snapshots drizzle-kit
// writes (previous and new), so it is the same on every database.
import { InputError } from './errors.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Snapshot = Record<string, any>;

export interface RequiredAddition {
  table: string;
  column: string;
}

/** `"public"."t"."c"` or `"t"."c"` -> its quoted parts. */
const parts = (ref: string): string[] => ref.split('"."').map(p => p.replace(/^"|"$/g, ''));

/**
 * Columns the new snapshot adds to a table that already existed, that are NOT NULL and have no
 * default. A new table is exempt, and so is a renamed column or table (drizzle-kit records those
 * in `_meta`).
 */
export function findRequiredAdditions(previous: Snapshot, next: Snapshot): RequiredAddition[] {
  const oldTables = new Map<string, Snapshot>();
  for (const t of Object.values<Snapshot>(previous.tables ?? {})) oldTables.set(t.name, t);
  const tableFrom = new Map<string, string>();
  for (const [from, to] of Object.entries<string>(next._meta?.tables ?? {})) {
    tableFrom.set(parts(to).at(-1)!, parts(from).at(-1)!);
  }
  const renamedTo = new Set<string>();
  for (const to of Object.values<string>(next._meta?.columns ?? {})) {
    const [table, column] = parts(to).slice(-2);
    renamedTo.add(`${table}.${column}`);
  }
  const out: RequiredAddition[] = [];
  for (const t of Object.values<Snapshot>(next.tables ?? {})) {
    const before = oldTables.get(tableFrom.get(t.name) ?? t.name);
    if (!before) continue;
    for (const [name, column] of Object.entries<Snapshot>(t.columns ?? {})) {
      if (before.columns?.[name] || renamedTo.has(`${t.name}.${name}`)) continue;
      if (column.notNull === true && column.default === undefined) {
        out.push({ table: t.name, column: name });
      }
    }
  }
  return out;
}

export function requiredAdditionError(table: string, column: string): InputError {
  return new InputError(
    `Cannot add the NOT NULL column "${column}" to the existing table "${table}" without a default: the rows already in it, and the previous version's servers still running during a rollout, have no value for it.`,
    `Make "${column}" nullable or give it a default, then run migrate again.`
  );
}

/** Throws for the first column that breaks the rule. */
export function assertAdditionsAllowed(previous: Snapshot, next: Snapshot): void {
  const first = findRequiredAdditions(previous, next)[0];
  if (first) throw requiredAdditionError(first.table, first.column);
}
