// Turning a module spec into a verified payload: a registry name, a URL, or a folder. A registry
// location is a URL or a local directory holding a built registry; both go through `readJson`.
import { readdir, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { parseManifest } from '../../kit/manifest.js';
import { hashContent, payloadIntegrity } from '../hash.js';
import {
  GENERATED_MODULE_FILES,
  type LockedModule,
  type ModulePayload,
  type ModuleSource,
  type PayloadFile,
  type RegistryIndex,
  type RegistryStack,
} from '../types.js';

export interface ResolveContext {
  /** registry name → URL or directory (from moro.stack.json). */
  registries: Record<string, string>;
  /** Base for relative path specs. */
  cwd: string;
  /** Registry to use for bare names; `default` when omitted. */
  registry?: string;
  /** Project root: path sources are recorded in, and resolved against, this folder. */
  projectRoot?: string;
}

const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage']);
const SKIPPED_FILES = new Set(['.DS_Store']);

const isUrl = (s: string) => /^https?:\/\//i.test(s);
const isPathSpec = (s: string) =>
  s === '.' || s === '..' || /^(\.{1,2}[\\/]|~[\\/])/.test(s) || isAbsolute(s);

/** Relative paths (forward slashes) of the files a module folder contributes, sorted. */
export async function listModuleFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || SKIPPED_DIRS.has(entry.name)) continue;
        await walk(full);
      } else if (entry.isFile()) {
        if (SKIPPED_FILES.has(entry.name) || entry.name.endsWith('.tsbuildinfo')) continue;
        const rel = relative(dir, full).split(sep).join('/');
        if (!GENERATED_MODULE_FILES.includes(rel)) out.push(rel);
      }
    }
  };
  await walk(dir);
  return out.sort();
}

/** A payload from a module folder (a registry source or `modules/<name>` of another project). */
export async function readModuleFolder(dir: string): Promise<ModulePayload> {
  dir = resolve(dir);
  let manifestText: string;
  try {
    manifestText = await readFile(join(dir, 'module.json'), 'utf8');
  } catch {
    throw new Error(`${dir} is not a module folder: it has no module.json`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(manifestText);
  } catch (err) {
    throw new Error(`${join(dir, 'module.json')} is not valid JSON: ${(err as Error).message}`);
  }
  const manifest = parseManifest(raw);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const files: PayloadFile[] = [];
  for (const path of await listModuleFiles(dir)) {
    const bytes = await readFile(join(dir, path));
    let content: string;
    try {
      content = decoder.decode(bytes);
    } catch {
      throw new Error(
        `${join(dir, path)} is not valid UTF-8 text; module payloads cannot carry binary files`
      );
    }
    files.push({ path, sha256: hashContent(content), content });
  }
  return { manifest, integrity: payloadIntegrity(manifest, files), files };
}

const payloadSchema = z.object({
  manifest: z.unknown(),
  integrity: z.string(),
  files: z.array(z.object({ path: z.string(), sha256: z.string(), content: z.string() })),
});

/** Checks what a registry or URL served: shape, safe paths, every file hash, then integrity. */
export function verifyPayload(value: unknown, where: string): ModulePayload {
  const parsed = payloadSchema.safeParse(value);
  if (!parsed.success) throw new Error(`${where} is not a module payload`);
  const manifest = parseManifest(parsed.data.manifest);
  const seen = new Set<string>();
  for (const file of parsed.data.files) {
    const unsafe =
      file.path === '' ||
      file.path.includes('\\') ||
      file.path.startsWith('/') ||
      /^[A-Za-z]:/.test(file.path) ||
      file.path.split('/').some(part => part === '..' || part === '.' || part === '');
    if (unsafe) throw new Error(`${where} contains an unsafe file path "${file.path}"`);
    if (seen.has(file.path)) throw new Error(`${where} lists "${file.path}" twice`);
    seen.add(file.path);
    if (hashContent(file.content) !== file.sha256) {
      throw new Error(
        `${where}: integrity check failed, the content of "${file.path}" does not match its hash`
      );
    }
  }
  if (!seen.has('module.json')) throw new Error(`${where} has no module.json file`);
  const actual = payloadIntegrity(manifest, parsed.data.files);
  if (actual !== parsed.data.integrity) {
    throw new Error(
      `${where}: integrity check failed (expected ${parsed.data.integrity}, computed ${actual})`
    );
  }
  return { manifest, integrity: parsed.data.integrity, files: parsed.data.files };
}

/** Symlinks resolved (macOS temp dirs live behind /var -> /private/var); unchanged if missing. */
const real = async (p: string): Promise<string> => {
  try {
    return await realpath(p);
  } catch {
    const parent = dirname(p);
    return parent === p ? p : join(await real(parent), basename(p));
  }
};

const expandHome = (p: string) => (p.startsWith('~') ? join(homedir(), p.slice(1)) : p);

/** Reads `rel` under a registry location (a URL or a directory); an empty `rel` is a URL itself. */
async function readJson(location: string, rel: string): Promise<unknown> {
  let text: string;
  let where: string;
  if (isUrl(location)) {
    where =
      rel === ''
        ? location
        : new URL(rel, location.endsWith('/') ? location : `${location}/`).toString();
    text = await fetchText(where);
  } else {
    where = join(resolve(expandHome(location)), rel);
    try {
      text = await readFile(where, 'utf8');
    } catch {
      throw new Error(`Not found: ${where}`);
    }
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${where} is not valid JSON`);
  }
}

async function fetchText(url: string): Promise<string> {
  let res: Response;
  try {
    res = await fetch(url);
  } catch (err) {
    throw new Error(`Could not fetch ${url}: ${(err as Error).message}`);
  }
  if (!res.ok) throw new Error(`Could not fetch ${url}: HTTP ${res.status}`);
  return res.text();
}

/** A registry name from moro.stack.json, or a location given directly (`--registry <url|path>`). */
export function registryLocation(registry: string, registries: Record<string, string>): string {
  const known = registries[registry];
  if (known !== undefined) return known;
  if (isUrl(registry) || isPathSpec(registry)) return registry;
  throw new Error(
    `Unknown registry "${registry}". Known: ${Object.keys(registries).join(', ') || '(none)'}`
  );
}

const indexSchema = z.object({
  registryVersion: z.literal(1),
  modules: z.array(
    z.object({
      name: z.string(),
      kind: z.enum(['feature', 'provider']),
      slot: z.string().optional(),
      description: z.string(),
      latest: z.string(),
      versions: z.array(z.string()),
      provides: z.array(z.string()),
      requires: z.array(z.string()),
      databases: z.array(z.string()),
      publisher: z.string(),
    })
  ),
  stacks: z.array(z.object({ name: z.string(), description: z.string() })),
});

export async function fetchRegistryIndex(location: string): Promise<RegistryIndex> {
  const parsed = indexSchema.safeParse(await readJson(location, 'index.json'));
  if (!parsed.success) throw new Error(`The registry index at ${location} is malformed`);
  return parsed.data as RegistryIndex;
}

export const registryStackSchema = z
  .object({
    name: z.string().regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/),
    description: z.string(),
    providers: z.record(z.string(), z.string()),
    modules: z.array(z.string()),
  })
  .strict();

export async function fetchStack(location: string, name: string): Promise<RegistryStack> {
  if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(name)) throw new Error(`Invalid stack name "${name}"`);
  const parsed = registryStackSchema.safeParse(await readJson(location, `stacks/${name}.json`));
  if (!parsed.success) throw new Error(`The stack "${name}" in ${location} is malformed`);
  return parsed.data;
}

export async function fetchRegistryPayload(
  location: string,
  name: string,
  version: string
): Promise<ModulePayload> {
  const raw = await readJson(location, `modules/${name}/${version}.json`);
  const payload = verifyPayload(raw, `${name}@${version} from ${location}`);
  if (
    payload.manifest.name !== name ||
    (version !== 'latest' && payload.manifest.version !== version)
  ) {
    throw new Error(
      `${location} served ${payload.manifest.name}@${payload.manifest.version} for ${name}@${version}`
    );
  }
  return payload;
}

export async function resolveModule(
  spec: string,
  context: ResolveContext
): Promise<{ payload: ModulePayload; source: ModuleSource }> {
  if (isUrl(spec)) {
    const payload = verifyPayload(await readJson(spec, ''), spec);
    return { payload, source: { type: 'url', url: spec } };
  }
  if (isPathSpec(spec)) {
    const path = await real(resolve(context.cwd, expandHome(spec)));
    // The lockfile is shared between machines, so record the path relative to the project.
    let recorded = path;
    if (context.projectRoot) {
      const rel = relative(await real(resolve(context.projectRoot)), path);
      if (!isAbsolute(rel)) recorded = rel.split(sep).join('/');
    }
    return { payload: await readModuleFolder(path), source: { type: 'path', path: recorded } };
  }
  const match = /^([a-z][a-z0-9]*(?:-[a-z0-9]+)*)(?:@(\S+))?$/.exec(spec);
  if (!match) throw new Error(`"${spec}" is not a module name, name@version, URL or path`);
  const registry = context.registry ?? 'default';
  const location = registryLocation(registry, context.registries);
  const payload = await fetchRegistryPayload(location, match[1], match[2] ?? 'latest');
  return { payload, source: { type: 'registry', registry } };
}

/** Fetches exactly what was installed, from the locked source and version; checks it still matches. */
export async function fetchInstalledPayload(
  name: string,
  locked: LockedModule,
  context: ResolveContext
): Promise<ModulePayload> {
  const { source } = locked;
  let payload: ModulePayload;
  if (source.type === 'registry') {
    const location = registryLocation(source.registry, context.registries);
    payload = await fetchRegistryPayload(location, name, locked.version);
  } else if (source.type === 'url') {
    payload = verifyPayload(await readJson(source.url, ''), source.url);
  } else {
    const base = context.projectRoot ?? context.cwd;
    payload = await readModuleFolder(resolve(await real(resolve(base)), source.path));
  }
  if (payload.manifest.name !== name || payload.manifest.version !== locked.version) {
    throw new Error(
      `the source now serves ${payload.manifest.name}@${payload.manifest.version}, not ${name}@${locked.version}`
    );
  }
  if (payload.integrity !== locked.integrity) {
    throw new Error(`the source no longer matches the installed ${name}@${locked.version}`);
  }
  return payload;
}
