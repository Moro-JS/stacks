import type { CacheCapability } from '@morojs/stacks/kit';
import { encodeValue, wholeSeconds } from './json-value.js';

interface Entry {
  /** JSON text: parsing it on read gives every caller its own copy. */
  value: string;
  /** Epoch ms, or null for no expiry. */
  expiresAt: number | null;
}

export interface MemoryCacheOptions {
  /** Default 10000. */
  maxEntries?: number;
  /** How often expired entries are swept out; default 60 seconds. 0 disables the timer. */
  sweepIntervalMs?: number;
  /** Clock, for tests. */
  now?: () => number;
}

export interface MemoryCache {
  cache: CacheCapability;
  /** Removes every expired entry now; returns how many. */
  sweep(): number;
  size(): number;
  /** Stops the sweep timer and drops everything. */
  stop(): void;
}

export function createMemoryCache(options: MemoryCacheOptions = {}): MemoryCache {
  const maxEntries = options.maxEntries ?? 10_000;
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new RangeError('cache-memory: maxEntries must be a positive integer');
  }
  const now = options.now ?? Date.now;
  // A Map iterates in insertion order. Re-inserting on every hit keeps the least recently used
  // key first, so eviction is just "delete the first key".
  const entries = new Map<string, Entry>();

  const expired = (entry: Entry): boolean => entry.expiresAt !== null && entry.expiresAt <= now();

  function sweep(): number {
    let removed = 0;
    for (const [key, entry] of entries) {
      if (expired(entry)) {
        entries.delete(key);
        removed++;
      }
    }
    return removed;
  }

  const sweepMs = options.sweepIntervalMs ?? 60_000;
  let timer: ReturnType<typeof setInterval> | null = null;
  if (sweepMs > 0) {
    timer = setInterval(sweep, sweepMs);
    // The sweep must never keep the process alive.
    timer.unref();
  }

  const cache: CacheCapability = {
    async get<T = unknown>(key: string): Promise<T | null> {
      const entry = entries.get(key);
      if (!entry) return null;
      if (expired(entry)) {
        entries.delete(key);
        return null;
      }
      entries.delete(key);
      entries.set(key, entry);
      return JSON.parse(entry.value) as T | null;
    },

    async set(key, value, ttlSeconds) {
      const encoded = encodeValue(value);
      const seconds = ttlSeconds === undefined ? undefined : wholeSeconds(ttlSeconds);
      const entry: Entry = {
        value: encoded,
        expiresAt: seconds === undefined ? null : now() + seconds * 1000,
      };
      entries.delete(key);
      entries.set(key, entry);
      if (entries.size > maxEntries) {
        // Dead entries go first so a full cache does not evict live ones needlessly.
        sweep();
        while (entries.size > maxEntries) {
          entries.delete(entries.keys().next().value as string);
        }
      }
    },

    async delete(key) {
      entries.delete(key);
    },

    // Nothing awaits between reading and writing the entry, so the update is atomic.
    async increment(key, options) {
      const by = options?.by ?? 1;
      if (!Number.isSafeInteger(by)) {
        throw new RangeError('cache-memory: increment "by" must be a safe integer');
      }
      const seconds =
        options?.ttlSeconds === undefined ? undefined : wholeSeconds(options.ttlSeconds);
      const existing = entries.get(key);
      const live = existing !== undefined && !expired(existing) ? existing : undefined;
      let current = 0;
      if (live) {
        current = Number(live.value);
        if (!Number.isSafeInteger(current) || String(current) !== live.value) {
          throw new TypeError(
            `cache-memory: cannot increment "${key}": the value is not an integer`
          );
        }
      }
      const next = current + by;
      if (!Number.isSafeInteger(next)) {
        throw new RangeError(
          `cache-memory: incrementing "${key}" would leave the safe integer range`
        );
      }
      const entry: Entry = {
        value: String(next),
        // Only a key this call creates gets an expiry; an existing key keeps the one it has.
        expiresAt: live ? live.expiresAt : seconds === undefined ? null : now() + seconds * 1000,
      };
      entries.delete(key);
      entries.set(key, entry);
      if (entries.size > maxEntries) {
        sweep();
        while (entries.size > maxEntries) {
          entries.delete(entries.keys().next().value as string);
        }
      }
      return next;
    },
  };

  return {
    cache,
    sweep,
    size: () => entries.size,
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      entries.clear();
    },
  };
}
