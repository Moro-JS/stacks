// The project on disk: moro.stack.json, moro.lock.json and the module folders.
import { existsSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { parseManifest } from '../kit/manifest.js';
import {
  LOCK_FILE,
  PROJECT_DIALECTS,
  STACK_FILE,
  type InstalledModule,
  type LockFile,
  type Project,
  type ProjectDialect,
  type StackFile,
} from './types.js';

const record = <T extends z.ZodType>(value: T) => z.record(z.string(), value);

/** `moro.stack.json`. Also the source of `schema/stack.json` in a built registry. */
export const stackFileSchema = z
  .object({
    name: z.string().min(1),
    stacks: z.string().min(1),
    packageManager: z.enum(['pnpm', 'npm']),
    database: z.enum(PROJECT_DIALECTS as [ProjectDialect, ...ProjectDialect[]]),
    providers: record(z.string()),
    modules: z.array(z.string()),
    registries: record(z.string()),
  })
  .strict();

const sourceSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('registry'), registry: z.string() }).strict(),
  z.object({ type: z.literal('url'), url: z.string() }).strict(),
  z.object({ type: z.literal('path'), path: z.string() }).strict(),
]);

const lockFileSchema = z
  .object({
    lockfileVersion: z.literal(1),
    modules: record(
      z
        .object({
          version: z.string(),
          source: sourceSchema,
          integrity: z.string(),
          files: record(z.string()),
        })
        .strict()
    ),
  })
  .strict();

/** The folder holding `moro.stack.json`, found by walking up from `from`. */
export function findProjectRoot(from: string = process.cwd()): string | null {
  let dir = resolve(from);
  for (;;) {
    if (existsSync(join(dir, STACK_FILE))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

async function readJsonFile(path: string, what: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    throw new Error(`Cannot read ${what} (${path}): ${(err as Error).message}`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`${what} (${path}) is not valid JSON: ${(err as Error).message}`);
  }
}

function checked<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const lines = result.error.issues.map(
    i => `  - ${i.path.length > 0 ? i.path.join('.') : '(file)'}: ${i.message}`
  );
  throw new Error(`${what} is invalid:\n${lines.join('\n')}`);
}

export async function loadProject(root: string): Promise<Project> {
  root = resolve(root);
  const stack = checked(
    stackFileSchema,
    await readJsonFile(join(root, STACK_FILE), STACK_FILE),
    STACK_FILE
  ) as StackFile;
  const lockPath = join(root, LOCK_FILE);
  const lock: LockFile = existsSync(lockPath)
    ? (checked(lockFileSchema, await readJsonFile(lockPath, LOCK_FILE), LOCK_FILE) as LockFile)
    : { lockfileVersion: 1, modules: {} };

  const modules: InstalledModule[] = [];
  const modulesDir = join(root, 'modules');
  const entries = existsSync(modulesDir) ? await readdir(modulesDir, { withFileTypes: true }) : [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(modulesDir, entry.name);
    const manifestPath = join(dir, 'module.json');
    if (!existsSync(manifestPath)) continue;
    const raw = await readJsonFile(manifestPath, `modules/${entry.name}/module.json`);
    const manifest = parseManifest(raw);
    if (manifest.name !== entry.name) {
      throw new Error(
        `modules/${entry.name}/module.json declares the name "${manifest.name}"; the folder and the name must match`
      );
    }
    modules.push({ name: entry.name, dir, manifest, locked: lock.modules[entry.name] });
  }
  modules.sort((a, b) => (a.name < b.name ? -1 : 1));
  return { root, stack, lock, modules };
}

const sortedRecord = <T>(obj: Record<string, T>, map: (v: T) => unknown = v => v) =>
  Object.fromEntries(
    Object.keys(obj)
      .sort()
      .map(k => [k, map(obj[k])])
  );

export async function saveStackFile(root: string, stack: StackFile): Promise<void> {
  const ordered = {
    name: stack.name,
    stacks: stack.stacks,
    packageManager: stack.packageManager,
    database: stack.database,
    providers: sortedRecord(stack.providers),
    modules: stack.modules,
    registries: sortedRecord(stack.registries),
  };
  await writeFile(join(root, STACK_FILE), `${JSON.stringify(ordered, null, 2)}\n`);
}

export async function saveLockFile(root: string, lock: LockFile): Promise<void> {
  const ordered = {
    lockfileVersion: lock.lockfileVersion,
    modules: sortedRecord(lock.modules, m => ({
      version: m.version,
      source: m.source,
      integrity: m.integrity,
      files: sortedRecord(m.files),
    })),
  };
  await writeFile(join(root, LOCK_FILE), `${JSON.stringify(ordered, null, 2)}\n`);
}
