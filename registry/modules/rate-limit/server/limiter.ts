// The counting and the decision, free of any server: give it a request and a cache and it says
// whether the request may go on. Counters are fixed windows kept in the shared cache with its
// atomic `increment`, so every replica counts into the same numbers.
import { isIPv6 } from 'node:net';
import type { CacheCapability, KitLogger, StackRequest } from '@morojs/stacks/kit';
import type { RateLimitBy, RateLimitOptions } from './options.js';

export interface Rule {
  /** `default` or `rule<index>`: part of the counter key, so rules never share a counter. */
  id: string;
  methods: readonly string[] | null;
  max: number;
  windowSeconds: number;
  by: RateLimitBy;
}

/** What a request is counted against, and what the counter said. */
export interface Verdict {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Whole seconds until the window ends, at least 1. */
  resetSeconds: number;
}

export interface LimiterDeps {
  cache: Required<Pick<CacheCapability, 'increment'>>;
  options: RateLimitOptions;
  /** The signed-in user's id, when there is one. */
  userId(req: StackRequest): string | null;
  now?: () => number;
}

export const KEY_PREFIX = 'rate-limit:';

/**
 * The client address as one counter key. IPv4-mapped IPv6 is the IPv4 address, and an IPv6
 * address is counted by its /64: one subscriber is handed a whole /64, so counting single
 * addresses would let them pick a new bucket for every request.
 */
export function addressKey(ip: unknown): string {
  if (typeof ip !== 'string' || ip === '') return 'unknown';
  let value = ip.trim().toLowerCase().replace(/%.*$/, '');
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(value);
  if (mapped) return mapped[1]!;
  if (!isIPv6(value)) return value.slice(0, 64);
  // Expand "::" so the first four groups can be taken.
  const tail = value.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) value = value.slice(0, -tail[1]!.length) + '0:0';
  const [head = '', rest] = value.split('::');
  const first = head === '' ? [] : head.split(':');
  const last = rest === undefined || rest === '' ? [] : rest.split(':');
  const groups =
    rest === undefined
      ? first
      : [...first, ...Array(Math.max(0, 8 - first.length - last.length)).fill('0'), ...last];
  return `${groups
    .slice(0, 4)
    .map(g => g.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}

const safeDecode = (path: string): string => {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
};

const underPrefix = (path: string, prefix: string): boolean => {
  const base = prefix.length > 1 ? prefix.replace(/\/+$/, '') : prefix;
  return base === '/' || path === base || path.startsWith(`${base}/`);
};

/** True for a path that says plainly where it goes: nothing a router might read differently. */
const isPlain = (path: string): boolean => {
  if (path.includes('%') || path.includes('\\')) return false;
  const segments = path.split('/').slice(1);
  return segments.every((s, i) =>
    s === '.' || s === '..' ? false : s !== '' || i === segments.length - 1
  );
};

const tighter = (a: Verdict, b: Verdict): boolean =>
  a.allowed !== b.allowed
    ? !a.allowed
    : a.remaining !== b.remaining
      ? a.remaining < b.remaining
      : a.resetSeconds > b.resetSeconds;

export function createLimiter(deps: LimiterDeps) {
  const { cache, options } = deps;
  const now = deps.now ?? Date.now;

  const rules: { path: string; rule: Rule }[] = options.rules.map((r, i) => ({
    path: r.path,
    rule: {
      id: `rule${i}`,
      methods: r.methods ?? null,
      max: r.max,
      windowSeconds: r.windowSeconds,
      by: r.by ?? options.by,
    },
  }));
  const fallback: Rule = {
    id: 'default',
    methods: null,
    max: options.default.max,
    windowSeconds: options.default.windowSeconds,
    by: options.by,
  };

  /** True when the request is never limited. */
  function exempt(req: StackRequest): boolean {
    // A CORS preflight carries no credentials and is answered before the app sees it.
    if (req.method === 'OPTIONS' && req.headers?.['access-control-request-method']) return true;
    const path = pathOf(req);
    // Only a plain path is exempt: `/api/auth/../orders` must not ride on the `/api/auth` prefix.
    if (!isPlain(path)) return false;
    return options.exempt.some(prefix => underPrefix(path, prefix));
  }

  function pathOf(req: StackRequest): string {
    const raw = typeof req.path === 'string' ? req.path : String(req.url ?? '/').split('?')[0]!;
    return raw === '' ? '/' : raw;
  }

  function ruleFor(req: StackRequest): Rule {
    const raw = pathOf(req);
    const decoded = safeDecode(raw);
    const method = String(req.method ?? 'GET').toUpperCase();
    for (const { path, rule } of rules) {
      if (rule.methods && !rule.methods.includes(method)) continue;
      if (underPrefix(raw, path) || underPrefix(decoded, path)) return rule;
    }
    return fallback;
  }

  /** One fixed window: the counter for `subject` in the window `now` falls in. */
  async function count(rule: Rule, kind: 'a' | 'u', subject: string): Promise<Verdict> {
    const windowMs = rule.windowSeconds * 1000;
    const t = now();
    const index = Math.floor(t / windowMs);
    const endsAt = (index + 1) * windowMs;
    const resetSeconds = Math.max(1, Math.ceil((endsAt - t) / 1000));
    // The window number is in the key, so a counter belongs to exactly one window whatever its
    // expiry; the TTL only lets the cache forget it (with a second of slack for clock drift).
    const key = `${KEY_PREFIX}${rule.id}:${kind}:${subject}:${index}`;
    const used = await cache.increment(key, { ttlSeconds: resetSeconds + 1 });
    if (!Number.isSafeInteger(used) || used < 0) {
      throw new TypeError(`cache.increment returned ${String(used)}, not a count`);
    }
    return {
      allowed: used <= rule.max,
      limit: rule.max,
      remaining: Math.max(0, rule.max - used),
      resetSeconds,
    };
  }

  /** `null` when the request is exempt; otherwise the verdict of the most restrictive counter. */
  async function check(req: StackRequest): Promise<Verdict | null> {
    if (exempt(req)) return null;
    const rule = ruleFor(req);
    const address = addressKey(req.ip);
    const user = rule.by === 'address' ? null : deps.userId(req);

    const pending: Promise<Verdict>[] = [];
    if (rule.by !== 'user' || user === null) pending.push(count(rule, 'a', address));
    if (user !== null) pending.push(count(rule, 'u', user));
    const verdicts = await Promise.all(pending);

    // Both counters were advanced; the answer is the one closest to (or past) its limit.
    return verdicts.reduce((worst, v) => (tighter(v, worst) ? v : worst));
  }

  return { check, ruleFor, exempt };
}

/** Warns at most once per interval, so a cache outage does not write a line per request. */
export function createWarnOnce(log: KitLogger, intervalMs: number, now: () => number = Date.now) {
  let last = -Infinity;
  return (message: string): void => {
    const t = now();
    if (t - last < intervalMs) return;
    last = t;
    log.warn(message);
  };
}
