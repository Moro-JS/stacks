import { defineModule } from '@morojs/stacks/kit';
import manifest from '../module.json' with { type: 'json' };
import { createMemoryCache } from './memory-cache.js';

export default defineModule({
  manifest,
  setup(ctx) {
    const raw = ctx.env.CACHE_MEMORY_MAX_ENTRIES;
    const maxEntries = Number(raw);
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new Error(
        `${ctx.module}: CACHE_MEMORY_MAX_ENTRIES must be a positive integer, got "${raw}"`
      );
    }
    const memory = createMemoryCache({ maxEntries });
    ctx.provide('cache', memory.cache);
    ctx.onShutdown(() => memory.stop());
  },
});
