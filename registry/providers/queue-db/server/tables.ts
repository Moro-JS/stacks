import { table, t } from '@morojs/stacks/kit';

export const jobs = table(
  'queue_db_jobs',
  {
    id: t.id(),
    name: t.string(128),
    payload: t.json(),
    status: t.enum(['pending', 'active', 'done', 'failed']).default('pending'),
    attempts: t.int().default(0),
    maxAttempts: t.int().default(5),
    runAt: t.timestamp(),
    lockedUntil: t.timestamp().nullable(),
    lockedBy: t.string(64).nullable(),
    dedupeKey: t.token(191).nullable().unique(),
    lastError: t.text().nullable(),
    createdAt: t.createdAt(),
    finishedAt: t.timestamp().nullable(),
  },
  {
    // The first serves the worker's claim. The other two serve the admin list, which pages on
    // (createdAt, id) newest first: the second unfiltered, the third filtered by status.
    indexes: [
      ['status', 'runAt'],
      ['createdAt', 'id'],
      ['status', 'createdAt', 'id'],
    ],
  }
);
