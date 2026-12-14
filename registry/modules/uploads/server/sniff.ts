// Checks the first bytes of an upload against the type the client declared. It recognizes the
// formats whose first bytes identify them without a library; for anything else (a custom type,
// octet-stream) it has no opinion and lets the file through.

const startsWith = (bytes: Uint8Array, signature: readonly number[], offset = 0): boolean =>
  bytes.length >= offset + signature.length && signature.every((b, i) => bytes[offset + i] === b);

const ascii = (bytes: Uint8Array, text: string, offset = 0): boolean =>
  startsWith(
    bytes,
    Array.from(text, c => c.charCodeAt(0)),
    offset
  );

type Format = 'png' | 'jpeg' | 'gif' | 'webp' | 'pdf' | 'zip' | 'ole' | 'gzip' | 'elf';

/** The binary format the bytes start like, or `null` when they match none this module knows. */
function detect(bytes: Uint8Array): Format | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'jpeg';
  if (ascii(bytes, 'GIF87a') || ascii(bytes, 'GIF89a')) return 'gif';
  if (ascii(bytes, 'RIFF') && ascii(bytes, 'WEBP', 8)) return 'webp';
  if (ascii(bytes, '%PDF-')) return 'pdf';
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04]) || startsWith(bytes, [0x50, 0x4b, 0x05, 0x06])) {
    return 'zip';
  }
  if (startsWith(bytes, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return 'ole';
  if (startsWith(bytes, [0x1f, 0x8b])) return 'gzip';
  if (startsWith(bytes, [0x7f, 0x45, 0x4c, 0x46])) return 'elf';
  return null;
}

/** Which format each declared type must start like. Types not listed are checked as text or not at all. */
const EXPECTED: Record<string, Format> = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'application/gzip': 'gzip',
  'application/msword': 'ole',
  'application/vnd.ms-excel': 'ole',
  'application/vnd.ms-powerpoint': 'ole',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'zip',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'zip',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'zip',
  'application/vnd.oasis.opendocument.text': 'zip',
  'application/vnd.oasis.opendocument.spreadsheet': 'zip',
  'application/vnd.oasis.opendocument.presentation': 'zip',
};

const TEXT_TYPES = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/x-yaml',
  'application/yaml',
]);

const isTextType = (type: string): boolean =>
  type.startsWith('text/') ||
  TEXT_TYPES.has(type) ||
  type.endsWith('+json') ||
  type.endsWith('+xml');

/** How many leading bytes are looked at; `sniff` never needs more. */
export const SNIFF_BYTES = 8192;

/**
 * Whether `bytes` are plausible for the declared `type`:
 * - a type with a known signature must start with it (a PNG that is really a script is refused);
 * - a text type must hold no binary signature and no NUL byte in the first bytes;
 * - any other type passes, because nothing can be said about it.
 */
export function matchesDeclaredType(type: string, bytes: Uint8Array): boolean {
  const head = bytes.subarray(0, SNIFF_BYTES);
  const expected = EXPECTED[type];
  if (expected) return detect(head) === expected;
  if (isTextType(type)) {
    if (detect(head) !== null) return false;
    return !head.includes(0);
  }
  return true;
}
