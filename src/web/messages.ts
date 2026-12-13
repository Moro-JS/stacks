import type { Messages, Translate } from './types.js';

export interface TranslateOptions {
  /** Called once per call with a key the catalog does not have; the shell warns in development. */
  onMissing?: (key: string) => void;
}

/** `t(key, values?)`: the text for `key` with `{name}` replaced from `values`; a missing key is the key. */
export function createT(messages: Messages, options: TranslateOptions = {}): Translate {
  return (key, values) => {
    const text = Object.hasOwn(messages, key) ? messages[key] : undefined;
    if (text === undefined) {
      options.onMissing?.(key);
      return key;
    }
    if (!values) return text;
    return text.replace(/\{(\w+)\}/g, (whole, name: string) =>
      Object.hasOwn(values, name) ? String(values[name]) : whole
    );
  };
}

function parseAcceptLanguage(header: string): string[] {
  return header
    .split(',')
    .map((part, index) => {
      const [tag, ...params] = part.trim().split(';');
      const q = params.map(p => /^\s*q\s*=\s*([\d.]+)\s*$/.exec(p)?.[1]).find(Boolean);
      return { tag: tag.trim(), q: q === undefined ? 1 : Number(q), index };
    })
    .filter(e => e.tag !== '' && e.tag !== '*' && Number.isFinite(e.q) && e.q > 0)
    .sort((a, b) => b.q - a.q || a.index - b.index)
    .map(e => e.tag);
}

function readLocaleCookie(cookie: string): string | undefined {
  // The value alone ("fr") or a whole Cookie header ("a=1; locale=fr").
  if (!cookie.includes('=')) return cookie.trim() || undefined;
  for (const pair of cookie.split(';')) {
    const eq = pair.indexOf('=');
    if (eq > 0 && pair.slice(0, eq).trim() === 'locale') {
      try {
        return decodeURIComponent(pair.slice(eq + 1).trim()) || undefined;
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function match(wanted: string, supported: readonly string[]): string | undefined {
  const lower = wanted.toLowerCase();
  const exact = supported.find(s => s.toLowerCase() === lower);
  if (exact) return exact;
  // "en-GB" is served by "en", and "en" by the first "en-*" the project supports.
  const language = lower.split('-')[0];
  return (
    supported.find(s => s.toLowerCase() === language) ??
    supported.find(s => s.toLowerCase().split('-')[0] === language)
  );
}

export interface ResolveLocaleInput {
  /** The `locale` cookie's value, or the whole Cookie header. */
  cookie?: string | null;
  acceptLanguage?: string | null;
  supported: readonly string[];
}

/** The `locale` cookie, then the best `Accept-Language` match, then `en` (or the first supported). */
export function resolveLocale(input: ResolveLocaleInput): string {
  const { supported } = input;
  const fallback = match('en', supported) ?? supported[0] ?? 'en';
  const fromCookie = input.cookie ? readLocaleCookie(input.cookie) : undefined;
  if (fromCookie) {
    const hit = match(fromCookie, supported);
    if (hit) return hit;
  }
  if (input.acceptLanguage) {
    for (const tag of parseAcceptLanguage(input.acceptLanguage)) {
      const hit = match(tag, supported);
      if (hit) return hit;
    }
  }
  return fallback;
}
