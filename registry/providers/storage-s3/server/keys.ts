const MAX_KEY_LENGTH = 1024;

/**
 * Checks a storage key. Keys are `/`-separated names; the same rules as every other storage
 * provider so a module's keys are portable between them.
 */
export function assertValidKey(key: unknown): asserts key is string {
  const fail = (why: string): never => {
    throw new Error(`storage-s3: invalid key (${why})`);
  };
  if (typeof key !== 'string') return fail('must be a string');
  if (key === '') return fail('empty');
  if (key.length > MAX_KEY_LENGTH) return fail(`longer than ${MAX_KEY_LENGTH} characters`);
  if (key.includes('\0')) return fail('contains a NUL character');
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(key)) return fail('contains a control character');
  if (key.includes('\\')) return fail('contains a backslash');
  if (key.startsWith('/') || /^[a-zA-Z]:/.test(key)) return fail('must be relative');
  for (const segment of key.split('/')) {
    if (segment === '') return fail('has an empty segment');
    if (segment === '.' || segment === '..') return fail('has a "." or ".." segment');
  }
}
