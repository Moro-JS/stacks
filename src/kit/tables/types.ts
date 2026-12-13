export type ColumnKind =
  | 'id'
  | 'ref'
  | 'fk'
  | 'token'
  | 'string'
  | 'text'
  | 'int'
  | 'bigint'
  | 'bool'
  | 'timestamp'
  | 'createdAt'
  | 'updatedAt'
  | 'json'
  | 'enum';

export type OnDelete = 'cascade' | 'restrict' | 'set null';

export type DefaultValue = string | number | boolean;

/** Plain-data description of one column. */
export interface ColumnDef {
  kind: ColumnKind;
  nullable: boolean;
  unique: boolean;
  /** Required for `string` and `token`. */
  length?: number;
  /** Allowed values for `enum`. */
  values?: readonly string[];
  default?: DefaultValue;
  /** `fk` only: thunk so tables can reference each other regardless of declaration order. */
  target?: () => TableDef;
  onDelete?: OnDelete;
  /** Key this column had in an earlier version of the table; `migrate` renames instead of dropping. */
  renamedFrom?: string;
}

export interface TableOptions<K extends string = string> {
  uniques?: readonly (readonly K[])[];
  indexes?: readonly (readonly K[])[];
  /** Adds an indexed `orgId: t.ref()` column. */
  tenantScoped?: boolean;
  /** Database name this table had in an earlier version; `migrate` renames instead of dropping. */
  renamedFrom?: string;
}

/** Plain-data description of one table. */
export interface TableDef<C extends Record<string, ColumnDef> = Record<string, ColumnDef>> {
  /** Brand checked by `isTableDef`; a string so it survives duplicate copies of the kit. */
  readonly $kind: 'stacks.table';
  readonly name: string;
  readonly columns: C;
  readonly uniques: readonly (readonly string[])[];
  readonly indexes: readonly (readonly string[])[];
  readonly tenantScoped: boolean;
  readonly renamedFrom?: string;
}

export interface ModuleTables {
  module: string;
  /** export name -> definition */
  tables: Record<string, TableDef>;
}
