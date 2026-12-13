import type { RedisClient } from '../redis-pubsub.js';

type Listener = (message: string, channel: string) => void;

/** A Redis stand-in: channels shared by every client made from one bus, plus failure hooks. */
export function createFakeBus() {
  const subscribers = new Map<string, Set<{ owner: object; listener: Listener }>>();
  const published: { channel: string; message: string }[] = [];
  return { subscribers, published };
}

export type FakeBus = ReturnType<typeof createFakeBus>;

export function createFakeClient(bus: FakeBus = createFakeBus()) {
  const owner = {};
  const listeners: Record<string, ((...args: any[]) => void)[]> = {};
  const state = { connected: 0, quit: 0, destroyed: 0, connectError: null as Error | null };

  const client: RedisClient = {
    async connect() {
      if (state.connectError) throw state.connectError;
      state.connected++;
    },
    async publish(channel, message) {
      bus.published.push({ channel, message });
      const targets = [...(bus.subscribers.get(channel) ?? [])];
      // Delivery is asynchronous, as it is over a socket.
      queueMicrotask(() => targets.forEach(t => t.listener(message, channel)));
      return targets.length;
    },
    async subscribe(channel, listener) {
      let set = bus.subscribers.get(channel);
      if (!set) bus.subscribers.set(channel, (set = new Set()));
      set.add({ owner, listener });
    },
    async unsubscribe(channel, listener) {
      const set = bus.subscribers.get(channel);
      if (!set) return;
      for (const entry of [...set]) {
        if (entry.owner === owner && (!listener || entry.listener === listener)) set.delete(entry);
      }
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
    bus,
    state,
    emit: (event: string, ...args: unknown[]) => listeners[event]?.forEach(l => l(...args)),
  };
}

/** A factory whose clients all share one bus; `clients` lists them in creation order. */
export function createFakeFactory(bus: FakeBus = createFakeBus()) {
  const clients: ReturnType<typeof createFakeClient>[] = [];
  return {
    bus,
    clients,
    factory: () => {
      const fake = createFakeClient(bus);
      clients.push(fake);
      return fake.client;
    },
  };
}
