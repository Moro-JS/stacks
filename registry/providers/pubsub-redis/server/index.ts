import { defineModule } from '@morojs/stacks/kit';
import manifest from '../module.json' with { type: 'json' };
import {
  createRedisClientFactory,
  createRedisPubSub,
  redactUrl,
  type RedisClient,
  type RedisClientFactory,
} from './redis-pubsub.js';

/** The module with an injectable client factory; the default export loads the `redis` package. */
export function createModule(options: { createClient?: RedisClientFactory } = {}) {
  const createClient = options.createClient ?? createRedisClientFactory();
  return defineModule({
    manifest,
    async setup(ctx) {
      const url = ctx.env.REDIS_URL!;
      try {
        if (!/^rediss?:\/\//.test(url)) throw new Error('not a redis:// or rediss:// URL');
        new URL(url);
      } catch {
        throw new Error(`${ctx.module}: REDIS_URL must be a redis:// or rediss:// URL`);
      }
      const publisher = await createClient(url);
      const subscriber = await createClient(url);
      const clients: [string, RedisClient][] = [
        ['publisher', publisher],
        ['subscriber', subscriber],
      ];
      for (const [role, client] of clients) {
        // Without a listener node-redis throws connection errors and takes the process down.
        client.on('error', error => {
          ctx.log.error(`${ctx.module}: redis ${role} error: ${redactUrl(error.message, url)}`);
        });
      }
      try {
        await Promise.all(clients.map(([, client]) => client.connect()));
      } catch (error) {
        for (const [, client] of clients) client.destroy?.();
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`${ctx.module}: cannot connect to REDIS_URL: ${redactUrl(reason, url)}`);
      }
      ctx.provide(
        'pubsub',
        createRedisPubSub({ publisher, subscriber, prefix: ctx.env.PUBSUB_PREFIX, log: ctx.log })
      );
      ctx.onShutdown(async () => {
        await Promise.allSettled(clients.map(([, client]) => client.quit()));
      });
    },
  });
}

export default createModule();
