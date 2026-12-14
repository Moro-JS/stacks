import type { CacheCapability } from '@morojs/stacks/kit';
import { encodeValue, wholeSeconds } from './json-value.js';

const WHO = 'cache-redis';

/** The part of a node-redis client this provider uses. */
export interface RedisClient {
  connect(): Promise<unknown>;
  get(key: string): Promise<string | null>;
  set(
    key: string,
    value: string,
    options?: { expiration: { type: 'EX'; value: number } }
  ): Promise<unknown>;
  del(key: string): Promise<unknown>;
  /** Runs a Lua script; needed by `increment` only. */
  eval?(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
  quit(): Promise<unknown>;
  /** Closes the socket without waiting; used when connecting failed. */
  destroy?(): void;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'ready', listener: () => void): unknown;
}

export type RedisClientFactory = (url: string) => RedisClient | Promise<RedisClient>;

/** What the production factory needs from the `redis` package. */
export interface RedisModule {
  createClient(options: {
    url: string;
    socket: {
      connectTimeout: number;
      reconnectStrategy: (retries: number, cause: Error) => number | Error;
    };
  }): RedisClient;
}

/**
 * Builds the factory production uses. `load` is how the `redis` package is found: by default a
 * dynamic import, so a project on another cache provider never needs it installed.
 */
export function createRedisClientFactory(
  load: () => Promise<RedisModule> = async () => {
    const name = 'redis';
    try {
      return (await import(/* @vite-ignore */ name)) as RedisModule;
    } catch {
      throw new Error(`${WHO}: the "redis" package is not installed`);
    }
  }
): RedisClientFactory {
  return async url => {
    const mod = await load();
    let ready = false;
    const client = mod.createClient({
      url,
      socket: {
        connectTimeout: 5000,
        // Before the first connection a failure must reach `connect()` so boot fails instead of
        // retrying forever; afterwards the client keeps trying with a capped backoff.
        reconnectStrategy: (retries, cause) =>
          ready ? Math.min(100 * 2 ** Math.min(retries, 6), 5000) : cause,
      },
    });
    client.on('ready', () => {
      ready = true;
    });
    return client;
  };
}

/**
 * One script, so the existence check, the add and the expiry cannot be split by another client:
 * the expiry is set only when this call created the key.
 */
export const INCREMENT_SCRIPT = `local created = redis.call('EXISTS', KEYS[1]) == 0
local value = redis.call('INCRBY', KEYS[1], ARGV[1])
if created and ARGV[2] ~= '' then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
return value`;

export interface RedisCacheOptions {
  client: RedisClient;
  /** Default `cache:`. */
  prefix?: string;
}

export function createRedisCache(options: RedisCacheOptions): CacheCapability {
  const { client } = options;
  const prefix = options.prefix ?? 'cache:';
  return {
    async get<T = unknown>(key: string): Promise<T | null> {
      const raw = await client.get(prefix + key);
      if (raw === null) return null;
      try {
        return JSON.parse(raw) as T | null;
      } catch {
        // Not something this provider wrote; treat it as a miss rather than failing the caller.
        return null;
      }
    },

    async set(key, value, ttlSeconds) {
      const encoded = encodeValue(value);
      const seconds = ttlSeconds === undefined ? undefined : wholeSeconds(ttlSeconds);
      await client.set(
        prefix + key,
        encoded,
        seconds === undefined ? undefined : { expiration: { type: 'EX', value: seconds } }
      );
    },

    async delete(key) {
      await client.del(prefix + key);
    },

    async increment(key, options) {
      const by = options?.by ?? 1;
      if (!Number.isSafeInteger(by)) {
        throw new RangeError(`${WHO}: increment "by" must be a safe integer`);
      }
      const seconds =
        options?.ttlSeconds === undefined ? '' : String(wholeSeconds(options.ttlSeconds));
      if (!client.eval) throw new Error(`${WHO}: the Redis client cannot run scripts (no eval)`);
      try {
        const value = await client.eval(INCREMENT_SCRIPT, {
          keys: [prefix + key],
          arguments: [String(by), seconds],
        });
        return Number(value);
      } catch (error) {
        if (error instanceof Error && /not an integer or out of range/.test(error.message)) {
          throw new TypeError(`${WHO}: cannot increment "${key}": the value is not an integer`);
        }
        throw error;
      }
    },
  };
}

/** Removes the password so a connection error can be logged. */
export function redactUrl(text: string, url: string): string {
  let out = text.split(url).join('redis://***');
  try {
    const password = decodeURIComponent(new URL(url).password);
    if (password) out = out.split(password).join('***');
  } catch {
    // Not a URL; nothing more to strip.
  }
  return out;
}
