// Appending a module's env keys to `.env`: new keys only, never touching what is already there.
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Manifest } from '../kit/manifest.js';

const needsQuotes = /[\s#"'\\]/;

function keysIn(text: string): Set<string> {
  const keys = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (m) keys.add(m[1]);
  }
  return keys;
}

/** Adds each declared key that `.env` does not have; returns the keys it added. */
export async function mergeEnvKeys(
  root: string,
  manifests: readonly Manifest[],
  /** Values that replace a manifest's default for new keys (the project's own choice). */
  overrides: Readonly<Record<string, string>> = {}
): Promise<string[]> {
  const path = join(root, '.env');
  const existing = existsSync(path) ? await readFile(path, 'utf8') : '';
  const present = keysIn(existing);
  const added: string[] = [];
  const lines: string[] = [];
  for (const manifest of manifests) {
    for (const [key, entry] of Object.entries(manifest.env)) {
      if (present.has(key)) continue;
      present.add(key);
      const value =
        overrides[key] ??
        (entry.generate ? randomBytes(32).toString('hex') : (entry.default ?? ''));
      lines.push(`${key}=${needsQuotes.test(value) ? JSON.stringify(value) : value}`);
      added.push(key);
    }
  }
  if (lines.length === 0) return added;
  const sep = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
  // Secrets live here, so a newly created file is private to the user.
  await writeFile(path, `${existing}${sep}${lines.join('\n')}\n`, { mode: 0o600 });
  return added;
}
