import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { badRequest, defineModule } from '@morojs/stacks/kit';
import manifest from '../module.json' with { type: 'json' };

// Test-only. The routes are public and the worker is a separate process, so the "heal" switch is
// a file both processes can see.
export default defineModule({
  manifest,
  setup(ctx) {
    const healFile = ctx.env.FLAKY_HEAL_FILE ?? 'flaky-heal.flag';
    const queue = ctx.use('queue');

    ctx.worker('flaky.task', async job => {
      const payload = job.payload as { outcome?: string };
      if (payload.outcome === 'fail' && !existsSync(healFile)) {
        throw new Error(`flaky: forced failure of ${job.id}`);
      }
    });

    // POST /api/flaky/enqueue { outcome: 'fail' | 'ok', label, delaySeconds?, ...rest }
    ctx.route({
      method: 'POST',
      path: '/enqueue',
      auth: 'public',
      handler: async req => {
        const body = (req.body ?? {}) as Record<string, unknown>;
        if (body.outcome !== 'fail' && body.outcome !== 'ok') throw badRequest('outcome');
        const delay = Number(body.delaySeconds ?? 0);
        const result = await queue.enqueue('flaky.task', body, {
          // One attempt, so a failing job is failed at once instead of backing off for ten seconds.
          maxAttempts: 1,
          runAt: delay > 0 ? new Date(Date.now() + delay * 1000) : undefined,
        });
        return { id: result.id };
      },
    });

    // POST /api/flaky/heal makes failing jobs succeed from now on; DELETE puts it back.
    ctx.route({
      method: 'POST',
      path: '/heal',
      auth: 'public',
      handler: () => {
        writeFileSync(healFile, 'heal');
        return { healed: true };
      },
    });
    ctx.route({
      method: 'DELETE',
      path: '/heal',
      auth: 'public',
      handler: () => {
        rmSync(healFile, { force: true });
        return { healed: false };
      },
    });
  },
});
