// Content hashes and payload integrity. Line endings are normalized first so a module hashes the
// same on every platform and after a git checkout with autocrlf.
import { createHash } from 'node:crypto';
import type { Manifest } from '../kit/manifest.js';

export function hashContent(content: string): string {
  const normalized = content.replace(/\r\n/g, '\n');
  return `sha256-${createHash('sha256').update(normalized, 'utf8').digest('base64')}`;
}

/** JSON with every object's keys sorted, so equal values always serialize to equal text. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = sortKeys(v);
    }
    return out;
  }
  return value;
}

/** One hash over the manifest and every file's path and hash; the order of `files` does not matter. */
export function payloadIntegrity(
  manifest: Manifest,
  files: readonly { path: string; sha256: string }[]
): string {
  const entries = files
    .map(f => [f.path, f.sha256] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return hashContent(canonicalJson({ manifest, files: entries }));
}
