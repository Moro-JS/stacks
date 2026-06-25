/** True for plain `{}` objects (not arrays, dates, class instances, null). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Deep-merge `source` onto a clone of `base`. Plain objects merge recursively;
 * arrays and primitives are replaced wholesale (so a user can override a default
 * list entirely rather than appending to it). `undefined` source values are
 * ignored so partial option objects only override what they explicitly set.
 */
export function deepMerge<T>(base: T, source?: Partial<T>): T {
  if (source === undefined || source === null) return base;
  if (!isPlainObject(base) || !isPlainObject(source)) {
    return (source as unknown as T) ?? base;
  }

  const result: Record<string, unknown> = { ...(base as Record<string, unknown>) };

  for (const [key, sourceValue] of Object.entries(source)) {
    if (sourceValue === undefined) continue;
    const baseValue = result[key];
    if (isPlainObject(baseValue) && isPlainObject(sourceValue)) {
      result[key] = deepMerge(baseValue, sourceValue);
    } else {
      result[key] = sourceValue;
    }
  }

  return result as T;
}
