// SQLite migrations: repair what drizzle-kit writes when it has to recreate a table.
//
// The generated schema states column limits as table-level CHECK constraints, and SQLite cannot
// add a table-level constraint with ALTER TABLE. So when a new version of a module adds a bounded
// column, drizzle-kit recreates the table and copies the rows with
//   INSERT INTO __new_t(<all new columns>) SELECT <all new columns> FROM t
// which names the new column in the old table, where it does not exist yet ("no such column").
// The rewrite below drops the columns the old table lacks from both lists, so they take their
// default or NULL, and keeps every CHECK constraint.
import { existsSync } from 'node:fs';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { requiredAdditionError } from './migrate-additions.js';

export interface SqliteRecreateContext {
  /** Columns of each table in the snapshot before this migration, by table name. */
  previous: Record<string, readonly string[]>;
  /** Column renames drizzle-kit recorded for this migration: table (new name) -> new -> old. */
  columnRenames?: Record<string, Record<string, string>>;
  /** Table renames drizzle-kit recorded for this migration: new name -> old name. */
  tableRenames?: Record<string, string>;
}

const BREAKPOINT = '--> statement-breakpoint';
const INSERT =
  /^(\s*INSERT\s+INTO\s+)([`"])__new_(.+?)\2\s*\(([^)]*)\)\s*SELECT\s+([\s\S]*?)\s+FROM\s+([`"])(.+?)\6(\s*;?\s*)$/i;
const IDENT = /^([`"])(.*)\1$/;

const unquote = (s: string): string => s.trim().replace(IDENT, '$2');

/** True when the CREATE TABLE text declares `column` NOT NULL with no DEFAULT. */
function requiredWithoutDefault(createSql: string, column: string): boolean {
  for (const raw of createSql.split('\n')) {
    const line = raw.trim();
    const m = /^([`"])(.+?)\1\s+(.*)$/.exec(line);
    if (!m || m[2] !== column) continue;
    return /\bNOT\s+NULL\b/i.test(m[3]!) && !/\bDEFAULT\b/i.test(m[3]!);
  }
  return false;
}

/**
 * Rewrites every table-recreate copy in one migration file so it only names columns the old table
 * has. A column that did not exist before is left out of the copy; it takes its default or NULL.
 * A new column that is NOT NULL without a default cannot be filled for existing rows, so that is
 * an error. A renamed column is selected under its old name. A table with no entry in
 * `previous` is new, and its statements are left alone.
 */
export function fixSqliteRecreates(sql: string, ctx: SqliteRecreateContext): string {
  const parts = sql.split(BREAKPOINT);
  const creates = new Map<string, string>();
  for (const part of parts) {
    const m = /CREATE\s+TABLE\s+([`"])__new_(.+?)\1/i.exec(part);
    if (m) creates.set(m[2]!, part);
  }
  const fixed = parts.map(part => {
    const m = INSERT.exec(part);
    if (!m) return part;
    const [, head, quote, table, targetList, sourceList, fromQuote, fromTable, tail] =
      m as unknown as string[];
    const oldTable = ctx.tableRenames?.[table!] ?? table!;
    const old = ctx.previous[oldTable] ?? ctx.previous[table!];
    if (!old) return part;
    const oldSet = new Set(old);
    const renames = ctx.columnRenames?.[table!] ?? {};
    const rawTargets = targetList!.split(',').map(s => s.trim());
    const sources = sourceList!.split(',').map(s => s.trim());
    if (rawTargets.length !== sources.length) return part;
    const keepTargets: string[] = [];
    const keepSources: string[] = [];
    for (let i = 0; i < rawTargets.length; i++) {
      const column = unquote(rawTargets[i]!);
      const source = unquote(sources[i]!);
      const from = renames[column];
      if (from !== undefined && oldSet.has(from)) {
        // Renamed: the data lives under the old name. Keep the quoting the file used.
        const q = IDENT.exec(sources[i]!)?.[1] ?? '';
        keepTargets.push(rawTargets[i]!);
        keepSources.push(`${q}${from}${q}`);
      } else if (oldSet.has(source)) {
        keepTargets.push(rawTargets[i]!);
        keepSources.push(sources[i]!);
      } else if (requiredWithoutDefault(creates.get(table!) ?? '', column)) {
        throw requiredAdditionError(table!, column);
      }
    }
    return `${head}${quote}__new_${table}${quote}(${keepTargets.join(', ')}) SELECT ${keepSources.join(', ')} FROM ${fromQuote}${fromTable}${fromQuote}${tail}`;
  });
  return fixed.join(BREAKPOINT);
}

interface Snapshot {
  tables?: Record<string, { columns?: Record<string, unknown> }>;
  _meta?: { tables?: Record<string, string>; columns?: Record<string, string> };
}

const stripQuotes = (s: string): string => s.replace(/^"|"$/g, '');

/** Builds the rewrite context from the snapshot before a migration and the one it produced. */
export function contextFromSnapshots(previous: Snapshot, next: Snapshot): SqliteRecreateContext {
  const before: Record<string, string[]> = {};
  for (const [name, t] of Object.entries(previous.tables ?? {})) {
    before[name] = Object.keys(t.columns ?? {});
  }
  const columnRenames: Record<string, Record<string, string>> = {};
  for (const [from, to] of Object.entries(next._meta?.columns ?? {})) {
    // Keys look like `"table"."column"`.
    const [fromTable, fromColumn] = from.split('"."').map(stripQuotes);
    const [toTable, toColumn] = to.split('"."').map(stripQuotes);
    if (!fromTable || !fromColumn || !toTable || !toColumn) continue;
    (columnRenames[toTable] ??= {})[toColumn] = fromColumn;
    if (fromTable !== toTable) (columnRenames[fromTable] ??= {})[toColumn] = fromColumn;
  }
  const tableRenames: Record<string, string> = {};
  for (const [from, to] of Object.entries(next._meta?.tables ?? {})) {
    tableRenames[stripQuotes(to)] = stripQuotes(from);
  }
  return { previous: before, columnRenames, tableRenames };
}

/**
 * Repairs a migration file drizzle-kit just wrote, using the snapshots beside it. A first
 * migration has nothing before it and is left alone. Returns true when the file changed.
 */
export async function repairSqliteMigration(dir: string, file: string): Promise<boolean> {
  const prefix = /^(\d+)_/.exec(file)?.[1];
  const meta = join(dir, 'meta');
  if (!prefix || !existsSync(meta)) return false;
  const snapshots = (await readdir(meta)).filter(f => /^\d+_snapshot\.json$/.test(f)).sort();
  const own = `${prefix}_snapshot.json`;
  const at = snapshots.indexOf(own);
  if (at <= 0) return false;
  const read = async (f: string): Promise<Snapshot> =>
    JSON.parse(await readFile(join(meta, f), 'utf8')) as Snapshot;
  const context = contextFromSnapshots(await read(snapshots[at - 1]!), await read(own));
  const path = join(dir, file);
  const text = await readFile(path, 'utf8');
  const fixed = fixSqliteRecreates(text, context);
  if (fixed === text) return false;
  await writeFile(path, fixed);
  return true;
}

/** Removes a migration drizzle-kit wrote (file, snapshot, journal entry) so a refusal leaves no trace. */
export async function discardMigration(
  dir: string,
  files: string[],
  journalBefore: string | undefined
): Promise<void> {
  for (const f of files) {
    await rm(join(dir, f), { force: true });
    const prefix = /^(\d+)_/.exec(f)?.[1];
    if (prefix) await rm(join(dir, 'meta', `${prefix}_snapshot.json`), { force: true });
  }
  if (journalBefore !== undefined)
    await writeFile(join(dir, 'meta', '_journal.json'), journalBefore);
}
