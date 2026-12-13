const warned = new Set<string>();

/** A missing key renders as itself; in development it is also reported once. */
export function warnMissing(key: string): void {
  if (process.env.NODE_ENV === 'production' || warned.has(key)) return;
  warned.add(key);
  console.warn(`[stacks] missing message key "${key}"`);
}
