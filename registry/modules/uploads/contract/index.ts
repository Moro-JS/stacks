import { z } from 'zod';
import { defineContract } from '@morojs/client/contract';

export const SubjectKind = z.enum(['org', 'user']);

export const UploadedFile = z.object({
  id: z.string(),
  /** The name to show, already sanitized: no path, no control characters. */
  name: z.string(),
  contentType: z.string(),
  /** Bytes. */
  size: z.number().int(),
  /** SHA-256 of the bytes, lower-case hex. */
  checksum: z.string(),
  /** Whose file it is: the organization when tenancy is installed, otherwise the user. */
  ownerKind: SubjectKind,
  /** The user who uploaded it. */
  uploadedBy: z.string(),
  createdAt: z.string(),
});

export const FileList = z.object({
  items: z.array(UploadedFile),
  /** Pass it back as `cursor` for the next (older) page; `null` on the last page. */
  nextCursor: z.string().nullable(),
});

export const DownloadLink = z.object({
  url: z.string(),
  /** When the link stops working. */
  expiresAt: z.string(),
});

/** What the page shows next to the upload control. */
export const UploadLimits = z.object({
  maxFileBytes: z.number().int(),
  /** `'*'` means any type; otherwise MIME types and `type/*` patterns. */
  allowedTypes: z.union([z.literal('*'), z.array(z.string())]),
  /** `null` is unlimited. */
  maxFiles: z.number().int().nullable(),
  maxTotalBytes: z.number().int().nullable(),
  linkTtlSeconds: z.number().int(),
  used: z.object({ files: z.number().int(), bytes: z.number().int() }),
});

export const UploadQuery = z.object({
  /** The file's name, URL-encoded. It is only ever shown; it never decides where bytes go. */
  name: z.string().max(2000).optional(),
  /** The file's MIME type. Defaults to `application/octet-stream`. */
  type: z.string().max(255).optional(),
});

export const ListQuery = z.object({
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export const FileParams = z.object({ id: z.string().min(1).max(64) });

export type UploadedFile = z.infer<typeof UploadedFile>;
export type FileList = z.infer<typeof FileList>;
export type DownloadLink = z.infer<typeof DownloadLink>;
export type UploadLimits = z.infer<typeof UploadLimits>;

/** The route a browser sends the file's bytes to (`PUT`, see `upload`). */
export const UPLOAD_PATH = '/api/uploads/files';

export const contract = defineContract({
  module: 'uploads',
  routes: {
    // The body is the file's raw bytes (any Content-Type; `application/octet-stream` is the
    // safe choice), not JSON, so a browser or script sends it with `fetch(url, { method: 'PUT',
    // body: file })` or an XMLHttpRequest rather than through the typed client. The name and MIME
    // type travel in the query. 400 `empty_file`, `invalid_type`; 413 `file_too_large`;
    // 415 `type_not_allowed`, `content_mismatch`; 409 `quota_files`, `quota_bytes`.
    upload: {
      method: 'PUT',
      path: '/files',
      query: UploadQuery,
      response: UploadedFile,
      permission: 'file:write',
    },
    // Newest first.
    list: {
      method: 'GET',
      path: '/files',
      query: ListQuery,
      response: FileList,
      permission: 'file:read',
    },
    // 404 `not_found` for a file that does not exist or belongs to someone else.
    get: {
      method: 'GET',
      path: '/files/:id',
      params: FileParams,
      response: UploadedFile,
      permission: 'file:read',
    },
    // A time-limited link that downloads the file without a session.
    link: {
      method: 'POST',
      path: '/files/:id/link',
      params: FileParams,
      response: DownloadLink,
      permission: 'file:read',
    },
    remove: {
      method: 'DELETE',
      path: '/files/:id',
      params: FileParams,
      response: z.object({ id: z.string() }),
      permission: 'file:delete',
    },
    limits: {
      method: 'GET',
      path: '/limits',
      response: UploadLimits,
      permission: 'file:read',
    },
  },
  events: {
    'uploads.file.created': z.object({
      fileId: z.string(),
      ownerKind: SubjectKind,
      ownerId: z.string(),
      uploadedBy: z.string(),
      name: z.string(),
      contentType: z.string(),
      size: z.number().int(),
    }),
    'uploads.file.deleted': z.object({
      fileId: z.string(),
      ownerKind: SubjectKind,
      ownerId: z.string(),
      uploadedBy: z.string(),
      name: z.string(),
      size: z.number().int(),
    }),
  },
});
