// The module's options: what an app sets under `modules.uploads` in stack.config.ts. Every field
// has a default, so installing the module needs no configuration.
import { z } from 'zod';

/** The longest a download link can live: both storage providers cap links at seven days. */
export const MAX_LINK_TTL_SECONDS = 7 * 24 * 60 * 60;

/** What can be uploaded when the app sets no `allowedTypes`: images, PDF, plain text, office documents. */
export const DEFAULT_ALLOWED_TYPES: readonly string[] = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/pdf',
  'text/plain',
  'text/csv',
  'application/msword',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.oasis.opendocument.presentation',
];

const TOKEN = '[a-z0-9][a-z0-9!#$&^_.+-]*';
const TYPE_PATTERN = new RegExp(`^${TOKEN}/(${TOKEN}|\\*)$`);

export const optionsSchema = z
  .object({
    /** The largest file, in bytes. The server's own body limit (`bodySizeLimit`) must be at least this. */
    maxFileBytes: z
      .number()
      .int()
      .min(1)
      .max(Number.MAX_SAFE_INTEGER)
      .default(10 * 1024 * 1024),
    /**
     * Which MIME types may be uploaded: a list of exact types (`application/pdf`) and
     * `type/*` patterns (`image/*`). The string `'*'` allows any type. An empty list allows
     * nothing, which turns uploading off.
     */
    allowedTypes: z
      .union([
        z.literal('*'),
        z.array(
          z
            .string()
            .trim()
            .toLowerCase()
            .regex(
              TYPE_PATTERN,
              'must be a MIME type such as "application/pdf" or a pattern such as "image/*" (use "*" alone for any type)'
            )
        ),
      ])
      .default(() => [...DEFAULT_ALLOWED_TYPES]),
    /** The most files one owner (the organization with tenancy, else the user) may hold; `null` is unlimited. */
    maxFilesPerOwner: z.number().int().min(1).nullable().default(null),
    /** The most bytes one owner may hold in total; `null` is unlimited. */
    maxTotalBytesPerOwner: z.number().int().min(1).nullable().default(null),
    /** How long a download link works. At most seven days, the longest both storage providers allow. */
    linkTtlSeconds: z.number().int().min(1).max(MAX_LINK_TTL_SECONDS).default(300),
    /** Check the first bytes of a file against its declared type and refuse a mismatch. */
    sniffContentType: z.boolean().default(true),
  })
  .prefault({});

export type UploadsOptions = z.output<typeof optionsSchema>;

/** Whether `type` (already normalized) is allowed by the option. */
export function isTypeAllowed(type: string, allowed: UploadsOptions['allowedTypes']): boolean {
  if (allowed === '*') return true;
  return allowed.some(entry =>
    entry.endsWith('/*') ? type.startsWith(entry.slice(0, -1)) : entry === type
  );
}
