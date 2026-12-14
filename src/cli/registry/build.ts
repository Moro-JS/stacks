// Builds the static registry layout (see docs/spec/lockfile-and-registry.md) from module sources.
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import semver from 'semver';
import { z } from 'zod';
import { manifestSchema } from '../../kit/manifest.js';
import { CliError } from '../errors.js';
import { stackFileSchema } from '../project.js';
import type { ModulePayload, RegistryIndex, RegistryIndexModule } from '../types.js';
import { readModuleFolder, registryStackSchema } from './source.js';

export interface BuildOptions {
  /** Folder holding `modules/`, `providers/` and `stacks/`. */
  from: string;
  /** Folder the registry is written to. */
  out: string;
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

async function subfolders(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  return entries
    .filter(e => e.isDirectory() && !e.name.startsWith('.'))
    .map(e => e.name)
    .sort();
}

/** Writes `text` unless the file already holds it, so rebuilding changes nothing. */
async function writeIfChanged(path: string, text: string): Promise<void> {
  if (existsSync(path) && (await readFile(path, 'utf8')) === text) return;
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, text);
}

async function publishedVersions(moduleDir: string): Promise<string[]> {
  if (!existsSync(moduleDir)) return [];
  return (await readdir(moduleDir))
    .filter(f => f.endsWith('.json') && f !== 'latest.json')
    .map(f => f.slice(0, -'.json'.length))
    .filter(v => semver.valid(v) !== null);
}

function indexEntry(
  payload: ModulePayload,
  versions: string[],
  kitRanges: Record<string, string>
): RegistryIndexModule {
  const m = payload.manifest;
  return {
    name: m.name,
    kind: m.kind,
    ...(m.slot ? { slot: m.slot } : {}),
    ...(m.title ? { title: m.title } : {}),
    description: m.description,
    latest: m.version,
    versions,
    // Beside `versions` and `latest`, which stay as they were for readers that predate it.
    kitRanges,
    provides: m.provides,
    requires: m.requires,
    databases: m.databases ?? [],
    publisher: m.publisher,
  };
}

export async function buildRegistry(
  options: BuildOptions
): Promise<{ modules: string[]; stacks: string[] }> {
  const from = resolve(options.from);
  const out = resolve(options.out);

  // Read and verify every source before writing anything.
  const sources = new Map<string, ModulePayload>();
  for (const group of ['modules', 'providers']) {
    for (const folder of await subfolders(join(from, group))) {
      const payload = await readModuleFolder(join(from, group, folder), { strict: true });
      const name = payload.manifest.name;
      if (name !== folder) {
        throw new Error(
          `${group}/${folder}/module.json declares the name "${name}"; they must match`
        );
      }
      if (sources.has(name)) throw new Error(`The module "${name}" exists in more than one folder`);
      sources.set(name, payload);
    }
  }

  const stacksDir = join(from, 'stacks');
  const stacks: z.infer<typeof registryStackSchema>[] = [];
  if (existsSync(stacksDir)) {
    for (const file of (await readdir(stacksDir)).filter(f => f.endsWith('.json')).sort()) {
      let raw: unknown;
      try {
        raw = JSON.parse(await readFile(join(stacksDir, file), 'utf8'));
      } catch (err) {
        throw new Error(`stacks/${file} is not valid JSON: ${(err as Error).message}`);
      }
      const parsed = registryStackSchema.safeParse(raw);
      if (!parsed.success) {
        const lines = parsed.error.issues.map(
          i => `  - ${i.path.join('.') || '(file)'}: ${i.message}`
        );
        throw new Error(`stacks/${file} is invalid:\n${lines.join('\n')}`);
      }
      if (parsed.data.name !== file.slice(0, -'.json'.length)) {
        throw new Error(`stacks/${file} declares the name "${parsed.data.name}"; they must match`);
      }
      stacks.push(parsed.data);
    }
  }

  // A wrong --from must not produce an empty registry that looks like a successful build.
  if (sources.size === 0 && stacks.length === 0) {
    throw new CliError(
      'input',
      `No modules, providers or stacks found in ${from}.`,
      'A registry source has modules/, providers/ and stacks/ folders. Point at it with --from <dir>.'
    );
  }

  const known = new Set([...sources.keys(), ...(await subfolders(join(out, 'modules')))]);
  for (const stack of stacks) {
    for (const name of [...stack.modules, ...Object.values(stack.providers)]) {
      if (!known.has(name)) throw new Error(`Stack "${stack.name}" lists unknown module "${name}"`);
    }
  }

  // Published versions are immutable: check all of them before writing any.
  for (const [name, payload] of sources) {
    const path = join(out, 'modules', name, `${payload.manifest.version}.json`);
    if (!existsSync(path)) continue;
    let published: { integrity?: unknown };
    try {
      published = JSON.parse(await readFile(path, 'utf8'));
    } catch {
      throw new Error(`${path} exists but is not valid JSON`);
    }
    if (published.integrity !== payload.integrity) {
      throw new Error(
        `${name}@${payload.manifest.version} is already published with different content. ` +
          `Published versions never change: bump "version" in ${name}/module.json.`
      );
    }
  }

  for (const [name, payload] of sources) {
    await writeIfChanged(
      join(out, 'modules', name, `${payload.manifest.version}.json`),
      json(payload)
    );
  }

  // The index covers everything in `out`, including versions published earlier.
  const entries: RegistryIndexModule[] = [];
  for (const name of [...known].sort()) {
    const dir = join(out, 'modules', name);
    const versions = (await publishedVersions(dir)).sort(semver.compare);
    if (versions.length === 0) continue;
    const latest = versions[versions.length - 1];
    const text = await readFile(join(dir, `${latest}.json`), 'utf8');
    await writeIfChanged(join(dir, 'latest.json'), text);
    const kitRanges: Record<string, string> = {};
    for (const v of versions) {
      const file = JSON.parse(await readFile(join(dir, `${v}.json`), 'utf8')) as ModulePayload;
      kitRanges[v] = file.manifest.stacks;
    }
    entries.push(indexEntry(JSON.parse(text) as ModulePayload, versions, kitRanges));
  }

  for (const stack of stacks)
    await writeIfChanged(join(out, 'stacks', `${stack.name}.json`), json(stack));

  const index: RegistryIndex = {
    registryVersion: 1,
    modules: entries,
    stacks: stacks.map(s => ({
      name: s.name,
      ...(s.title ? { title: s.title } : {}),
      description: s.description,
    })),
  };
  await writeIfChanged(join(out, 'index.json'), json(index));
  await writeIfChanged(
    join(out, 'schema', 'module.json'),
    json(z.toJSONSchema(manifestSchema, { io: 'input' }))
  );
  await writeIfChanged(join(out, 'schema', 'stack.json'), json(z.toJSONSchema(stackFileSchema)));

  return { modules: [...sources.keys()].sort(), stacks: stacks.map(s => s.name) };
}
