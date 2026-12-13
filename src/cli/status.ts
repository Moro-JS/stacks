// What changed in an installed module since the CLI installed it.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTwoFilesPatch } from 'diff';
import { hashContent } from './hash.js';
import { fetchInstalledPayload, listModuleFiles, type ResolveContext } from './registry/source.js';
import type { InstalledModule, Project } from './types.js';

export interface FileStatus {
  path: string;
  state: 'modified' | 'added' | 'deleted';
}

function installed(
  project: Project,
  name: string
): InstalledModule & { locked: NonNullable<InstalledModule['locked']> } {
  const found = project.modules.find(m => m.name === name);
  if (!found) throw new Error(`"${name}" is not installed`);
  if (!found.locked) {
    throw new Error(
      `modules/${name} is not recorded in moro.lock.json, so there is nothing to compare it with`
    );
  }
  return found as InstalledModule & { locked: NonNullable<InstalledModule['locked']> };
}

// Not strict UTF-8: status must still work when someone adds a binary file to a module.
const readText = (dir: string, path: string) => readFile(join(dir, path), 'utf8');

export async function moduleStatus(project: Project, name: string): Promise<FileStatus[]> {
  const { dir, locked } = installed(project, name);
  const onDisk = await listModuleFiles(dir);
  const result: FileStatus[] = [];
  for (const path of onDisk) {
    const base = locked.files[path];
    if (base === undefined) result.push({ path, state: 'added' });
    else if (hashContent(await readText(dir, path)) !== base)
      result.push({ path, state: 'modified' });
  }
  const present = new Set(onDisk);
  for (const path of Object.keys(locked.files)) {
    if (!present.has(path)) result.push({ path, state: 'deleted' });
  }
  return result.sort((a, b) => (a.path < b.path ? -1 : 1));
}

const lf = (s: string) => s.replace(/\r\n/g, '\n');

/** Unified diff of the local files against the installed version; empty when nothing changed. */
export async function diffModule(
  project: Project,
  name: string,
  context: ResolveContext
): Promise<string> {
  const { dir, locked } = installed(project, name);
  const changes = await moduleStatus(project, name);
  if (changes.length === 0) return '';
  let base;
  try {
    base = await fetchInstalledPayload(name, locked, { ...context, projectRoot: project.root });
  } catch (err) {
    throw new Error(
      `Cannot diff "${name}": the installed version ${locked.version} could not be fetched from its source (${(err as Error).message}).`
    );
  }
  const baseFiles = new Map(base.files.map(f => [f.path, f.content]));
  const parts: string[] = [];
  for (const { path, state } of changes) {
    const before = state === 'added' ? '' : lf(baseFiles.get(path) ?? '');
    const after = state === 'deleted' ? '' : lf(await readText(dir, path));
    if (before === after) continue;
    parts.push(
      createTwoFilesPatch(
        state === 'added' ? '/dev/null' : `a/${path}`,
        state === 'deleted' ? '/dev/null' : `b/${path}`,
        before,
        after,
        undefined,
        undefined,
        { context: 3 }
      )
    );
  }
  return parts.join('');
}
