import { defineModule } from '@morojs/stacks/kit';
import manifest from '../module.json' with { type: 'json' };
import { createS3Storage, parseConfig } from './s3-storage.js';

export default defineModule({
  manifest,
  setup(ctx) {
    // Nothing connects at boot: a wrong key or bucket shows on the first request, not here.
    ctx.provide('storage', createS3Storage(parseConfig(ctx.env)));
  },
});
