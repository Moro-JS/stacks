import { defineModule } from '@morojs/stacks/kit';
import manifest from '../module.json' with { type: 'json' };
import {
  createRedisCache,
  createRedisClientFactory,
  redactUrl,
  type RedisClientFactory,
} from './redis-cache.js';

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
      const client = await createClient(url);
      // Without a listener node-redis throws connection errors and takes the process down.
      client.on('error', error => {
        ctx.log.error(`${ctx.module}: redis error: ${redactUrl(error.message, url)}`);
      });
      try {
        await client.connect();
      } catch (error) {
        client.destroy?.();
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`${ctx.module}: cannot connect to REDIS_URL: ${redactUrl(reason, url)}`);
      }
      ctx.provide('cache', createRedisCache({ client, prefix: ctx.env.CACHE_PREFIX }));
      ctx.onShutdown(async () => {
        await client.quit();
      });
    },
  });
}

export default createModule();
