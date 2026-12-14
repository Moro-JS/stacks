// Maps an api failure to a message key, so every message a person reads comes from the catalog.
const CODES = new Set([
  'file_too_large',
  'type_not_allowed',
  'content_mismatch',
  'quota_files',
  'quota_bytes',
  'empty_file',
  'invalid_type',
  'forbidden',
  'unauthenticated',
  'not_found',
  'network_error',
]);

export function errorKey(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof code === 'string' && CODES.has(code)) return `uploads.error.${code}`;
  // The server's own body limit answers 413 without the usual envelope.
  if (status === 413) return 'uploads.error.file_too_large';
  if (status === 0) return 'uploads.error.network_error';
  return 'uploads.error.generic';
}
