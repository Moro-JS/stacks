import type { RedisClient } from '../redis-cache.js';

/** A Redis stand-in: a shared store with real-time expiry, a command log and failure hooks. */
export function createFakeStore() {
  const data = new Map<string, { value: string; expiresAt: number | null }>();
  const commands: { name: string; args: unknown[] }[] = [];
  return { data, commands };
}

export type FakeStore = ReturnType<typeof createFakeStore>;

export function createFakeClient(store: FakeStore = createFakeStore()) {
  const listeners: Record<string, ((...args: any[]) => void)[]> = {};
  const state = { connected: 0, quit: 0, destroyed: 0, connectError: null as Error | null };

  const client: RedisClient = {
    async connect() {
      if (state.connectError) throw state.connectError;
      state.connected++;
    },
    async get(key) {
      store.commands.push({ name: 'get', args: [key] });
      const entry = store.data.get(key);
      if (!entry) return null;
      if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
        store.data.delete(key);
        return null;
      }
      return entry.value;
    },
    async set(key, value, options) {
      store.commands.push({ name: 'set', args: [key, value, options] });
      store.data.set(key, {
        value,
        expiresAt: options ? Date.now() + options.expiration.value * 1000 : null,
      });
    },
    async del(key) {
      store.commands.push({ name: 'del', args: [key] });
      store.data.delete(key);
    },
    async quit() {
      state.quit++;
    },
    destroy() {
      state.destroyed++;
    },
    on(event: string, listener: (...args: any[]) => void) {
      (listeners[event] ??= []).push(listener);
    },
  };

  return {
    client,
    store,
    state,
    emit: (event: string, ...args: unknown[]) => listeners[event]?.forEach(l => l(...args)),
  };
}
