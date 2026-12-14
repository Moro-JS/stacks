import { badRequest, defineModule, type RouteHandlers } from '@morojs/stacks/kit';
import manifest from '../module.json' with { type: 'json' };
import { contract } from '../contract/index.js';
import { createDbQueue } from './queue.js';
import * as service from './service.js';

type Handlers = RouteHandlers<typeof contract>;

const HOUR_MS = 3_600_000;

// The kit starts and stops the queue itself (in worker processes only), so this module only
// has to supply it, schedule retention and, when someone can be identified, serve the admin API.
export default defineModule({
  manifest,
  setup(ctx) {
    // A malformed value is a boot error naming the key, not a queue that silently never runs.
    const number = (key: string, min = 0): number | undefined => {
      const raw = ctx.env[key];
      if (raw === undefined || raw === '') return undefined;
      const value = Number(raw);
      if (!Number.isFinite(value) || value <= min) {
        const rule = min > 0 ? `a number above ${min}` : 'a positive number';
        throw new Error(`${ctx.module}: ${key} must be ${rule}, got "${raw}"`);
      }
      return value;
    };

    const queue = createDbQueue({
      db: ctx.db,
      log: ctx.log,
      pollIntervalMs: number('QUEUE_DB_POLL_MS'),
      idlePollIntervalMs: number('QUEUE_DB_IDLE_POLL_MS'),
      leaseMs: number('QUEUE_DB_LEASE_MS', 4999),
    });
    const keepDoneHours = number('QUEUE_DB_KEEP_DONE_HOURS') ?? 24;
    const keepFailedHours = number('QUEUE_DB_KEEP_FAILED_HOURS') ?? 168;

    ctx.provide('queue', queue);

    ctx.job('queue-db.retention', { every: '1h' }, async () => {
      const removed = await queue.purge({
        doneOlderThanMs: keepDoneHours * HOUR_MS,
        failedOlderThanMs: keepFailedHours * HOUR_MS,
      });
      if (removed > 0) ctx.log.info(`queue-db: removed ${removed} finished jobs`);
    });

    // Job payloads can hold personal data, so the admin API exists only where there is someone to
    // authorize. Identity is optional so that a project without it still has a queue.
    if (!ctx.maybe('identity')) {
      if (ctx.process === 'api') {
        ctx.log.info('queue-db: the admin API is off because no identity provider is installed');
      }
      return;
    }

    // The contract carries `auth` and `permission`, so the kit authorizes before a handler runs.
    const handlers: Handlers = {
      stats: () => service.queueStats(ctx.db),
      listJobs: async ({ query }) => {
        const page = await service.listJobs(ctx.db, query);
        if (!page) throw badRequest('The cursor is not valid', { code: 'invalid_cursor' });
        return page;
      },
      getJob: ({ params }) => service.getJob(ctx.db, params.id),
      retryJob: ({ params }) => service.retryJob(ctx.db, params.id),
      deleteJob: ({ params }) => service.deleteJob(ctx.db, params.id),
    };
    ctx.routes(contract, handlers);
  },
});
