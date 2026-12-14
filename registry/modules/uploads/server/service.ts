// The database half of uploads. Nothing here touches storage or HTTP: the module's routes decide
// the order of the two, and every function here is one short transaction.
//
// A file's life is three states, so a row always points at an object that may still exist and
// nothing in storage can become unreachable:
//   reserve   inserts the row as `pending` (quota checked under a lock), then the bytes are stored
//   finalize  marks it `ready` once they are
//   begin-delete marks it `deleting` (hidden at once), the object is removed, then `removeRow`
//             deletes the row. If the storage call fails the row stays `deleting` for a retry or
//             the sweep; if the process dies after `reserve` the sweep drops the `pending` row.
import { newId } from '@morojs/stacks/kit';
import {
  affectedRows,
  and,
  desc,
  eq,
  insertIfAbsent,
  insertReturning,
  lt,
  or,
  retryTransaction,
  type Db,
  type DbOrTx,
  type Tx,
} from '@stack/db';
import { files, usage } from '@stack/db/schema/uploads';

export type StoredFile = typeof files.$inferSelect;
export type SubjectKind = 'org' | 'user';
export interface Subject {
  kind: SubjectKind;
  id: string;
}

export type UploadsErrorCode = 'QUOTA_FILES' | 'QUOTA_BYTES' | 'NOT_FOUND';

export class UploadsError extends Error {
  constructor(
    readonly code: UploadsErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'UploadsError';
  }
}

/** Runs inside the write's own transaction, so an event it emits exists exactly when the write does. */
export type InTx<T> = (tx: Tx, result: T) => Promise<unknown>;

export interface Quotas {
  maxFiles: number | null;
  maxBytes: number | null;
}

const ownedBy = (subject: Subject) =>
  and(eq(files.subjectKind, subject.kind), eq(files.subjectId, subject.id));

const usageOf = (subject: Subject) =>
  and(eq(usage.subjectKind, subject.kind), eq(usage.subjectId, subject.id));

/** Takes the owner's usage row (creating it first), which serializes everything that changes its holdings. */
async function lockUsage(tx: Tx, subject: Subject) {
  const rows = await tx.select().from(usage).where(usageOf(subject)).for('update').limit(1);
  const row = rows[0];
  if (!row) throw new Error('uploads: usage row missing after it was created');
  return row;
}

async function ensureUsage(db: DbOrTx, subject: Subject): Promise<void> {
  await insertIfAbsent(db, usage, {
    id: newId(),
    subjectKind: subject.kind,
    subjectId: subject.id,
    fileCount: 0,
    totalBytes: 0,
  });
}

// ---- reading -------------------------------------------------------------------------------------

export async function getFile(
  db: DbOrTx,
  subject: Subject,
  id: string
): Promise<StoredFile | null> {
  const rows = await db
    .select()
    .from(files)
    .where(and(eq(files.id, id), ownedBy(subject), eq(files.status, 'ready')))
    .limit(1);
  return rows[0] ?? null;
}

export function encodeCursor(file: Pick<StoredFile, 'createdAt' | 'id'>): string {
  return Buffer.from(`${file.createdAt.getTime()}:${file.id}`).toString('base64url');
}

function decodeCursor(cursor: string): { at: Date; id: string } | null {
  const text = Buffer.from(cursor, 'base64url').toString('utf8');
  const match = /^(\d{1,15}):([A-Za-z0-9_-]{1,64})$/.exec(text);
  if (!match) return null;
  const at = new Date(Number(match[1]));
  return Number.isNaN(at.getTime()) ? null : { at, id: match[2]! };
}

export const isValidCursor = (cursor: string): boolean => decodeCursor(cursor) !== null;

/** Newest first; `nextCursor` is set when there are older files. Throws on a cursor it did not issue. */
export async function listFiles(
  db: DbOrTx,
  subject: Subject,
  options: { limit: number; cursor?: string }
): Promise<{ items: StoredFile[]; nextCursor: string | null }> {
  const parsed = options.cursor === undefined ? null : decodeCursor(options.cursor);
  if (options.cursor !== undefined && !parsed) throw new Error('uploads: invalid cursor');
  const after = parsed
    ? or(
        lt(files.createdAt, parsed.at),
        and(eq(files.createdAt, parsed.at), lt(files.id, parsed.id))
      )
    : undefined;
  const rows = await db
    .select()
    .from(files)
    .where(and(ownedBy(subject), eq(files.status, 'ready'), after))
    .orderBy(desc(files.createdAt), desc(files.id))
    .limit(options.limit + 1);
  const items = rows.slice(0, options.limit);
  return {
    items,
    nextCursor: rows.length > options.limit ? encodeCursor(items[items.length - 1]!) : null,
  };
}

export async function getUsage(
  db: DbOrTx,
  subject: Subject
): Promise<{ files: number; bytes: number }> {
  const rows = await db.select().from(usage).where(usageOf(subject)).limit(1);
  return { files: rows[0]?.fileCount ?? 0, bytes: rows[0]?.totalBytes ?? 0 };
}

// ---- writing -------------------------------------------------------------------------------------

export interface NewFile {
  id: string;
  storageKey: string;
  ownerId: string;
  name: string;
  contentType: string;
  size: number;
  checksum: string;
}

/**
 * Adds the file as `pending` and counts it against the owner, or throws `QUOTA_FILES` /
 * `QUOTA_BYTES` and changes nothing. The quota check and the insert are one decision under the
 * owner's usage lock, so concurrent uploads cannot both take the last slot.
 */
export async function reserve(
  db: Db,
  subject: Subject,
  file: NewFile,
  quotas: Quotas
): Promise<StoredFile> {
  await ensureUsage(db, subject);
  return retryTransaction(db, async tx => {
    const held = await lockUsage(tx, subject);
    if (quotas.maxFiles !== null && held.fileCount + 1 > quotas.maxFiles) {
      throw new UploadsError('QUOTA_FILES', `The limit of ${quotas.maxFiles} files is reached`);
    }
    if (quotas.maxBytes !== null && held.totalBytes + file.size > quotas.maxBytes) {
      throw new UploadsError('QUOTA_BYTES', 'The storage limit is reached');
    }
    const row = await insertReturning(tx, files, {
      ...file,
      subjectKind: subject.kind,
      subjectId: subject.id,
      status: 'pending',
    });
    await tx
      .update(usage)
      .set({ fileCount: held.fileCount + 1, totalBytes: held.totalBytes + file.size })
      .where(eq(usage.id, held.id));
    return row;
  });
}

/** Makes a stored file visible. Returns null when the row is no longer `pending` (the sweep took it). */
export async function finalize(
  db: Db,
  id: string,
  inTx?: InTx<StoredFile>
): Promise<StoredFile | null> {
  return retryTransaction(db, async tx => {
    const result = await tx
      .update(files)
      .set({ status: 'ready' })
      .where(and(eq(files.id, id), eq(files.status, 'pending')));
    if (affectedRows(result) === 0) return null;
    const row = (await tx.select().from(files).where(eq(files.id, id)).limit(1))[0];
    if (!row) return null;
    await inTx?.(tx, row);
    return row;
  });
}

/**
 * Takes a file out of sight so it can be removed from storage. A file already `deleting` is
 * returned again (a retry after a failed storage delete); a `pending` or absent one is not found.
 */
export async function beginDelete(db: Db, subject: Subject, id: string): Promise<StoredFile> {
  return retryTransaction(db, async tx => {
    const rows = await tx
      .select()
      .from(files)
      .where(and(eq(files.id, id), ownedBy(subject)))
      .for('update')
      .limit(1);
    const row = rows[0];
    if (!row || row.status === 'pending') {
      throw new UploadsError('NOT_FOUND', 'File not found');
    }
    if (row.status === 'ready') {
      await tx.update(files).set({ status: 'deleting' }).where(eq(files.id, id));
    }
    return row;
  });
}

/**
 * Removes the row and gives its bytes back to the owner. Safe to call twice: only the call that
 * removes the row changes the count and runs `inTx`. Returns whether this call removed it.
 */
export async function removeRow(
  db: Db,
  file: StoredFile,
  inTx?: InTx<StoredFile>
): Promise<boolean> {
  const subject: Subject = { kind: file.subjectKind, id: file.subjectId };
  return retryTransaction(db, async tx => {
    // The usage row is locked first, as in `reserve`, so the two never wait on each other.
    await ensureUsage(tx, subject);
    const held = await lockUsage(tx, subject);
    const result = await tx.delete(files).where(eq(files.id, file.id));
    if (affectedRows(result) === 0) return false;
    await tx
      .update(usage)
      .set({
        fileCount: Math.max(0, held.fileCount - 1),
        totalBytes: Math.max(0, held.totalBytes - file.size),
      })
      .where(eq(usage.id, held.id));
    await inTx?.(tx, file);
    return true;
  });
}

/** Rows a process left half done: `pending` for over `pendingMs`, `deleting` for over `deletingMs`. */
export async function findStale(
  db: DbOrTx,
  now: Date,
  options: { pendingMs: number; deletingMs: number; limit: number }
): Promise<StoredFile[]> {
  return db
    .select()
    .from(files)
    .where(
      or(
        and(
          eq(files.status, 'pending'),
          lt(files.updatedAt, new Date(now.getTime() - options.pendingMs))
        ),
        and(
          eq(files.status, 'deleting'),
          lt(files.updatedAt, new Date(now.getTime() - options.deletingMs))
        )
      )
    )
    .limit(options.limit);
}
