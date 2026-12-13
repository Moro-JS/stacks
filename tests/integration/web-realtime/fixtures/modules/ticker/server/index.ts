import { defineModule } from '@morojs/stacks/kit';
import manifest from '../module.json' with { type: 'json' };

interface Push {
  room: string;
  event: string;
  data: unknown;
}

export default defineModule({
  manifest,
  setup(ctx) {
    const realtime = ctx.use('realtime');
    const queue = ctx.use('queue');

    // Open to every signed-in user, which is all a socket can be.
    realtime.defineRoom('ticker', (_who, room) => room === 'ticker:all');

    // Public so the proof can publish without a session; a real module would authorise.
    ctx.route({
      method: 'POST',
      path: '/publish',
      auth: 'public',
      handler: async req => {
        const { room, event, data } = req.body as Push;
        await realtime.publish(room, event, data);
        return { publishedBy: process.env.PORT ?? 'api' };
      },
    });

    // The publish happens in the worker process, which holds no sockets.
    ctx.route({
      method: 'POST',
      path: '/enqueue',
      auth: 'public',
      handler: async req => queue.enqueue('ticker.push', req.body as Push),
    });

    ctx.worker('ticker.push', async job => {
      const { room, event, data } = job.payload as Push;
      await realtime.publish(room, event, data);
    });
  },
});
