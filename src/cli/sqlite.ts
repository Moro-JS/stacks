// Where a SQLite project keeps its database file, and what the CLI says about running one.
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The file is `<project>/data/app.db`. The api, the worker and `migrate` run with `apps/api` as
 * their working directory and drizzle-kit runs in `packages/db`; both are two folders below the
 * project, so this one relative path names the same file from each of them.
 */
export const SQLITE_URL = 'file:../../data/app.db';

/** Why a SQLite project has no Kubernetes deployment, shared by gen, deploy and doctor. */
export const SQLITE_NO_KUBERNETES =
  'a SQLite project cannot run more than one replica, and its api and worker cannot be separate pods sharing one file';
export const SQLITE_KUBERNETES_FIX =
  'Create the project with PostgreSQL or MySQL to deploy it to Kubernetes.';

/** The file a `file:` URL names, resolved against `cwd`; undefined for anything else. */
export function sqliteFilePath(url: string | undefined, cwd: string): string | undefined {
  if (!url || !url.startsWith('file:') || url.includes(':memory:')) return undefined;
  const path = url.startsWith('file://')
    ? fileURLToPath(url.split('?')[0])
    : url.slice('file:'.length).split('?')[0];
  return path ? resolve(cwd, path) : undefined;
}

/** libSQL creates the file but not its folder, so make the folder before first use. */
export function ensureSqliteFolder(root: string, url: string | undefined): void {
  const file = sqliteFilePath(url, join(root, 'apps/api'));
  if (file) mkdirSync(dirname(file), { recursive: true });
}
