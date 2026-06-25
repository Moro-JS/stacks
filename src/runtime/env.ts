// Small env helpers used by stack presets to read config from the environment
// with sane coercion. Kept dependency-free and ejectable.

/** Read an env var, returning `fallback` (or undefined) when unset/empty. */
export function env(name: string, fallback?: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === '' ? fallback : value;
}

/** Read a required env var. Throws a clear error if missing — use for secrets. */
export function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(
      `Missing required environment variable: ${name}. ` +
        `Set it in your environment or .env file.`
    );
  }
  return value;
}

/** Read a boolean env var (`true`/`1`/`yes`/`on` => true). */
export function boolEnv(name: string, fallback = false): boolean {
  const value = process.env[name];
  if (value === undefined || value === '') return fallback;
  return ['true', '1', 'yes', 'on'].includes(value.toLowerCase());
}

/** Read a numeric env var, falling back when unset or non-numeric. */
export function numEnv(name: string, fallback: number): number {
  const value = process.env[name];
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}
