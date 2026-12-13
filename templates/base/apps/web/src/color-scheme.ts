export type Scheme = 'system' | 'light' | 'dark';

export const SCHEMES: readonly Scheme[] = ['system', 'light', 'dark'];

/** The cookie the root layout reads, so the server can put the choice on <html> before first paint. */
export const SCHEME_COOKIE = 'scheme';

export function parseScheme(value: string | undefined): Scheme {
  return value === 'light' || value === 'dark' ? value : 'system';
}
