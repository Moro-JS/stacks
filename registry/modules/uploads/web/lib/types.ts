// What the page says about the accepted file types, and the quick check done before sending a
// file. The server checks again; this only saves a round trip and gives a clearer message.
import type { UploadLimits } from '@modules/uploads-contract';

type Allowed = UploadLimits['allowedTypes'];

/** Short names for the types people usually mean; anything else is shown as its MIME type. */
const LABELS: Record<string, string> = {
  'image/png': 'PNG',
  'image/jpeg': 'JPEG',
  'image/gif': 'GIF',
  'image/webp': 'WebP',
  'application/pdf': 'PDF',
  'text/plain': 'text',
  'text/csv': 'CSV',
  'application/msword': 'Word',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'Word',
  'application/vnd.ms-excel': 'Excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'Excel',
  'application/vnd.ms-powerpoint': 'PowerPoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'PowerPoint',
  'application/vnd.oasis.opendocument.text': 'OpenDocument text',
  'application/vnd.oasis.opendocument.spreadsheet': 'OpenDocument spreadsheet',
  'application/vnd.oasis.opendocument.presentation': 'OpenDocument presentation',
};

/** The labels of the accepted types without repeats, in the order they were listed. */
export function typeLabels(allowed: Allowed, family: (name: string) => string): string[] {
  if (allowed === '*') return [];
  const seen = new Set<string>();
  for (const entry of allowed) {
    seen.add(entry.endsWith('/*') ? family(entry.slice(0, -2)) : (LABELS[entry] ?? entry));
  }
  return [...seen];
}

export function isTypeAllowed(type: string, allowed: Allowed): boolean {
  if (allowed === '*') return true;
  const base = type.split(';')[0]!.trim().toLowerCase();
  return allowed.some(entry =>
    entry.endsWith('/*') ? base.startsWith(entry.slice(0, -1)) : entry === base
  );
}
