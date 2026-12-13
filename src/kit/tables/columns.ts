import type { ColumnDef, DefaultValue, OnDelete, TableDef } from './types.js';

/**
 * Immutable builder around a ColumnDef. `T` is the TypeScript type of the column's value;
 * it exists for inference only.
 */
export class ColumnBuilder<T = unknown> {
  /** Phantom; never set at runtime. */
  declare readonly $type: T;

  constructor(readonly def: Readonly<ColumnDef>) {}

  nullable(): ColumnBuilder<T | null> {
    return new ColumnBuilder({ ...this.def, nullable: true });
  }

  unique(): ColumnBuilder<T> {
    return new ColumnBuilder({ ...this.def, unique: true });
  }

  /**
   * This column used to be called `oldKey` (the key as it was written in the definition).
   * `migrate` renames the database column, keeping its data, instead of dropping and adding.
   * The declaration can stay in the definition for good.
   */
  renamedFrom(oldKey: string): ColumnBuilder<T> {
    return new ColumnBuilder({ ...this.def, renamedFrom: oldKey });
  }

  default(value: T extends string | number | boolean ? T : never): ColumnBuilder<T> {
    return new ColumnBuilder({ ...this.def, default: value as DefaultValue });
  }
}

function col<T>(kind: ColumnDef['kind'], extra: Partial<ColumnDef> = {}): ColumnBuilder<T> {
  return new ColumnBuilder<T>({ kind, nullable: false, unique: false, ...extra });
}

export const t = {
  id: () => col<string>('id'),
  ref: () => col<string>('ref'),
  fk: (target: () => TableDef, opts: { onDelete: OnDelete }) =>
    col<string>('fk', { target, onDelete: opts.onDelete }),
  token: (length: number) => col<string>('token', { length }),
  string: (length: number) => col<string>('string', { length }),
  text: () => col<string>('text'),
  int: () => col<number>('int'),
  bigint: () => col<number>('bigint'),
  bool: () => col<boolean>('bool'),
  timestamp: () => col<Date>('timestamp'),
  createdAt: () => col<Date>('createdAt'),
  updatedAt: () => col<Date>('updatedAt'),
  json: () => col<unknown>('json'),
  enum: <const V extends readonly string[]>(values: V) =>
    col<V[number]>('enum', { values: [...values] }),
};
