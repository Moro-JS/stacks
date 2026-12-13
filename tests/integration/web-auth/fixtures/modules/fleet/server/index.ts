import { defineModule } from '@morojs/stacks/kit';
import manifest from '../module.json' with { type: 'json' };

// Test-only. It declares the platform permission; the proof is about who is shown it.
export default defineModule({
  manifest,
  setup(ctx) {
    ctx.route({
      method: 'GET',
      path: '/status',
      auth: 'required',
      handler: async req => {
        await ctx.authorize(req, 'fleet:read');
        return { ok: true };
      },
    });
  },
});
