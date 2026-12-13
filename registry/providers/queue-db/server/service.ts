// What the admin API does with the job table. Only the portable query subset is used, and every
// state change names the status it expects in its WHERE clause, so a worker that claims, settles
// or reaps the same row at the same moment can never be raced: the database decides who wins and
// the loser sees zero changed rows.
import { conflict, notFound } from '@morojs/stacks/kit';
import {
  affectedRows,
  and,
  count,
  dbNow,
  dbTime,
  desc,
  eq,
  inArray,
  like,
  lt,
  or,
  retryTransaction,
  sql,
  type Db,
} from '@stack/db';
import { jobs } from '@stack/db/schema/queue-db';
import { PREVIEW_CHARS } from '../contract/index.js';

export type JobRow = typeof jobs.$inferSelect;
export type JobStatus = JobRow['status'];

export interface ListJobsInput {
  status?: JobStatus;
  /** Matches names that start with this text, compared in lower case (names are lower-case). */
  name?: string;
  limit: number;
  cursor?: string;
}

const iso = (date: Date): string => date.toISOString();
const isoOrNull = (date: Date | null): string | null => (date ? iso(date) : null);

/** At most `max` characters including the ellipsis, never cutting a surrogate pair in half. */
export function truncate(text: string, max = PREVIEW_CHARS): string {
  if (text.length <= max) return text;
  let end = max - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${text.slice(0, end)}…`;
}

function previewOf(payload: unknown): string {
  try {
    return truncate(JSON.stringify(payload) ?? '');
  } catch {
    return '';
  }
}

export function toSummary(row: JobRow) {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    attempts: row.attempts,
    maxAttempts: row.maxAttempts,
    runAt: iso(row.runAt),
    lockedBy: row.lockedBy,
    createdAt: iso(row.createdAt),
    finishedAt: isoOrNull(row.finishedAt),
    lastError: row.lastError === null ? null : truncate(row.lastError),
    payloadPreview: previewOf(row.payload),
  };
}

export function toDetail(row: JobRow) {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    attempts: row.attempts,
    maxAttempts: row.maxAttempts,
    runAt: iso(row.runAt),
    lockedBy: row.lockedBy,
    lockedUntil: isoOrNull(row.lockedUntil),
    dedupeKey: row.dedupeKey,
    createdAt: iso(row.createdAt),
    finishedAt: isoOrNull(row.finishedAt),
    lastError: row.lastError,
    payload: row.payload,
  };
}

// ---- cursor -------------------------------------------------------------------------------

/** Opaque to callers: where the previous page ended, in the order the list is sorted. */
export function encodeCursor(row: Pick<JobRow, 'createdAt' | 'id'>): string {
  return Buffer.from(JSON.stringify([row.createdAt.getTime(), row.id])).toString('base64url');
}

export function decodeCursor(cursor: string): { createdAt: Date; id: string } | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [ms, id] = parsed;
    if (typeof ms !== 'number' || !Number.isFinite(ms) || typeof id !== 'string') return null;
    const createdAt = new Date(ms);
    if (Number.isNaN(createdAt.getTime()) || id.length === 0 || id.length > 36) return null;
    return { createdAt, id };
  } catch {
    return null;
  }
}

/** `%`, `_` and the escape character mean themselves in a name prefix. */
const escapeLike = (text: string): string => text.replace(/[\\%_]/g, m => `\\${m}`);

// ---- reads --------------------------------------------------------------------------------

export async function queueStats(db: Db) {
  const [byStatus, oldest, failed, now] = await Promise.all([
    db.select({ status: jobs.status, n: count() }).from(jobs).groupBy(jobs.status),
    // Only jobs that are already due: one scheduled for next week is not waiting.
    db
      .select({ runAt: jobs.runAt })
      .from(jobs)
      .where(and(eq(jobs.status, 'pending'), sql`${jobs.runAt} <= ${dbNow}`))
      .orderBy(jobs.runAt)
      .limit(1),
    db
      .select({ name: jobs.name, n: count() })
      .from(jobs)
      .where(eq(jobs.status, 'failed'))
      .groupBy(jobs.name)
      .orderBy(desc(count()), jobs.name)
      .limit(50),
    dbTime(db),
  ]);
  const counts = { pending: 0, active: 0, done: 0, failed: 0 };
  for (const row of byStatus) counts[row.status] = Number(row.n);
  const first = oldest[0];
  return {
    counts,
    oldestPendingAgeMs: first ? Math.max(0, now.getTime() - first.runAt.getTime()) : null,
    failedByName: failed.map(row => ({ name: row.name, count: Number(row.n) })),
  };
}

/** Newest first. Keyset pagination on (createdAt, id): a page never shifts when jobs arrive. */
export async function listJobs(db: Db, input: ListJobsInput) {
  const where = [];
  if (input.status) where.push(eq(jobs.status, input.status));
  if (input.name) where.push(like(jobs.name, `${escapeLike(input.name.toLowerCase())}%`));
  if (input.cursor !== undefined) {
    const at = decodeCursor(input.cursor);
    if (!at) return null;
    where.push(
      or(
        lt(jobs.createdAt, at.createdAt),
        and(eq(jobs.createdAt, at.createdAt), lt(jobs.id, at.id))
      )
    );
  }
  // One extra row says whether another page exists without a second query.
  const rows = await db
    .select()
    .from(jobs)
    .where(and(...where))
    .orderBy(desc(jobs.createdAt), desc(jobs.id))
    .limit(input.limit + 1);
  const page = rows.slice(0, input.limit);
  const last = page[page.length - 1];
  return {
    jobs: page.map(toSummary),
    nextCursor: rows.length > input.limit && last ? encodeCursor(last) : null,
  };
}

async function find(db: Db, id: string): Promise<JobRow | undefined> {
  return (await db.select().from(jobs).where(eq(jobs.id, id)).limit(1))[0];
}

export async function getJob(db: Db, id: string) {
  const row = await find(db, id);
  if (!row) throw notFound('No such job');
  return toDetail(row);
}

// ---- writes -------------------------------------------------------------------------------

const write = <T>(db: Db, fn: Parameters<typeof retryTransaction<T>>[1]) =>
  retryTransaction(db, fn, { retries: 5 });

/** A failed job goes back to pending, with its attempts reset, to run as soon as a worker is free. */
export async function retryJob(db: Db, id: string) {
  const result = await write(db, tx =>
    tx
      .update(jobs)
      .set({
        status: 'pending',
        attempts: 0,
        runAt: dbNow as unknown as Date,
        lockedUntil: null,
        lockedBy: null,
        finishedAt: null,
      })
      .where(and(eq(jobs.id, id), eq(jobs.status, 'failed')))
  );
  if (affectedRows(result) === 0) {
    const row = await find(db, id);
    if (!row) throw notFound('No such job');
    throw conflict(`Only a failed job can be retried; this one is ${row.status}`, {
      code: 'job_not_failed',
    });
  }
  const row = await find(db, id);
  if (!row) throw notFound('No such job');
  return toDetail(row);
}

/** Never an active job: a worker is running it, and its result would have nowhere to go. */
export async function deleteJob(db: Db, id: string): Promise<void> {
  const result = await write(db, tx =>
    tx.delete(jobs).where(and(eq(jobs.id, id), inArray(jobs.status, ['failed', 'done', 'pending'])))
  );
  if (affectedRows(result) > 0) return;
  const row = await find(db, id);
  if (!row) throw notFound('No such job');
  throw conflict('An active job is being run by a worker and cannot be deleted', {
    code: 'job_active',
  });
}
