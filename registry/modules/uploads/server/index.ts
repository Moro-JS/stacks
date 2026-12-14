import { createHash } from 'node:crypto';
import {
  HttpError,
  badRequest,
  defineModule,
  newId,
  notFound,
  type RouteHandlers,
  type StackRequest,
  type StorageCapability,
} from '@morojs/stacks/kit';
import type { Tx } from '@stack/db';
import manifest from '../module.json' with { type: 'json' };
import { contract } from '../contract/index.js';
import { normalizeContentType, sanitizeFileName, storageKeyFor } from './names.js';
import { MAX_LINK_TTL_SECONDS, isTypeAllowed, optionsSchema } from './options.js';
import * as svc from './service.js';
import { matchesDeclaredType } from './sniff.js';
import { sweepUnfinished } from './sweep.js';

type Handlers = RouteHandlers<typeof contract>;

const SWEEP_JOB = 'uploads.sweep';
const iso = (d: Date): string => d.toISOString();

const toFile = (f: svc.StoredFile) => ({
  id: f.id,
  name: f.name,
  contentType: f.contentType,
  size: f.size,
  checksum: f.checksum,
  ownerKind: f.subjectKind,
  uploadedBy: f.ownerId,
  createdAt: iso(f.createdAt),
});

const tooLarge = (max: number) =>
  new HttpError(413, 'file_too_large', `The file is larger than the ${max} byte limit`);

function bodyBytes(req: StackRequest): Uint8Array | null {
  // `rawBody` is the exact bytes whatever Content-Type the client used, so a text/plain or JSON
  // file is not decoded and re-encoded on the way in.
  const raw: unknown = req.rawBody;
  if (raw instanceof Uint8Array) return raw;
  const body: unknown = req.body;
  return body instanceof Uint8Array ? body : null;
}

export default defineModule({
  manifest,
  options: optionsSchema,
  setup(ctx) {
    const identity = ctx.use('identity');
    const events = ctx.use('events');
    const storage = ctx.use('storage');
    const tenant = ctx.maybe('tenant');
    const db = ctx.db;
    const opts = ctx.options;
    const quotas: svc.Quotas = {
      maxFiles: opts.maxFilesPerOwner,
      maxBytes: opts.maxTotalBytesPerOwner,
    };

    // ---- whose files ---------------------------------------------------------------------
    // The organization the request is for when tenancy is installed, otherwise the signed-in
    // user. It is never read from the body or query: the permission was granted in this one.
    const subjectOf = (req: StackRequest): svc.Subject =>
      tenant
        ? { kind: 'org', id: tenant.require(req).orgId }
        : { kind: 'user', id: identity.require(req).user.id };

    const emitCreated = (tx: Tx, f: svc.StoredFile) =>
      events.emit(tx, 'uploads.file.created', {
        fileId: f.id,
        ownerKind: f.subjectKind,
        ownerId: f.subjectId,
        uploadedBy: f.ownerId,
        name: f.name,
        contentType: f.contentType,
        size: f.size,
      });
    const emitDeleted = (tx: Tx, f: svc.StoredFile) =>
      events.emit(tx, 'uploads.file.deleted', {
        fileId: f.id,
        ownerKind: f.subjectKind,
        ownerId: f.subjectId,
        uploadedBy: f.ownerId,
        name: f.name,
        size: f.size,
      });

    /**
     * Removes the bytes. Throws when the provider fails. A provider written for kit 1.0 has no
     * `delete`: the bytes stay, and the log names the key.
     */
    async function deleteObject(key: string): Promise<void> {
      if (typeof storage.delete === 'function') {
        await storage.delete(key);
        return;
      }
      ctx.log.warn(
        `The storage provider cannot delete files: "${key}" stays in storage although its record is gone`
      );
    }

    const toHttpError = (error: unknown): unknown => {
      if (!(error instanceof svc.UploadsError)) return error;
      switch (error.code) {
        case 'QUOTA_FILES':
          return new HttpError(409, 'quota_files', error.message);
        case 'QUOTA_BYTES':
          return new HttpError(409, 'quota_bytes', error.message);
        case 'NOT_FOUND':
          return notFound(error.message);
      }
    };

    // ---- routes --------------------------------------------------------------------------

    const handlers: Handlers = {
      async upload({ req, query }) {
        const subject = subjectOf(req);
        const ownerId = identity.require(req).user.id;

        // The declared type: the `type` query value, else the request's Content-Type.
        const declared = normalizeContentType(
          query.type ?? (req.headers['content-type'] as string | undefined)
        );
        if (declared === null) throw badRequest('Not a valid MIME type', { code: 'invalid_type' });
        if (!isTypeAllowed(declared, opts.allowedTypes)) {
          throw new HttpError(
            415,
            'type_not_allowed',
            `Files of type ${declared} are not accepted`
          );
        }

        const bytes = bodyBytes(req);
        if (!bytes || bytes.length === 0) {
          throw badRequest('The file is empty', { code: 'empty_file' });
        }
        // The server's body limit stops a larger body before it reaches here; this is the module's
        // own limit, which may be lower.
        if (bytes.length > opts.maxFileBytes) throw tooLarge(opts.maxFileBytes);
        if (opts.sniffContentType && !matchesDeclaredType(declared, bytes)) {
          throw new HttpError(
            415,
            'content_mismatch',
            `The file's contents do not look like ${declared}`
          );
        }

        const id = newId();
        const storageKey = storageKeyFor(id, declared);
        const checksum = createHash('sha256').update(bytes).digest('hex');

        // 1. Reserve: the row and the quota, in one decision. Nothing is in storage yet.
        const pending = await svc
          .reserve(
            db,
            subject,
            {
              id,
              storageKey,
              ownerId,
              name: sanitizeFileName(query.name),
              contentType: declared,
              size: bytes.length,
              checksum,
            },
            quotas
          )
          .catch(error => {
            throw toHttpError(error);
          });

        // 2. Store the bytes. If that fails the reservation is given back.
        try {
          await storage.put(storageKey, bytes, { contentType: declared });
        } catch (error) {
          await svc.removeRow(db, pending).catch(rollbackError => {
            // The sweep removes the leftover `pending` row after an hour.
            ctx.log.error(
              `Could not release the reservation for ${id}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`
            );
          });
          await deleteObject(storageKey).catch(() => undefined);
          throw error;
        }

        // 3. Publish: the row becomes visible and the event is queued in the same transaction.
        const ready = await svc.finalize(db, id, emitCreated);
        if (!ready) {
          // The sweep removed the row while the bytes were being stored (an upload that took over
          // an hour); the bytes it left are removed here.
          await deleteObject(storageKey).catch(() => undefined);
          throw new Error(`Upload ${id} was swept before it finished`);
        }
        return toFile(ready);
      },

      async list({ req, query }) {
        if (query.cursor !== undefined && !svc.isValidCursor(query.cursor)) {
          throw badRequest('Invalid cursor', { code: 'invalid_cursor' });
        }
        const page = await svc.listFiles(db, subjectOf(req), query);
        return { items: page.items.map(toFile), nextCursor: page.nextCursor };
      },

      async get({ req, params }) {
        const found = await svc.getFile(db, subjectOf(req), params.id);
        if (!found) throw notFound('File not found');
        return toFile(found);
      },

      async link({ req, params }) {
        const found = await svc.getFile(db, subjectOf(req), params.id);
        if (!found) throw notFound('File not found');
        const ttl = Math.min(opts.linkTtlSeconds, MAX_LINK_TTL_SECONDS);
        // The stored key is generated, so the link names the download after the file itself.
        const url = await storage.signedUrl(found.storageKey, ttl, { downloadName: found.name });
        return { url, expiresAt: iso(new Date(Date.now() + ttl * 1000)) };
      },

      async remove({ req, params }) {
        // 1. Hide the file and keep the row: it is the only record of where the bytes are.
        const file = await svc.beginDelete(db, subjectOf(req), params.id).catch(error => {
          throw toHttpError(error);
        });
        // 2. Remove the bytes. A failure leaves the row `deleting`: the file is already gone from
        //    every list and link, and this call can simply be repeated (or the sweep finishes it).
        try {
          await deleteObject(file.storageKey);
        } catch (error) {
          ctx.log.error(
            `Could not delete "${file.storageKey}" from storage; the file stays hidden and the delete can be retried: ${error instanceof Error ? error.message : String(error)}`
          );
          throw error;
        }
        // 3. Remove the row, give the bytes back to the owner and tell subscribers.
        await svc.removeRow(db, file, emitDeleted);
        return { id: file.id };
      },

      async limits({ req }) {
        const used = await svc.getUsage(db, subjectOf(req));
        return {
          maxFileBytes: opts.maxFileBytes,
          allowedTypes: opts.allowedTypes === '*' ? '*' : [...opts.allowedTypes],
          maxFiles: opts.maxFilesPerOwner,
          maxTotalBytes: opts.maxTotalBytesPerOwner,
          linkTtlSeconds: opts.linkTtlSeconds,
          used,
        };
      },
    };

    ctx.routes(contract, handlers);

    // ---- background work -----------------------------------------------------------------
    ctx.job(SWEEP_JOB, { every: '10m' }, async () => {
      const removed = await sweepUnfinished({ db, deleteObject, emitDeleted, log: ctx.log });
      if (removed > 0) ctx.log.info(`Swept ${removed} unfinished uploads and deletes`);
    });
  },
});
