// jobs module — background processing you own. Works out of the box on the in-process
// 'memory' queue (zero infra) and scales out to bull/rabbitmq/sqs/kafka by setting
// QUEUE_ADAPTER + the matching connection env. Composes a named queue, a processor you
// own (worker.ts), a recurring scheduled job with retry + circuit-breaker resilience,
// and a tiny demo enqueue endpoint.
//
// Wire it in your app entry:
//   import { registerJobs } from './modules/jobs/index.js';
//   registerJobs(app);              // queue + processor + scheduled job + /v1.0.0/jobs/enqueue
//
// Override defaults per-registration:
//   registerJobs(app, { adapter: 'bull', concurrency: 10, schedule: '0 2 * * *' });
//
// Enqueue work over HTTP (returns 202; the job runs in the background):
//   POST /v1.0.0/jobs/enqueue   body: { ...anything }   ->  { queued: true }
//
// NOTE: no DB/store needed — the memory queue holds jobs in-process. Edit worker.ts to
// do your real work; the scheduled job is a sample tick you can replace or disable
// (schedule: false / JOBS_SCHEDULE=false).
import { resolveJobsOptions } from './config.js';
import type { JobsOptions } from './config.js';
import { processJob } from './worker.js';

export { jobsConfig, resolveJobsOptions, QUEUE_ADAPTER_DEPS } from './config.js';
export type { JobsOptions, JobsQueueAdapter } from './config.js';
export { processJob } from './worker.js';

/**
 * Wire background processing onto the app. Registers the queue, its processor, a
 * recurring scheduled job, and a demo enqueue route. Env-driven by default (see
 * config.ts); pass `options` to override any of it.
 */
export function registerJobs(app: any, options: Partial<JobsOptions> = {}): void {
  const config = resolveJobsOptions(options);

  // 1. Queue — register the named queue on the chosen adapter. `memory` runs in-process
  //    and needs no external service; other adapters use `connection`.
  app.queueInit(config.name, {
    adapter: config.adapter,
    concurrency: config.concurrency,
    connection: config.connection,
  });

  // 2. Processor — your owned handler (worker.ts) drains the queue. The last
  //    `app.processQueue(name, handler)` registration wins, so replace processJob's body
  //    (or call app.processQueue again from your app) to do your real work.
  void app.processQueue(config.name, async (job: any) => {
    await processJob(job);
  });

  // 3. Sample recurring job — a tick wired through the scheduler with the configured
  //    retry / circuit-breaker resilience. Replace it, or disable with schedule: false.
  if (config.schedule !== false) {
    app.job(
      config.scheduleName,
      config.schedule,
      async (_ctx: any) => {
        // TODO: replace with your recurring work (cleanup, syncs, reports, ...).
        console.log('[jobs] scheduled tick', config.scheduleName);
      },
      {
        timeout: config.timeout,
        maxRetries: config.maxRetries,
        retryBackoff: config.retryBackoff,
        enableCircuitBreaker: config.enableCircuitBreaker,
      }
    );
  }

  // 4. Demo enqueue endpoint — adds the request body to the queue so adding this module
  //    gives an observable endpoint out of the box. Returns 202 Accepted; the job runs
  //    in the background via the processor above. Literal path, no /api prefix.
  app.post('/v1.0.0/jobs/enqueue', async (req: any, res: any) => {
    await app.addToQueue(config.name, req.body ?? {});
    res.status(202);
    return { queued: true };
  });

  (app.logger ?? console).info('[jobs] POST /v1.0.0/jobs/enqueue mounted (demo enqueue endpoint)');
}
