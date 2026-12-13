# Jobs, events and schedules

One table in the project's database carries background jobs, cross-module events and scheduled jobs. No other service is needed. A Redis-backed queue provider can replace the job transport later without changing module code.

## Why a table

- An event must reach a subscriber running in a different process (the worker), on a different pod.
- An event emitted while writing data must not be lost if the process dies, and must not be sent if the write rolls back. Inserting the event in the same transaction as the data gives both.
- A scheduled job must run once however many workers exist.

## The table

The table belongs to the `queue-db` provider module, declared in the same table format as any module (`queue_db_jobs`). Events and schedules are ordinary jobs that the kit enqueues, so the table has no knowledge of them:

| Column | Type | Notes |
|---|---|---|
| `id` | id | |
| `name` | string(128) | job name |
| `payload` | json | |
| `status` | enum `pending`, `active`, `done`, `failed` | |
| `attempts` | int | incremented at each claim |
| `maxAttempts` | int | default 5 |
| `runAt` | timestamp | earliest time it may run |
| `lockedUntil` | timestamp, nullable | lease expiry while active |
| `lockedBy` | string(64), nullable | worker id |
| `dedupeKey` | token(191), nullable, unique | makes an enqueue idempotent |
| `lastError` | text, nullable | |
| `createdAt`, `finishedAt` | timestamp | |

Indexed on (`status`, `runAt`).

## Jobs

```ts
await ctx.use('queue').enqueue('billing.sync-invoice', { invoiceId }, { tx, runAt, dedupeKey, maxAttempts });

ctx.worker('billing.sync-invoice', async (job) => { … }, { concurrency: 5 });
```

- `tx` is optional. With it, the job exists only if the transaction commits.
- A handler that throws is retried with exponential backoff (10 s, doubling, capped at 1 h) until `maxAttempts`, then marked `failed` and kept for inspection.
- Delivery is at least once. Handlers must be safe to run twice.

## Events

```ts
await db.transaction(async (tx) => {
  const org = await insertReturning(tx, orgs, values);
  await ctx.use('events').emit(tx, 'tenancy.org.created', { orgId: org.id });
});

ctx.on('tenancy.org.created', async (event) => { … });
```

- `emit` takes the transaction as its first argument. It enqueues one job (`stack.event`) in that transaction.
- The worker runs that job by enqueueing one delivery job (`stack.deliver`) per subscribing module, with a dedupe key so a retry of the fan-out cannot deliver twice. Each delivery retries on its own, so one failing subscriber never blocks another.
- Fan-out happens in the worker, not at emit time, so it uses the subscribers of the version that is running the work.
- Event payloads are validated against the zod schema in the emitting module's contract, at emit time.
- Subscribers must be idempotent. The delivery id is stable across retries and can be used as an idempotency key.

An event emitted outside the caller's transaction can be lost if the process dies between the write and the emit. Where a module cannot share the transaction (auth, because Better Auth writes users itself), the subscriber's work must also be reachable another way. The first case: tenancy creates a personal organisation on `auth.user.created`, and also on a user's first authenticated request if none exists.

## Schedules

```ts
ctx.job('tenancy.expire-invites', { every: '1h' }, handler);
ctx.job('billing.close-period', { cron: '0 0 1 * *' }, handler);
```

Each worker computes the due tick for every schedule and enqueues it with `dedupeKey = <name>:<tick time>`. The unique key means exactly one insert succeeds, so the job runs once regardless of how many workers exist. No leader election is involved.

## Claiming

A worker claims work in a short transaction and then runs it outside that transaction:

1. `SELECT … WHERE status = 'pending' AND run_at <= now ORDER BY run_at LIMIT n FOR UPDATE SKIP LOCKED`
2. `UPDATE … SET status = 'active', locked_until = now + lease, locked_by = <worker>, attempts = attempts + 1`
3. Commit, then run the handlers.

- Every comparison with a stored time uses the database's clock, so pods whose clocks differ by seconds behave identically.
- Every write the queue makes (claim, heartbeat, settle, reap) is retried when the database reports a deadlock. On MySQL a worker recording a finished job can deadlock with another worker's claim; without the retry the job would stay claimed until its lease expired and then run a second time.
- A finish is accepted only from the attempt that currently holds the job, so a slow handler from an expired lease cannot overwrite the result of the run that replaced it.
- The lease defaults to 60 s (5 s minimum) and is extended by a heartbeat while a handler runs.
- A reaper returns `active` rows whose lease has expired to `pending`. A worker killed mid-job therefore delays the job by at most one lease; it never loses it.
- Polling is every second when work was found and backs off to 5 s when idle.
- `SKIP LOCKED` needs PostgreSQL 9.5, MySQL 8.0.1 or MariaDB 10.6. SQLite has no equivalent; there the claim uses `BEGIN IMMEDIATE`, which is correct because SQLite allows one writer.

## Retention

An hourly job deletes `done` rows after 24 hours and `failed` rows after 7 days, in batches. Both periods are configurable (`QUEUE_DB_KEEP_DONE_HOURS`, `QUEUE_DB_KEEP_FAILED_HOURS`).

## Failure visibility

The queue logs every error in its own loop (polling, claiming, heartbeats, recording results), rate-limited so a database outage does not flood the log. A malformed setting is a boot error naming the key, not a queue that quietly never runs.

## What this is not

It is not a high-throughput message bus. It is sized for application events and background work in the thousands per minute. A project that outgrows it selects the Redis queue provider; `enqueue`, `worker`, `emit` and `on` keep the same signatures, and events keep their transactional insert through an outbox relay.
