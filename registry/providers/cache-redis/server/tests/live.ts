// Access to a real `redis` package and server for the live tests. The package is not a
// dependency of this repository: point REDIS_PACKAGE_DIR at a folder whose node_modules has it.
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { RedisModule } from '../redis-cache.js';

export const packageDir = process.env.REDIS_PACKAGE_DIR;
export const liveUrl = process.env.REDIS_TEST_URL ?? 'redis://127.0.0.1:56379';
export const live = Boolean(packageDir);

if (!live) {
  console.warn(
    'cache-redis: live Redis tests skipped. Set REDIS_PACKAGE_DIR to a folder with `redis` installed ' +
      '(and optionally REDIS_TEST_URL, default redis://127.0.0.1:56379) to run them.'
  );
}

export async function loadRedis(): Promise<RedisModule> {
  const require = createRequire(join(packageDir!, 'noop.js'));
  const mod = await import(pathToFileURL(require.resolve('redis')).href);
  return { createClient: mod.createClient ?? mod.default.createClient };
}

/** A key prefix no other run shares. */
export const uniquePrefix = (label: string) => `test:${label}:${process.pid}:${Date.now()}:`;
