import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Project } from '../types.js';
import { genCompose } from './compose.js';
import { genDb } from './db.js';
import { genEnvExample } from './env.js';
import { genHelm } from './helm.js';
import { genRoles } from './roles.js';
import { genModuleLists } from './modules.js';
import { genAppDependencies, genModulePackages } from './packages.js';
import { MODULE_PARTS, partExists } from './shared.js';
import { ROUTE_DIRS, genWebRoutes } from './web.js';

export { genCompose } from './compose.js';
export { genDb, loadProjectTables, loadTablesFile } from './db.js';
export { genEnvExample } from './env.js';
export { genHelm, projectValues } from './helm.js';
export { genRoles } from './roles.js';
export { genModuleLists } from './modules.js';
export {
  genAppDependencies,
  genModulePackages,
  managedDependencies,
  implicitPackageNames,
  hasTests,
} from './packages.js';
export { genWebRoutes } from './web.js';
export { IMPLICIT_VERSIONS } from './versions.js';

export interface GenResult {
  written: string[];
  deleted: string[];
  unchanged: number;
  /**
   * Generated folders removed because the route stubs changed: Next.js keeps a type file in
   * `apps/web/.next/types` that imports every page, so a removed page breaks `tsc` until Next
   * writes it again. Next recreates the folder on the next `dev` or `build`.
   */
  cleaned: string[];
}

const SCHEMA_DIR = 'packages/db/src/schema';
const HELM_DIR = 'deploy/helm';
const NEXT_TYPES = 'apps/web/.next/types';

async function readIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

async function listFiles(root: string, rel: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(join(root, rel), { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    const path = `${rel}/${e.name}`;
    if (e.isDirectory()) out.push(...(await listFiles(root, path)));
    else out.push(path);
  }
  return out;
}

/** Every file gen produces for this project, keyed by project-relative path. */
async function generateAll(project: Project): Promise<Record<string, string>> {
  const files: Record<string, string> = {
    ...(await genDb(project)),
    ...genModulePackages(project),
    ...genModuleLists(project),
    ...genRoles(project),
    ...genWebRoutes(project),
    ...genCompose(project),
    // A SQLite project has no chart: one file means one replica and one pod.
    ...(project.stack.database === 'sqlite' ? {} : genHelm(project)),
    ...genEnvExample(project),
  };
  const current = {
    api: await readIfExists(join(project.root, 'apps/api/package.json')),
    web: await readIfExists(join(project.root, 'apps/web/package.json')),
  };
  // The apps come from the base template; gen edits them but does not create them.
  if (current.api !== null && current.web !== null) {
    const next = genAppDependencies(project, { api: current.api, web: current.web });
    files['apps/api/package.json'] = next.api;
    files['apps/web/package.json'] = next.web;
  }
  return files;
}

/** Gen-owned files on disk that the current output no longer includes. */
async function findStale(project: Project, files: Record<string, string>): Promise<string[]> {
  const stale: string[] = [];
  for (const path of await listFiles(project.root, SCHEMA_DIR)) {
    if (path.endsWith('.ts') && !(path in files)) stale.push(path);
  }
  for (const dir of [...ROUTE_DIRS, HELM_DIR]) {
    for (const path of await listFiles(project.root, dir)) {
      if (!(path in files)) stale.push(path);
    }
  }
  for (const mod of project.modules) {
    for (const part of MODULE_PARTS) {
      const path = `modules/${mod.name}/${part}/package.json`;
      if (path in files || partExists(mod, part)) continue;
      if ((await readIfExists(join(project.root, path))) !== null) stale.push(path);
    }
  }
  return stale.sort();
}

async function pruneEmptyDirs(dir: string): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) if (e.isDirectory()) await pruneEmptyDirs(join(dir, e.name));
  if ((await readdir(dir)).length === 0) await rmdir(dir);
}

/**
 * Regenerates every derived file. With `check`, nothing is written or deleted and the result
 * lists what would change.
 */
export async function gen(project: Project, options: { check?: boolean } = {}): Promise<GenResult> {
  const files = await generateAll(project);
  const result: GenResult = {
    written: [],
    deleted: await findStale(project, files),
    unchanged: 0,
    cleaned: [],
  };

  for (const [path, content] of Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const target = join(project.root, path);
    if ((await readIfExists(target)) === content) {
      result.unchanged++;
      continue;
    }
    result.written.push(path);
    if (options.check) continue;
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }

  if (!options.check) {
    for (const path of result.deleted) await rm(join(project.root, path));
    for (const dir of [...ROUTE_DIRS, HELM_DIR]) await pruneEmptyDirs(join(project.root, dir));
    const inRoutes = (p: string): boolean => ROUTE_DIRS.some(d => p.startsWith(`${d}/`));
    if ([...result.written, ...result.deleted].some(inRoutes)) {
      const types = join(project.root, NEXT_TYPES);
      if (existsSync(types)) {
        await rm(types, { recursive: true, force: true });
        result.cleaned.push(NEXT_TYPES);
      }
    }
  }
  return result;
}
