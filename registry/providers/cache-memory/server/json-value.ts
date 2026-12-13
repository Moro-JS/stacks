// The rule both cache providers share: a cached value is JSON. Anything that would come back
// as something else (a Date as a string, a Map as {}) is refused up front, so a module that
// works on one provider works on the other.

function kind(value: unknown): string | null {
  switch (typeof value) {
    case 'undefined':
      return 'undefined';
    case 'function':
      return 'a function';
    case 'symbol':
      return 'a symbol';
    case 'bigint':
      return 'a BigInt';
    case 'number':
      return Number.isFinite(value) ? null : `the number ${value}`;
    case 'object': {
      if (value === null || Array.isArray(value)) return null;
      if (value instanceof Date) return 'a Date (store an ISO string instead)';
      if (value instanceof Map) return 'a Map';
      if (value instanceof Set) return 'a Set';
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        return `an instance of ${proto.constructor?.name ?? 'a class'}`;
      }
      return null;
    }
    default:
      return null;
  }
}

function check(value: unknown, path: string, seen: Set<object>): void {
  const bad = kind(value);
  if (bad) {
    throw new TypeError(
      `cache: cannot store ${bad} at ${path}; cached values must be JSON (plain objects, arrays, strings, finite numbers, booleans, null)`
    );
  }
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) throw new TypeError(`cache: cannot store a circular reference at ${path}`);
  seen.add(value);
  if (Array.isArray(value)) {
    value.forEach((item, i) => check(item, `${path}[${i}]`, seen));
  } else {
    for (const [k, v] of Object.entries(value)) check(v, `${path}.${k}`, seen);
  }
  seen.delete(value);
}

/** The JSON text of a value, or a TypeError saying what is wrong and where. */
export function encodeValue(value: unknown): string {
  check(value, '$', new Set());
  return JSON.stringify(value);
}

/** Rounds up to whole seconds (Redis EX takes integers and rejects 0), and rejects non-positive. */
export function wholeSeconds(ttlSeconds: number): number {
  if (!(Number.isFinite(ttlSeconds) && ttlSeconds > 0)) {
    throw new RangeError('cache: ttlSeconds must be a positive number');
  }
  return Math.ceil(ttlSeconds);
}
