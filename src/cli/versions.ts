// Pinned dependency versions used when scaffolding a new project. Kept in one
// place so a stacks release can bump the generated app's toolchain consistently.
export const VERSIONS = {
  moro: '^1.7.28',
  stacks: '^0.1.0',
  // First zod release the framework accepts without a start-up notice.
  zod: '^4.6.6',
  // Loads .env in generated node entrypoints (works on every Node the
  // generated `engines` range allows).
  dotenv: '^16.4.5',
  typescript: '^5.9.2',
  tsx: '^4.20.0',
  typesNode: '^24.3.1',
} as const;

/** Database driver each scaffold database selection needs. */
export const DATABASE_DRIVERS: Record<string, { name: string; version: string } | null> = {
  postgres: { name: 'pg', version: '^8.16.3' },
  mysql: { name: 'mysql2', version: '^3.23.1' },
  sqlite: { name: 'better-sqlite3', version: '^12.2.0' },
  mongodb: { name: 'mongodb', version: '^6.19.0' },
  none: null,
};

/** Convert a peer-dep range like `>=8.16.3` to a caret range `^8.16.3`. */
export function toCaret(range: string): string {
  const match = range.match(/(\d+\.\d+\.\d+)/);
  return match ? `^${match[1]}` : range;
}
