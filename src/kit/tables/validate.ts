import type { ColumnDef, ModuleTables, TableDef } from './types.js';

const MAX_INDEXED_LENGTH = 255;
const MAX_IDENTIFIER = 63;
const UNINDEXABLE = new Set(['text', 'json']);
const NO_DEFAULT = new Set([
  'id',
  'ref',
  'fk',
  'text',
  'json',
  'timestamp',
  'createdAt',
  'updatedAt',
]);

/** Throws on the first rule a definition breaks; messages name module, table and column. */
export function validateModuleTables(modules: readonly ModuleTables[]): void {
  const seen = new Map<string, string>();
  const names = new Set(modules.flatMap(m => Object.values(m.tables).map(d => d.name)));
  for (const mod of modules) {
    const entries = Object.entries(mod.tables);
    for (const [exportName, def] of entries) {
      const where = `module "${mod.module}", table "${def.name}"`;
      const fail = (msg: string, column?: string): never => {
        throw new Error(`${where}${column ? `, column "${column}"` : ''}: ${msg}`);
      };

      const prefix = `${mod.module.replace(/-/g, '_')}_`;
      if (!def.name.startsWith(prefix) || !/^[a-z][a-z0-9]*(_[a-z0-9]+)*$/.test(def.name)) {
        fail(`table name must be "${prefix}<snake_case>" (export "${exportName}").`);
      }
      if (def.name.length <= prefix.length) fail(`table name has nothing after "${prefix}".`);
      if (def.name.length > MAX_IDENTIFIER) fail(`table name is longer than ${MAX_IDENTIFIER}.`);
      const prior = seen.get(def.name);
      if (prior) fail(`database name is already used by ${prior}.`);
      seen.set(def.name, `module "${mod.module}" export "${exportName}"`);

      if (def.renamedFrom !== undefined) {
        if (names.has(def.renamedFrom)) {
          fail(`renamedFrom "${def.renamedFrom}" is still the name of another table.`);
        }
        if (!def.renamedFrom.startsWith(prefix) || def.renamedFrom.length <= prefix.length) {
          fail(`renamedFrom "${def.renamedFrom}" must start with "${prefix}".`);
        }
        if (def.renamedFrom.length > MAX_IDENTIFIER)
          fail(`renamedFrom is longer than ${MAX_IDENTIFIER}.`);
      }

      validateTable(mod, def, fail);
    }
  }
}

function validateTable(
  mod: ModuleTables,
  def: TableDef,
  fail: (msg: string, column?: string) => never
): void {
  const columns = Object.entries(def.columns);
  const ids = columns.filter(([, c]) => c.kind === 'id');
  if (ids.length === 0) fail('no t.id() column.');
  if (ids.length > 1) fail(`more than one t.id() column (${ids.map(([k]) => k).join(', ')}).`);
  if (ids[0][0] !== 'id') fail('the t.id() column must be named "id".', ids[0][0]);

  const indexed = new Set<string>();
  def.indexes.forEach(list => list.forEach(c => indexed.add(c)));
  def.uniques.forEach(list => list.forEach(c => indexed.add(c)));

  for (const [key, c] of columns) {
    if (!/^[a-z][A-Za-z0-9]*$/.test(key)) fail('column key must be camelCase.', key);
    const isIndexed = c.unique || indexed.has(key);

    if (c.kind === 'string' || c.kind === 'token') {
      if (!Number.isInteger(c.length) || (c.length as number) < 1) {
        fail(`t.${c.kind} needs a positive integer length.`, key);
      }
      if (isIndexed && (c.length as number) > MAX_INDEXED_LENGTH) {
        fail(`a unique or indexed column cannot be longer than ${MAX_INDEXED_LENGTH}.`, key);
      }
    }
    if (UNINDEXABLE.has(c.kind)) {
      if (isIndexed) fail(`t.${c.kind}() cannot be unique or indexed.`, key);
    }
    if (c.default !== undefined) validateDefault(c, key, fail);

    if (c.kind === 'enum') {
      if (!c.values || c.values.length === 0) fail('t.enum needs at least one value.', key);
      else if (new Set(c.values).size !== c.values.length)
        fail('t.enum has duplicate values.', key);
    }
    if (c.kind === 'fk') {
      const target = c.target?.();
      if (!target) fail('t.fk needs a target table.', key);
      else if (!Object.values(mod.tables).includes(target)) {
        fail(
          `t.fk points at "${target.name}", which is not a table of this module; use t.ref().`,
          key
        );
      }
      if (c.onDelete === 'set null' && !c.nullable) {
        fail('onDelete "set null" needs .nullable().', key);
      }
      if (!['cascade', 'restrict', 'set null'].includes(c.onDelete as string)) {
        fail('t.fk onDelete must be "cascade", "restrict" or "set null".', key);
      }
    }
  }

  for (const list of [...def.uniques, ...def.indexes]) {
    for (const key of list) {
      const c = def.columns[key];
      if (!c) fail('unique/index refers to an unknown column.', key);
      else if (UNINDEXABLE.has(c.kind)) fail(`t.${c.kind}() cannot be unique or indexed.`, key);
    }
  }
}

function validateDefault(
  c: ColumnDef,
  key: string,
  fail: (msg: string, column?: string) => never
): void {
  if (NO_DEFAULT.has(c.kind)) fail(`t.${c.kind}() cannot have a default.`, key);
  const v = c.default;
  const ok =
    ((c.kind === 'string' || c.kind === 'token' || c.kind === 'enum') && typeof v === 'string') ||
    ((c.kind === 'int' || c.kind === 'bigint') && typeof v === 'number' && Number.isFinite(v)) ||
    (c.kind === 'bool' && typeof v === 'boolean');
  if (!ok) fail(`default ${JSON.stringify(v)} does not match t.${c.kind}.`, key);
  if (c.kind === 'enum' && !c.values?.includes(v as string)) {
    fail(`default ${JSON.stringify(v)} is not one of the enum values.`, key);
  }
  if ((c.kind === 'string' || c.kind === 'token') && (v as string).length > (c.length ?? 0)) {
    fail(`default is longer than the column length ${c.length}.`, key);
  }
}
