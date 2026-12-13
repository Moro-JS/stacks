/**
 * Where to go after signing in: the `next` query value when it is a path on this site, `/`
 * otherwise. A browser reads `//host` and `/\host` as another origin, so both are refused along
 * with absolute URLs and anything containing a control character.
 */
export function safeNext(value: string | string[] | null | undefined): string {
  const candidate = Array.isArray(value) ? value[0] : value;
  if (typeof candidate !== 'string' || candidate.length === 0 || candidate.length > 2048)
    return '/';
  if (!candidate.startsWith('/') || candidate.startsWith('//')) return '/';
  // eslint-disable-next-line no-control-regex
  if (candidate.includes('\\') || /[\u0000-\u001f\u007f]/.test(candidate)) return '/';
  try {
    // Belt and braces: whatever the parser makes of it must still be this origin.
    if (new URL(candidate, 'http://stack.invalid').origin !== 'http://stack.invalid') return '/';
  } catch {
    return '/';
  }
  return candidate;
}

/** A page's query parameter as one string. */
export function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
