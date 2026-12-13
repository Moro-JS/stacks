import { z } from 'zod';
import { defineContract } from '@morojs/client/contract';

export const JobStatus = z.enum(['pending', 'active', 'done', 'failed']);

/** Longest payload preview and error excerpt a list row carries; the full text is `getJob`. */
export const PREVIEW_CHARS = 200;

export const JobCounts = z.object({
  pending: z.number(),
  active: z.number(),
  done: z.number(),
  failed: z.number(),
});

export const QueueStats = z.object({
  counts: JobCounts,
  // How long the longest-waiting job that is already due has waited; null when nothing waits.
  oldestPendingAgeMs: z.number().nullable(),
  failedByName: z.array(z.object({ name: z.string(), count: z.number() })),
});

const base = {
  id: z.string(),
  name: z.string(),
  status: JobStatus,
  attempts: z.number(),
  maxAttempts: z.number(),
  runAt: z.string(),
  lockedBy: z.string().nullable(),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
};

/** One row of the list: the payload and the error are cut short, since both may hold personal data. */
export const JobSummary = z.object({
  ...base,
  lastError: z.string().nullable(),
  payloadPreview: z.string(),
});

export const JobDetail = z.object({
  ...base,
  lockedUntil: z.string().nullable(),
  dedupeKey: z.string().nullable(),
  lastError: z.string().nullable(),
  payload: z.unknown(),
});

export const JobPage = z.object({
  jobs: z.array(JobSummary),
  // Pass it back as `cursor` for the next page; null on the last page.
  nextCursor: z.string().nullable(),
});

export const ListJobsQuery = z.object({
  status: JobStatus.optional(),
  // A prefix, so `billing.` lists every billing job. Job names are lower-case, so the server
  // lower-cases the prefix before comparing: `Billing.` and `billing.` list the same jobs on
  // every database, whatever its collation.
  name: z.string().min(1).max(128).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().min(1).max(200).optional(),
});

const JobParams = z.object({ id: z.string().min(1).max(36) });

export const contract = defineContract({
  module: 'queue-db',
  routes: {
    stats: {
      method: 'GET',
      path: '/stats',
      auth: 'required',
      permission: 'jobs:read',
      response: QueueStats,
    },
    listJobs: {
      method: 'GET',
      path: '/jobs',
      auth: 'required',
      permission: 'jobs:read',
      query: ListJobsQuery,
      response: JobPage,
    },
    getJob: {
      method: 'GET',
      path: '/jobs/:id',
      auth: 'required',
      permission: 'jobs:read',
      params: JobParams,
      response: JobDetail,
    },
    retryJob: {
      method: 'POST',
      path: '/jobs/:id/retry',
      auth: 'required',
      permission: 'jobs:manage',
      params: JobParams,
      response: JobDetail,
    },
    deleteJob: {
      method: 'DELETE',
      path: '/jobs/:id',
      auth: 'required',
      permission: 'jobs:manage',
      params: JobParams,
    },
  },
});
