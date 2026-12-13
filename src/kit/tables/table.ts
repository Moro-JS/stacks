import { ColumnBuilder, t } from './columns.js';
import type { ColumnDef, TableDef, TableOptions } from './types.js';

const BRAND = 'stacks.table';

export function isTableDef(value: unknown): value is TableDef {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { $kind?: unknown }).$kind === BRAND &&
    typeof (value as { name?: unknown }).name === 'string'
  );
}

type ColumnsInput = Record<string, ColumnBuilder<any>>;

/**
 * Declares a table. Module-aware rules (naming, cross-module foreign keys, ...) are checked
 * by `validateModuleTables`, because only the generator knows which module the table is in.
 */
export function table<C extends ColumnsInput>(
  name: string,
  columns: C,
  options: TableOptions<(keyof C & string) | 'orgId'> = {}
): TableDef<{ [K in keyof C]: ColumnDef }> {
  const defs: Record<string, ColumnDef> = {};
  for (const [key, builder] of Object.entries(columns)) {
    if (!(builder instanceof ColumnBuilder)) {
      throw new Error(`Table "${name}": column "${key}" is not a t.* builder.`);
    }
    defs[key] = { ...builder.def };
  }

  const indexes = (options.indexes ?? []).map(cols => [...cols]);
  if (options.tenantScoped) {
    if ('orgId' in defs) {
      throw new Error(`Table "${name}": tenantScoped adds "orgId" but the table already has it.`);
    }
    defs.orgId = { ...t.ref().def };
    indexes.push(['orgId']);
  }

  const keyPattern = /^[a-z][A-Za-z0-9]*$/;
  const renamedKeys = new Set<string>();
  for (const [key, def] of Object.entries(defs)) {
    const old = def.renamedFrom;
    if (old === undefined) continue;
    const at = `Table "${name}": column "${key}" renamedFrom("${old}")`;
    if (!keyPattern.test(old)) throw new Error(`${at} must name a camelCase column key.`);
    if (old === key) throw new Error(`${at} renames the column to itself.`);
    if (old in defs) {
      throw new Error(
        `${at}: "${old}" is still a column of this table, so it cannot also be the old name. Remove one of them (a chain of renames needs one version per step).`
      );
    }
    if (renamedKeys.has(old)) {
      throw new Error(`${at}: another column is already renamed from "${old}".`);
    }
    renamedKeys.add(old);
  }
  if (options.renamedFrom !== undefined) {
    const old = options.renamedFrom;
    if (typeof old !== 'string' || !/^[a-z][a-z0-9]*(_[a-z0-9]+)*$/.test(old)) {
      throw new Error(`Table "${name}": renamedFrom must be a snake_case table name.`);
    }
    if (old === name) throw new Error(`Table "${name}": renamedFrom names the table itself.`);
  }

  const uniques = (options.uniques ?? []).map(cols => [...cols]);
  for (const [label, lists] of [
    ['uniques', uniques],
    ['indexes', indexes],
  ] as const) {
    for (const cols of lists) {
      if (cols.length === 0) throw new Error(`Table "${name}": an empty ${label} list.`);
      for (const c of cols) {
        if (!(c in defs)) {
          throw new Error(`Table "${name}": ${label} refers to unknown column "${c}".`);
        }
      }
    }
  }

  return Object.freeze({
    $kind: BRAND,
    name,
    columns: defs,
    uniques,
    indexes,
    tenantScoped: options.tenantScoped === true,
    ...(options.renamedFrom !== undefined ? { renamedFrom: options.renamedFrom } : {}),
  }) as TableDef<{ [K in keyof C]: ColumnDef }>;
}
