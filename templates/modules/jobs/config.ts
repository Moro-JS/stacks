// Jobs configuration — read from env with sensible dev defaults so the module works
// out of the box on the in-process 'memory' adapter (zero infra). Switch to a real
// broker by setting QUEUE_ADAPTER (bull/rabbitmq/sqs/kafka) + the matching connection
// env. Getters are lazy so env changes are picked up at call time.

/** Queue backend MoroJS's queue layer drives. `'memory'` needs no external service. */
export type JobsQueueAdapter = 'memory' | 'bull' | 'rabbitmq' | 'sqs' | 'kafka';

/**
 * Per-registration overrides for `registerJobs(app, options)`. Anything you pass here
 * wins over the env-driven defaults below. Everything is optional.
 */
export interface JobsOptions {
  /** Queue name jobs are added to / processed from. Default `QUEUE_NAME` env or `'jobs'`. */
  name: string;
  /** Backend adapter. Default `QUEUE_ADAPTER` env or `'memory'` (in-process, zero infra). */
  adapter: JobsQueueAdapter;
  /** Max jobs processed concurrently. Default `QUEUE_CONCURRENCY` env or `5`. */
  concurrency: number;
  /** Adapter connection details (Redis URL, AMQP url, AWS config, ...). memory needs none. */
  connection?: Record<string, unknown>;
  /**
   * Sample recurring job schedule — an interval (`'5m'`, `'1h'`, `'30s'`) or a cron
   * string (`'0 2 * * *'`). Default `JOBS_SCHEDULE` env or `'5m'`. `false` = no schedule.
   */
  schedule: string | false;
  /** Name of the scheduled job. Default `JOBS_SCHEDULE_NAME` env or `'jobs-heartbeat'`. */
  scheduleName: string;
  /** Per-job execution timeout in milliseconds. Default `30000`. */
  timeout: number;
  /** Max retry attempts for a failed job. Default `3`. */
  maxRetries: number;
  /** Backoff strategy between retries. Default `'exponential'`. */
  retryBackoff: 'linear' | 'exponential';
  /** Trip a circuit breaker after repeated failures. Default `false`. */
  enableCircuitBreaker: boolean;
}

/**
 * Env-driven defaults for the jobs module. Lazy getters so a changed env var (e.g. in
 * a test, or after dotenv loads) is reflected the next time it's read. `registerJobs`
 * layers caller overrides on top of these.
 */
export const jobsConfig = {
  /** Queue name. Default `'jobs'`. */
  get name(): string {
    return process.env.QUEUE_NAME || 'jobs';
  },

  /** Backend adapter. Default `'memory'` (in-process, zero external services). */
  get adapter(): JobsQueueAdapter {
    return (process.env.QUEUE_ADAPTER as JobsQueueAdapter) || 'memory';
  },

  /** Max concurrent jobs. Default `5`. */
  get concurrency(): number {
    const n = Number(process.env.QUEUE_CONCURRENCY);
    return Number.isFinite(n) && n > 0 ? n : 5;
  },

  /**
   * Connection for non-memory adapters, derived from env. `undefined` for memory (it
   * needs nothing). For bull we forward REDIS_URL; extend per-adapter as you scale out.
   */
  get connection(): Record<string, unknown> | undefined {
    if (this.adapter === 'memory') return undefined;
    if (this.adapter === 'bull' && process.env.REDIS_URL) {
      return { url: process.env.REDIS_URL };
    }
    // rabbitmq/sqs/kafka: plug in AMQP_URL / AWS config / brokers here as needed.
    return undefined;
  },

  /** Sample recurring schedule. Default `'5m'`. Set `JOBS_SCHEDULE=false` to disable. */
  get schedule(): string | false {
    const v = process.env.JOBS_SCHEDULE;
    if (v === undefined) return '5m';
    return v === 'false' ? false : v;
  },

  /** Scheduled job name. Default `'jobs-heartbeat'`. */
  get scheduleName(): string {
    return process.env.JOBS_SCHEDULE_NAME || 'jobs-heartbeat';
  },

  /** Per-job timeout (ms). Default `30000`. */
  get timeout(): number {
    const n = Number(process.env.JOBS_TIMEOUT);
    return Number.isFinite(n) && n > 0 ? n : 30_000;
  },

  /** Max retries for a failed job. Default `3`. */
  get maxRetries(): number {
    const n = Number(process.env.JOBS_MAX_RETRIES);
    return Number.isFinite(n) && n >= 0 ? n : 3;
  },

  /** Retry backoff strategy. Default `'exponential'`. */
  get retryBackoff(): 'linear' | 'exponential' {
    return process.env.JOBS_RETRY_BACKOFF === 'linear' ? 'linear' : 'exponential';
  },

  /** Circuit breaker toggle. Default `false`. Set `JOBS_CIRCUIT_BREAKER=true` to enable. */
  get enableCircuitBreaker(): boolean {
    return process.env.JOBS_CIRCUIT_BREAKER === 'true';
  },
};

/**
 * Resolve a full options object from env defaults + caller overrides. Used internally
 * by `registerJobs`; exported so you can inspect the effective config if useful.
 */
export function resolveJobsOptions(overrides: Partial<JobsOptions> = {}): JobsOptions {
  return {
    name: overrides.name ?? jobsConfig.name,
    adapter: overrides.adapter ?? jobsConfig.adapter,
    concurrency: overrides.concurrency ?? jobsConfig.concurrency,
    connection: overrides.connection ?? jobsConfig.connection,
    schedule: overrides.schedule ?? jobsConfig.schedule,
    scheduleName: overrides.scheduleName ?? jobsConfig.scheduleName,
    timeout: overrides.timeout ?? jobsConfig.timeout,
    maxRetries: overrides.maxRetries ?? jobsConfig.maxRetries,
    retryBackoff: overrides.retryBackoff ?? jobsConfig.retryBackoff,
    enableCircuitBreaker: overrides.enableCircuitBreaker ?? jobsConfig.enableCircuitBreaker,
  };
}

/**
 * Peer deps required to drive each queue adapter (memory needs none). Use this to fill
 * out your package.json when you switch QUEUE_ADAPTER off `'memory'`.
 */
export const QUEUE_ADAPTER_DEPS: Record<JobsQueueAdapter, { name: string; version: string }[]> = {
  memory: [],
  bull: [
    { name: 'bullmq', version: '>=5.63.0' },
    { name: 'ioredis', version: '>=5.7.0' },
  ],
  rabbitmq: [{ name: 'amqplib', version: '>=0.10.9' }],
  sqs: [{ name: '@aws-sdk/client-sqs', version: '>=3.974.0' }],
  kafka: [{ name: 'kafkajs', version: '>=2.2.4' }],
};
