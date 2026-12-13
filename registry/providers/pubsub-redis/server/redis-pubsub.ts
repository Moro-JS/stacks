import type { KitLogger, PubSubCapability } from '@morojs/stacks/kit';

const WHO = 'pubsub-redis';

/** The part of a node-redis client this provider uses. */
export interface RedisClient {
  connect(): Promise<unknown>;
  publish(channel: string, message: string): Promise<unknown>;
  subscribe(
    channel: string,
    listener: (message: string, channel: string) => void
  ): Promise<unknown>;
  unsubscribe(
    channel: string,
    listener?: (message: string, channel: string) => void
  ): Promise<unknown>;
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
 * dynamic import, so a project on another pub/sub provider never needs it installed.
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
        // retrying forever; afterwards the client keeps trying with a capped backoff, and
        // node-redis subscribes again to every channel once the connection is back.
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

export interface RedisPubSubOptions {
  /** Publishes. Never put in subscriber mode. */
  publisher: RedisClient;
  /** Dedicated to subscriptions: a subscribed connection cannot run other commands. */
  subscriber: RedisClient;
  /** Default `pubsub:`. */
  prefix?: string;
  log?: Pick<KitLogger, 'error'>;
}

type Handler = (message: unknown) => void;

export function createRedisPubSub(options: RedisPubSubOptions): PubSubCapability {
  const { publisher, subscriber } = options;
  const prefix = options.prefix ?? 'pubsub:';
  const log = options.log;

  // One Redis subscription per channel however many handlers listen to it; `dispatch` fans out.
  const channels = new Map<string, { handlers: Set<Handler>; dispatch: (raw: string) => void }>();

  const report = (channel: string, what: string, error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    log?.error(`${WHO}: ${what} on channel "${channel}": ${reason}`);
  };

  const makeDispatch = (channel: string, handlers: Set<Handler>) => (raw: string) => {
    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch (error) {
      // Something else published here; it is not ours to deliver.
      report(channel, 'dropped a message that is not JSON', error);
      return;
    }
    // A copy, so a handler that unsubscribes does not change the set being walked.
    for (const handler of [...handlers]) {
      // One failing handler must not stop the others, nor reach the Redis client.
      try {
        const result: unknown = handler(message);
        if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
          (result as PromiseLike<unknown>).then(undefined, error =>
            report(channel, 'a handler rejected', error)
          );
        }
      } catch (error) {
        report(channel, 'a handler threw', error);
      }
    }
  };

  return {
    async publish(channel, message) {
      const encoded = JSON.stringify(message);
      if (encoded === undefined) {
        throw new TypeError(`${WHO}: a message must be JSON; got ${typeof message}`);
      }
      await publisher.publish(prefix + channel, encoded);
    },

    async subscribe(channel, handler) {
      let entry = channels.get(channel);
      if (!entry) {
        const handlers = new Set<Handler>();
        entry = { handlers, dispatch: makeDispatch(channel, handlers) };
        channels.set(channel, entry);
        const created = entry;
        try {
          await subscriber.subscribe(prefix + channel, created.dispatch);
        } catch (error) {
          if (channels.get(channel) === created) channels.delete(channel);
          throw error;
        }
      }
      // Each call gets its own registration, even for a handler passed twice.
      const registered: Handler = message => handler(message);
      const current = entry;
      current.handlers.add(registered);

      let active = true;
      return async () => {
        if (!active) return;
        active = false;
        current.handlers.delete(registered);
        if (current.handlers.size === 0 && channels.get(channel) === current) {
          channels.delete(channel);
          await subscriber.unsubscribe(prefix + channel, current.dispatch);
        }
      };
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
