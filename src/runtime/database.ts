// Database composition — idempotent setup/registration of a DB adapter.
//
// Solves the "two stacks both want a DB" composition problem (e.g. `auth` +
// `saas`): the first stack to register a database wins, later stacks reuse it.
import { createDatabaseAdapter } from '@morojs/moro';
import type { Moro } from '@morojs/moro';
import type { StackLogger } from '../contract/types.js';

export type DatabaseKind =
  | 'postgres'
  | 'postgresql'
  | 'mysql'
  | 'sqlite'
  | 'mongodb'
  | 'redis'
  | 'drizzle';

export interface DatabaseSetup {
  /** Which adapter to create. */
  type: DatabaseKind;
  /** Connection options for the adapter (host/port/user/database, or sqlite `filename`). */
  connection?: Record<string, unknown>;
  /** For `type: 'drizzle'`: a pre-built Drizzle db instance + optional schema. */
  drizzle?: { database: unknown; schema?: unknown; logger?: boolean };
  /** Reuse an already-registered `database` if present (composition). Default true. */
  reuseExisting?: boolean;
}

function normalizeType(type: DatabaseKind): string {
  return type === 'postgres' ? 'postgresql' : type;
}

/**
 * Ensure a database adapter is connected and registered in the DI container under
 * `database` (accessible in handlers as `req.database`). Idempotent: if a database
 * is already registered it is reused unless `reuseExisting: false`. Registers an
 * `onClose` hook to disconnect on shutdown.
 *
 * @returns the registered adapter.
 */
export async function ensureDatabase(
  app: Moro,
  setup: DatabaseSetup,
  logger?: StackLogger
): Promise<unknown> {
  const container = app.getContainer();

  if (setup.reuseExisting !== false && container.has('database')) {
    logger?.debug('Reusing the already-registered database connection');
    return container.resolve('database');
  }

  let adapter: any;
  if (setup.type === 'drizzle') {
    if (!setup.drizzle?.database) {
      throw new Error("database type 'drizzle' requires a `drizzle.database` instance");
    }
    adapter = createDatabaseAdapter('drizzle', setup.drizzle);
  } else {
    adapter = createDatabaseAdapter(normalizeType(setup.type), setup.connection ?? {});
  }

  // Connect first, then register, then ensure clean shutdown.
  await adapter.connect();
  app.database(adapter);
  app.onClose(async () => {
    try {
      await adapter.disconnect?.();
    } catch {
      // best-effort close
    }
  });

  logger?.info(`Database connected and registered (${setup.type})`);
  return adapter;
}
