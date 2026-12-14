import { isAbsolute, resolve, sep } from 'node:path';

const MAX_KEY_LENGTH = 1024;

/**
 * Checks a storage key before it is turned into a path. Keys are `/`-separated names; anything
 * that could point outside the storage folder is refused here, before the disk is touched.
 */
export function assertValidKey(key: unknown): asserts key is string {
  const fail = (why: string): never => {
    throw new Error(`storage-local: invalid key (${why})`);
  };
  if (typeof key !== 'string') return fail('must be a string');
  if (key === '') return fail('empty');
  if (key.length > MAX_KEY_LENGTH) return fail(`longer than ${MAX_KEY_LENGTH} characters`);
  if (key.includes('\0')) return fail('contains a NUL character');
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(key)) return fail('contains a control character');
  if (key.includes('\\')) return fail('contains a backslash');
  if (key.startsWith('/') || isAbsolute(key) || /^[a-zA-Z]:/.test(key)) {
    return fail('must be relative, not an absolute path');
  }
  for (const segment of key.split('/')) {
    if (segment === '') return fail('has an empty segment');
    if (segment === '.' || segment === '..') return fail('has a "." or ".." segment');
  }
}

/** The path for a key under `root`, which must already be absolute. Throws if it would escape. */
export function pathFor(root: string, key: string): string {
  assertValidKey(key);
  const full = resolve(root, ...key.split('/'));
  if (!full.startsWith(root + sep))
    throw new Error('storage-local: invalid key (outside the folder)');
  return full;
}
