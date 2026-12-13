import type { ModuleTables } from '../../kit/tables/index.js';

export type Dialect = 'postgres' | 'mysql' | 'sqlite';

export type { ModuleTables };

export interface DbPackageInput {
  dialect: Dialect;
  modules: ModuleTables[];
  /** Migrations folder for drizzle-kit, relative to the package directory. */
  migrationsDir?: string;
}
