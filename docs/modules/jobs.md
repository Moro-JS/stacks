# jobs module

> Background processing you own — a named queue, a processor you edit, and a recurring scheduled job with retry + circuit-breaker resilience. Works out of the box on the in-process **`memory`** adapter with zero external infrastructure, and scales out to Bull/RabbitMQ/SQS/Kafka by setting one env var.

```bash
npx morojs-stacks add jobs      # or: morojs-cli add jobs
```

`add` copies the module into `src/modules/jobs/`, appends the jobs env keys, and
wires `registerJobs(app)` into `src/index.ts`. The `saas` stack composes it
automatically when scaffolded. No external service is needed — the default
`memory` adapter holds jobs in-process.

## What you get

`registerJobs(app)` wires four things onto the app:

| Piece | Behavior |
|---|---|
| **Queue** | A named queue (`QUEUE_NAME`, default `jobs`) registered on the chosen adapter via `app.queueInit(...)`. `memory` runs in-process; other adapters use `connection`. |
| **Processor** | Your owned handler in `worker.ts` (`processJob`) drains the queue via `app.processQueue(name, …)`. The last registration wins — replace `processJob`'s body to do your real work. |
| **Scheduled job** | A recurring tick (`JOBS_SCHEDULE`, default `5m`) registered through the scheduler with the configured retry / circuit-breaker resilience. Set `schedule: false` (or `JOBS_SCHEDULE=false`) to disable it. |
| **Demo enqueue route** | `POST /v1.0.0/jobs/enqueue` — adds the request body to the queue and returns **202** `{ queued: true }`; the job runs in the background via the processor. |

```bash
# it works immediately (memory adapter, zero infra):
curl -X POST localhost:3000/v1.0.0/jobs/enqueue \
  -H 'content-type: application/json' \
  -d '{"task":"send-welcome-email","userId":42}'    # -> 202 { "queued": true }
```

`job.data` in the processor is whatever you passed to `addToQueue` (here the
request body). Throwing inside the processor triggers the configured retry policy.

## Wiring

`add` inserts this into `src/index.ts` for you:

```ts
import { registerJobs } from './modules/jobs/index.js';

registerJobs(app);                 // queue + processor + scheduled job + /v1.0.0/jobs/enqueue
```

Override any default per registration (caller options win over env):

```ts
registerJobs(app, { adapter: 'bull', concurrency: 10, schedule: '0 2 * * *' });
```

Enqueue from anywhere in your app code:

```ts
await app.addToQueue('jobs', { task: 'resize-image', key: 's3://…' });
```

## Options

`registerJobs(app, options)` overrides are layered on top of the env-driven
defaults (`resolveJobsOptions` in `config.ts`). Everything is optional.

| Option | Env | Default | Description |
|---|---|---|---|
| `name` | `QUEUE_NAME` | `'jobs'` | Queue name jobs are added to / processed from. |
| `adapter` | `QUEUE_ADAPTER` | `'memory'` | Backend (`memory`, `bull`, `rabbitmq`, `sqs`, `kafka`). `memory` is in-process, zero infra. |
| `concurrency` | `QUEUE_CONCURRENCY` | `5` | Max jobs processed concurrently. |
| `connection` | — (derived from env) | `undefined` | Adapter connection details. For `bull`, `REDIS_URL` is forwarded as `{ url }`; `memory` needs none. |
| `schedule` | `JOBS_SCHEDULE` | `'5m'` | Sample recurring schedule — an interval (`'5m'`, `'1h'`, `'30s'`) or a cron string (`'0 2 * * *'`). `false` registers no scheduled job. |
| `scheduleName` | `JOBS_SCHEDULE_NAME` | `'jobs-heartbeat'` | Name of the scheduled job. |
| `timeout` | `JOBS_TIMEOUT` | `30000` (ms) | Per-job execution timeout. |
| `maxRetries` | `JOBS_MAX_RETRIES` | `3` | Max retry attempts for a failed job. |
| `retryBackoff` | `JOBS_RETRY_BACKOFF` | `'exponential'` | Backoff strategy between retries (`'exponential'` or `'linear'`). |
| `enableCircuitBreaker` | `JOBS_CIRCUIT_BREAKER` | `false` | Trip a circuit breaker after repeated failures. Set `JOBS_CIRCUIT_BREAKER=true` to enable. |

Config getters are lazy, so a changed env var (in a test, or after dotenv loads)
is reflected the next time it's read.

## Env

| Key | Default | Purpose |
|---|---|---|
| `QUEUE_ADAPTER` | `memory` | Queue backend. `memory` (zero infra) or `bull` / `rabbitmq` / `sqs` / `kafka`. |
| `QUEUE_NAME` | `jobs` | Queue name jobs are added to / processed from. |
| `JOBS_SCHEDULE` | `5m` | Recurring schedule (interval or cron). `false` disables the scheduled job. |

The manifest seeds these three keys. The remaining options above also read env
(`QUEUE_CONCURRENCY`, `JOBS_TIMEOUT`, `JOBS_MAX_RETRIES`, `JOBS_RETRY_BACKOFF`,
`JOBS_CIRCUIT_BREAKER`, `JOBS_SCHEDULE_NAME`) when present; add them to `.env` to
override. For the `bull` adapter, set `REDIS_URL`.

## Files (all yours to edit)

```
src/modules/jobs/
  config.ts   # env-driven defaults + resolveJobsOptions + QUEUE_ADAPTER_DEPS  <- adapter, concurrency, schedule, retries
  worker.ts   # processJob(job) — your queue processor  <- replace the body with your real work
  index.ts    # registerJobs(app, options?) — wires the queue, processor, scheduled job, and enqueue route
```

## Production notes

- **Zero infra by default**: the `memory` adapter runs in-process and needs no Redis/broker, so the module boots immediately. It is single-instance — jobs live in the process and don't survive a restart.
- **Scale out**: set `QUEUE_ADAPTER=bull` and `npm i bullmq ioredis` (with `REDIS_URL`) for a Redis-backed queue. Other adapters: `rabbitmq` → `npm i amqplib`, `sqs` → `npm i @aws-sdk/client-sqs`, `kafka` → `npm i kafkajs`. The required versions are listed in `QUEUE_ADAPTER_DEPS` in `config.ts`.
- **Your work goes in `worker.ts`**: replace `processJob`'s body (send an email, resize an image, call an API, write to a DB). It runs in the background with the retry / circuit-breaker resilience configured in `index.ts`.
- **The scheduled job is a sample**: replace the tick in `index.ts` with your recurring work (cleanup, syncs, reports), or disable it with `schedule: false` / `JOBS_SCHEDULE=false`.
- **The demo route is optional**: `POST /v1.0.0/jobs/enqueue` exists so adding the module gives an observable endpoint out of the box. Remove it (or replace it with your own enqueue surface) once you wire your real producers.
