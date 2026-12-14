// `update`: moves an installed module to another version while keeping the project's own edits
// (docs/spec/lockfile-and-registry.md). Three versions of every file meet: BASE, the version the
// lockfile says was installed (fetched again from its source, by version), THEIRS, the target, and
// OURS, the files on disk. Everything is computed first; nothing is written until the whole plan
// exists, and a write that fails half-way is rolled back.
import { chmod, mkdir, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import semver from 'semver';
import { parseManifest, type Manifest } from '../kit/manifest.js';
import { mergeEnvKeys } from './envfile.js';
import { InputError } from './errors.js';
import { gen, type GenResult } from './gen/index.js';
import { hashContent } from './hash.js';
import { mergeManifest, mergeText, type ManifestConflict } from './merge.js';
import { readEnvFile } from './proc.js';
import { loadProject, saveLockFile } from './project.js';
import { withProject } from './registries.js';
import {
  fetchInstalledPayload,
  fetchRegistryIndex,
  listModuleFiles,
  registryLocation,
  resolveModule,
  planVersions,
  KitMismatchError,
  KIT_UPGRADE_HINT,
  skippedNotice,
  type SkippedVersion,
  type ResolveContext,
} from './registry/source.js';
import { checkSelection, kitVersion } from './resolve.js';
import { SQLITE_URL } from './sqlite.js';
import type { InstalledModule, LockedModule, ModulePayload, Project } from './types.js';

export type FileAction =
  /** Unchanged here, changed upstream: the new version replaces it. */
  | 'take'
  /** Changed here, unchanged upstream (or identical on both sides): left as it is. */
  | 'keep'
  /** Changed on both sides and merged without a conflict. */
  | 'merge'
  /** Changed on both sides in the same place: written with conflict markers. */
  | 'conflict'
  | 'add'
  | 'delete'
  /** Deleted upstream, edited here: kept. */
  | 'kept-edited'
  /** Deleted here, changed upstream: stays deleted. */
  | 'kept-deleted'
  | 'unchanged';

export interface FilePlan {
  path: string;
  action: FileAction;
  note?: string;
}

export interface UpdateOptions {
  cwd?: string;
  module: string;
  /** Version to move to; the latest the source offers when omitted. */
  to?: string;
  /** Compute and report the plan; write nothing. */
  dryRun?: boolean;
}

export interface UpdateResult {
  module: string;
  from: string;
  to: string;
  dryRun: boolean;
  upToDate: boolean;
  files: FilePlan[];
  /** Files that now hold conflict markers. */
  conflicts: string[];
  manifestConflicts: ManifestConflict[];
  envAdded: string[];
  /** Keys the old version declared and the new one does not; they stay in `.env`. */
  envRemoved: string[];
  tablesChanged: string[];
  dependenciesChanged: boolean;
  /** The versions whose `UPGRADE.md` sections apply, when the module ships one. */
  upgradeSections?: string[];
  nextSteps: string[];
  /** A newer version that needs a newer kit and was left alone. */
  skipped?: SkippedVersion;
  gen?: GenResult;
}

export interface UpdateListEntry {
  name: string;
  installed: string;
  /** The highest version this kit can run. */
  latest?: string;
  /** A newer version that needs another kit, and the range it needs. */
  newer?: SkippedVersion;
  updatable: boolean;
  /** Why the latest version could not be determined. */
  error?: string;
}

const MARKER_START = /^<<<<<<< yours\r?$/m;

function installedOf(project: Project, name: string): InstalledModule & { locked: LockedModule } {
  const found = project.modules.find(m => m.name === name);
  if (!found) throw new InputError(`"${name}" is not installed.`);
  if (!found.locked) {
    throw new InputError(
      `modules/${name} is not recorded in moro.lock.json, so there is nothing to update from.`
    );
  }
  return found as InstalledModule & { locked: LockedModule };
}

function contextOf(project: Project, cwd: string): ResolveContext {
  return { registries: project.stack.registries, cwd, projectRoot: project.root };
}

/** The target version's payload, from the source the module was installed from. */
async function fetchTarget(
  name: string,
  locked: LockedModule,
  project: Project,
  to: string | undefined,
  cwd: string
): Promise<{ payload: ModulePayload; skipped?: SkippedVersion }> {
  const { source } = locked;
  const context = contextOf(project, cwd);
  let payload: ModulePayload;
  let skipped: SkippedVersion | undefined;
  if (source.type === 'registry') {
    const resolved = await resolveModule(to ? `${name}@${to}` : name, {
      ...context,
      registry: source.registry,
    });
    payload = resolved.payload;
    skipped = resolved.skipped;
  } else if (source.type === 'url') {
    payload = (await resolveModule(source.url, context)).payload;
  } else {
    payload = (await resolveModule(resolve(project.root, source.path), context)).payload;
  }
  if (to && payload.manifest.version !== to) {
    throw new InputError(
      `The source of ${name} serves ${payload.manifest.version}, not ${to}.`,
      'Only a registry keeps every version; a URL or folder source serves one.'
    );
  }
  return { payload, skipped };
}

const readOurs = (dir: string, path: string): Promise<string> => readFile(join(dir, path), 'utf8');

const TABLE_RE = /\btable\(\s*['"`]([^'"`]+)['"`]/g;

/** Database table name -> its definition text, for a `tables.ts`. */
function tableBlocks(source: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!source) return out;
  const found = [...source.matchAll(TABLE_RE)];
  found.forEach((m, k) => {
    const end = found[k + 1]?.index ?? source.length;
    out.set(m[1], source.slice(m.index, end).replace(/\s+/g, ' ').trim());
  });
  return out;
}

function changedTables(base: ModulePayload, theirs: ModulePayload): string[] {
  const pick = (p: ModulePayload): string | undefined => {
    const rel = p.manifest.server.tables?.replace(/^\.\//, '');
    return p.files.find(f => f.path === rel)?.content;
  };
  const before = tableBlocks(pick(base));
  const after = tableBlocks(pick(theirs));
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names].filter(n => before.get(n) !== after.get(n)).sort();
}

/** Versions whose `UPGRADE.md` sections lie between the installed and the new version. */
function upgradeSections(theirs: ModulePayload, from: string, to: string): string[] | undefined {
  const file = theirs.files.find(f => f.path === 'UPGRADE.md');
  if (!file) return undefined;
  const found = [...file.content.matchAll(/^#{1,6}\s+v?(\d+\.\d+\.\d+[^\s]*)/gm)]
    .map(m => m[1])
    .filter(v => semver.valid(v) && semver.gt(v, from) && semver.lte(v, to));
  return found;
}

interface Plan {
  files: FilePlan[];
  writes: Map<string, string>;
  deletes: string[];
  manifestConflicts: ManifestConflict[];
  mergedManifest: Manifest;
}

async function plan(
  dir: string,
  name: string,
  base: ModulePayload,
  theirs: ModulePayload
): Promise<Plan> {
  const label = `${name}@${theirs.manifest.version}`;
  const baseFiles = new Map(base.files.map(f => [f.path, f]));
  const theirFiles = new Map(theirs.files.map(f => [f.path, f]));
  const onDisk = new Set(await listModuleFiles(dir));
  const paths = [...new Set([...baseFiles.keys(), ...theirFiles.keys(), ...onDisk])].sort();

  const files: FilePlan[] = [];
  const writes = new Map<string, string>();
  const deletes: string[] = [];
  const manifestConflicts: ManifestConflict[] = [];
  let mergedManifest = theirs.manifest;

  for (const path of paths) {
    const b = baseFiles.get(path);
    const t = theirFiles.get(path);
    const have = onDisk.has(path);
    const ours = have ? await readOurs(dir, path) : undefined;
    const oursHash = ours === undefined ? undefined : hashContent(ours);
    const add = (action: FileAction, note?: string): void =>
      void files.push({ path, action, note });

    if (b && t) {
      if (ours === undefined) {
        if (b.sha256 === t.sha256) add('unchanged', 'deleted here');
        else add('kept-deleted', 'deleted here, changed upstream: stays deleted');
        continue;
      }
      const localEdit = oursHash !== b.sha256;
      const upstreamEdit = t.sha256 !== b.sha256;
      if (!upstreamEdit) add(localEdit ? 'keep' : 'unchanged');
      else if (!localEdit) {
        writes.set(path, t.content);
        add('take');
      } else if (oursHash === t.sha256) add('keep', 'same change on both sides');
      else if (path === 'module.json') {
        const result = mergeManifest(
          JSON.parse(b.content) as Record<string, unknown>,
          JSON.parse(ours) as Record<string, unknown>,
          JSON.parse(t.content) as Record<string, unknown>
        );
        mergedManifest = parseManifest(result.merged);
        writes.set(path, `${JSON.stringify(result.merged, null, 2)}\n`);
        manifestConflicts.push(...result.conflicts);
        add(
          result.conflicts.length > 0 ? 'conflict' : 'merge',
          result.conflicts.length > 0
            ? `${result.conflicts.length} field${result.conflicts.length === 1 ? '' : 's'} changed on both sides; your value is kept`
            : `${result.taken.length} upstream change${result.taken.length === 1 ? '' : 's'} taken`
        );
      } else {
        const merged = mergeText(b.content, ours, t.content, label);
        writes.set(path, merged.text);
        add(
          merged.conflicts > 0 ? 'conflict' : 'merge',
          merged.conflicts > 0
            ? `${merged.conflicts} conflict${merged.conflicts === 1 ? '' : 's'}`
            : undefined
        );
      }
    } else if (!b && t) {
      if (ours === undefined) {
        writes.set(path, t.content);
        add('add');
      } else if (oursHash === t.sha256) add('keep', 'already here');
      else {
        // A file of that name exists here and differs: no base, so the whole file is in dispute.
        const merged = mergeText('', ours, t.content, label);
        writes.set(path, merged.text);
        add('conflict', 'a different file of that name already exists');
      }
    } else if (b && !t) {
      if (ours === undefined) add('unchanged', 'deleted on both sides');
      else if (oursHash === b.sha256) {
        deletes.push(path);
        add('delete');
      } else add('kept-edited', 'deleted upstream, edited here: kept');
    } else {
      add('keep', 'only here');
    }
  }
  if (!writes.has('module.json') && onDisk.has('module.json')) {
    mergedManifest = parseManifest(JSON.parse(await readOurs(dir, 'module.json')));
  }
  return { files, writes, deletes, manifestConflicts, mergedManifest };
}

// ---- writing with rollback --------------------------------------------------------------------

interface Snapshot {
  path: string;
  original: Buffer | null;
  mode?: number;
}

async function snapshotOf(path: string): Promise<Snapshot> {
  try {
    return { path, original: await readFile(path), mode: (await stat(path)).mode & 0o777 };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { path, original: null };
    // Something that is not a readable file sits there (a folder): writing would fail anyway.
    return { path, original: null };
  }
}

async function rollback(done: Snapshot[], stop: string): Promise<void> {
  for (const s of done.reverse()) {
    try {
      if (s.original === null) await rm(s.path, { force: true });
      else {
        await writeFile(s.path, s.original);
        if (s.mode !== undefined) await chmod(s.path, s.mode);
      }
      // Folders the update created, now empty again.
      for (let d = dirname(s.path); d.startsWith(stop + sep) && d !== stop; d = dirname(d)) {
        await rmdir(d).catch(() => undefined);
      }
    } catch {
      /* best effort: the next snapshot may still restore the rest */
    }
  }
}

// ---- the command ------------------------------------------------------------------------------

export async function update(options: UpdateOptions): Promise<UpdateResult> {
  const cwd = resolve(options.cwd ?? process.cwd());
  return withProject(cwd, async project => {
    const name = options.module;
    const mod = installedOf(project, name);
    const { locked } = mod;

    let base: ModulePayload;
    try {
      base = await fetchInstalledPayload(name, locked, contextOf(project, cwd));
    } catch (err) {
      throw new InputError(
        `Cannot update "${name}": the installed version ${locked.version} could not be fetched from its source (${(err as Error).message}).`,
        'A three-way merge needs the exact version that was installed. Restore the source, or remove and add the module again.'
      );
    }
    let theirs: ModulePayload;
    let skipped: SkippedVersion | undefined;
    try {
      ({ payload: theirs, skipped } = await fetchTarget(name, locked, project, options.to, cwd));
    } catch (err) {
      if (err instanceof InputError) throw err;
      if (err instanceof KitMismatchError)
        throw new InputError(`Cannot update "${name}": ${err.message}.`);
      throw new InputError(
        `Cannot update "${name}": ${options.to ? `version ${options.to}` : 'the latest version'} could not be fetched (${(err as Error).message}).`
      );
    }

    const from = locked.version;
    const to = theirs.manifest.version;
    const empty = (): UpdateResult => ({
      module: name,
      from,
      to,
      dryRun: options.dryRun === true,
      upToDate: true,
      files: [],
      conflicts: [],
      manifestConflicts: [],
      envAdded: [],
      envRemoved: [],
      tablesChanged: [],
      dependenciesChanged: false,
      nextSteps: [],
      ...(skipped ? { skipped } : {}),
    });
    // Unresolved conflicts from an earlier update would be merged into the next one.
    const marked: string[] = [];
    for (const path of await listModuleFiles(mod.dir)) {
      const text = await readOurs(mod.dir, path).catch(() => '');
      if (MARKER_START.test(text) && new RegExp(`^>>>>>>> ${name}@`, 'm').test(text)) {
        marked.push(path);
      }
    }
    if (marked.length > 0) {
      throw new InputError(
        `modules/${name} still has unresolved conflict markers from an earlier update:\n${marked.map(p => `  ${p}`).join('\n')}`,
        'Resolve them (remove the <<<<<<< yours, ======= and >>>>>>> lines), then run update again.'
      );
    }

    if (to === from) return empty();
    if (semver.lt(to, from)) {
      throw new InputError(
        `${name}@${to} is older than the installed ${from}; update only moves forward.`
      );
    }

    const others = project.modules.filter(m => m.name !== name).map(m => m.manifest);
    const problems = checkSelection([...others, theirs.manifest], project.stack.database).problems;
    const mine = problems.filter(p => p.includes(`"${name}"`));
    if (mine.length > 0) {
      throw new InputError(
        `${name}@${to} does not fit this project:\n${mine.map(p => `  - ${p}`).join('\n')}`
      );
    }

    const planned = await plan(mod.dir, name, base, theirs);
    const conflicts = planned.files
      .filter(f => f.action === 'conflict' && f.path !== 'module.json')
      .map(f => f.path);
    const envKeys = (m: Manifest): string[] => Object.keys(m.env);
    const envRemoved = envKeys(base.manifest).filter(k => !envKeys(theirs.manifest).includes(k));
    const dependenciesChanged =
      JSON.stringify(base.manifest.dependencies ?? {}) !==
      JSON.stringify(theirs.manifest.dependencies ?? {});
    const result: UpdateResult = {
      ...empty(),
      upToDate: false,
      files: planned.files,
      conflicts,
      manifestConflicts: planned.manifestConflicts,
      envRemoved,
      tablesChanged: changedTables(base, theirs),
      dependenciesChanged,
      upgradeSections: upgradeSections(theirs, from, to),
    };
    if (options.dryRun) {
      const present = readEnvFile(project.root) ?? {};
      result.envAdded = envKeys(planned.mergedManifest).filter(k => !(k in present));
      return result;
    }

    // ---- write everything, or nothing ----
    const lockPath = join(project.root, 'moro.lock.json');
    const envPath = join(project.root, '.env');
    const done: Snapshot[] = [];
    const remember = async (path: string): Promise<void> => void done.push(await snapshotOf(path));
    try {
      for (const [path, content] of [...planned.writes].sort(([a], [b]) => (a < b ? -1 : 1))) {
        const target = join(mod.dir, path);
        if (!resolve(target).startsWith(mod.dir + sep)) throw new Error(`unsafe path ${path}`);
        await remember(target);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content);
      }
      for (const path of planned.deletes) {
        const target = join(mod.dir, path);
        await remember(target);
        await rm(target);
      }
      await remember(envPath);
      result.envAdded = await mergeEnvKeys(
        project.root,
        [planned.mergedManifest],
        project.stack.database === 'sqlite' ? { DATABASE_URL: SQLITE_URL } : {}
      );
      await remember(lockPath);
      const lock = { ...project.lock, modules: { ...project.lock.modules } };
      lock.modules[name] = {
        version: to,
        source: locked.source,
        integrity: theirs.integrity,
        // As shipped: `status` then shows exactly what is still different here.
        files: Object.fromEntries(theirs.files.map(f => [f.path, f.sha256])),
      };
      await saveLockFile(project.root, lock);
    } catch (err) {
      await rollback(done, mod.dir);
      throw new InputError(
        `The update of "${name}" failed while writing and was rolled back; nothing changed: ${(err as Error).message}`
      );
    }

    // The update is complete; `gen` only refreshes what is derived from it.
    try {
      result.gen = await gen(await loadProject(project.root));
    } catch (err) {
      result.nextSteps.push(
        `Run "morojs-stacks gen": it failed after the update was applied (${(err as Error).message}).`
      );
    }
    const pm = project.stack.packageManager;
    if (conflicts.length > 0) {
      result.nextSteps.push(
        `Resolve the conflicts (search for "<<<<<<< yours") in: ${conflicts.map(c => `modules/${name}/${c}`).join(', ')}`
      );
    }
    for (const c of planned.manifestConflicts) {
      result.nextSteps.push(
        `module.json field "${c.field}" changed on both sides: you have ${JSON.stringify(c.yours)}, ${name}@${to} has ${JSON.stringify(c.theirs)}; your value was kept.`
      );
    }
    for (const f of planned.files.filter(
      f => f.action === 'kept-edited' || f.action === 'kept-deleted'
    )) {
      result.nextSteps.push(`modules/${name}/${f.path}: ${f.note}`);
    }
    if (dependenciesChanged)
      result.nextSteps.push(`Run "${pm} install": the dependencies changed.`);
    if (result.tablesChanged.length > 0) {
      result.nextSteps.push(
        `Run "morojs-stacks migrate": tables changed (${result.tablesChanged.join(', ')}).`
      );
    }
    if (result.envAdded.length > 0)
      result.nextSteps.push(`New keys were added to .env: ${result.envAdded.join(', ')}.`);
    if (envRemoved.length > 0) {
      result.nextSteps.push(
        `${envRemoved.join(', ')} ${envRemoved.length === 1 ? 'is' : 'are'} no longer used; remove from .env if you like.`
      );
    }
    if (result.upgradeSections) {
      result.nextSteps.push(
        result.upgradeSections.length > 0
          ? `Read modules/${name}/UPGRADE.md: sections for ${result.upgradeSections.join(', ')}.`
          : `${name} ships UPGRADE.md; read it for notes on ${to}.`
      );
    }
    return result;
  });
}

/** Installed modules with the latest version their source offers. */
export async function listUpdates(options: { cwd?: string } = {}): Promise<UpdateListEntry[]> {
  const cwd = resolve(options.cwd ?? process.cwd());
  return withProject(cwd, async project => {
    const indexes = new Map<string, Awaited<ReturnType<typeof fetchRegistryIndex>>>();
    const out: UpdateListEntry[] = [];
    for (const m of project.modules) {
      if (!m.locked) continue;
      const entry: UpdateListEntry = {
        name: m.name,
        installed: m.locked.version,
        updatable: false,
      };
      try {
        const { source } = m.locked;
        if (source.type === 'registry') {
          const location = registryLocation(source.registry, project.stack.registries);
          if (!indexes.has(location)) indexes.set(location, await fetchRegistryIndex(location));
          const found = indexes.get(location)!.modules.find(x => x.name === m.name);
          if (!found) entry.error = 'not in the registry';
          else {
            // The highest version this kit can run; a newer one is listed, not offered.
            const plan = await planVersions(location, m.name, kitVersion(), found);
            entry.latest = plan.chosen ?? found.latest;
            if (plan.skipped) entry.newer = plan.skipped;
          }
        } else {
          entry.latest = (
            await fetchTarget(m.name, m.locked, project, undefined, cwd)
          ).payload.manifest.version;
        }
        entry.updatable = entry.latest !== undefined && semver.gt(entry.latest, entry.installed);
      } catch (err) {
        entry.error = (err as Error).message;
      }
      out.push(entry);
    }
    return out;
  });
}
