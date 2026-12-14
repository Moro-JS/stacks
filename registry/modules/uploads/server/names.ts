// File names and MIME types as they arrive from a client. A name is only ever displayed (and put
// in a Content-Disposition by whoever serves the file); it never decides where bytes are stored.

export const MAX_NAME_LENGTH = 200;
const FALLBACK_NAME = 'file';
const MAX_EXTENSION_LENGTH = 16;

// Control characters, line and paragraph separators, bidirectional overrides and isolates (which
// can make "evil.exe" read as "exe.live"), zero-width characters and the byte order mark.
// eslint-disable-next-line no-control-regex
const INVISIBLE =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/gu;
// Characters that mean something in a path, a header value or a shell on some platform.
const UNSAFE = /[/\\:*?"<>|]/g;

/**
 * Turns whatever a client sent into a name that is safe to show and to place in a
 * `Content-Disposition` header: no directories, no control or invisible characters, no quotes,
 * no leading dots, at most 200 characters with the extension kept, never empty.
 */
export function sanitizeFileName(raw: unknown): string {
  if (typeof raw !== 'string') return FALLBACK_NAME;
  let name = raw.normalize('NFC');
  // A path becomes its last segment (browsers sometimes send "C:\fakepath\a.png").
  name = name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1);
  name = name.replace(INVISIBLE, '').replace(UNSAFE, '_');
  name = name.replace(/\s+/g, ' ').trim();
  // No hidden files, no "." or "..", no trailing dots or spaces (Windows drops them silently).
  name = name
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .trim();
  if (name === '') return FALLBACK_NAME;

  const chars = Array.from(name);
  if (chars.length <= MAX_NAME_LENGTH) return name;
  const dot = name.lastIndexOf('.');
  const extension = dot > 0 ? name.slice(dot) : '';
  const keep =
    extension !== '' && Array.from(extension).length <= MAX_EXTENSION_LENGTH ? extension : '';
  const stem = Array.from(name.slice(0, name.length - keep.length)).slice(
    0,
    MAX_NAME_LENGTH - Array.from(keep).length
  );
  return `${stem.join('').trimEnd()}${keep}` || FALLBACK_NAME;
}

const TOKEN = '[a-z0-9][a-z0-9!#$&^_.+-]*';
const MIME = new RegExp(`^${TOKEN}/${TOKEN}$`);

/**
 * The type part of a Content-Type or `type` value, lower-cased and without parameters, or null
 * when it is not a MIME type. A missing value is `application/octet-stream`.
 */
export function normalizeContentType(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return 'application/octet-stream';
  if (typeof raw !== 'string') return null;
  const base = raw.split(';')[0]!.trim().toLowerCase();
  return base.length <= 127 && MIME.test(base) ? base : null;
}

const EXTENSIONS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'application/msword': '.doc',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/vnd.oasis.opendocument.text': '.odt',
  'application/vnd.oasis.opendocument.spreadsheet': '.ods',
  'application/vnd.oasis.opendocument.presentation': '.odp',
};

/** The storage key for a new file: generated, with an extension from the type (never from the name). */
export function storageKeyFor(id: string, contentType: string): string {
  return `uploads/${id}${EXTENSIONS[contentType] ?? ''}`;
}
