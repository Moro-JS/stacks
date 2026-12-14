// A `Content-Disposition` header value for a download, safe whatever the file name holds.

/** The longest name that reaches a header; anything past it is cut. */
const MAX_NAME_LENGTH = 200;

/**
 * Makes a name safe to put in a header: no line breaks or other control characters, no quotes,
 * backslashes or path separators, no surrounding spaces or dots-only name. Falls back to
 * `download` when nothing usable is left.
 */
export function sanitizeDownloadName(name: string): string {
  const cleaned = Array.from(name)
    // eslint-disable-next-line no-control-regex
    .map(ch => (/[\x00-\x1f\x7f"\\/]/.test(ch) ? '_' : ch))
    .join('')
    .trim()
    .slice(0, MAX_NAME_LENGTH)
    .trim();
  return cleaned === '' || /^\.+$/.test(cleaned) ? 'download' : cleaned;
}

/**
 * `attachment; filename="<ascii fallback>"; filename*=UTF-8''<percent-encoded>`: the plain
 * `filename` for old clients (anything outside printable ASCII becomes `_`) and the RFC 5987
 * `filename*` for the exact name.
 */
export function contentDisposition(disposition: 'attachment' | 'inline', name: string): string {
  const safe = sanitizeDownloadName(name);
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_').replace(/%/g, '_');
  const encoded = encodeURIComponent(safe).replace(
    /['()*]/g,
    c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
