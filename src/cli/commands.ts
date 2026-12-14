// The thin commands: add, remove, gen, status, diff, list and registry build.
import { resolve } from 'node:path';
import { CommandFailedError, InputError } from './errors.js';
import { gen, type GenResult } from './gen/index.js';
import { addModules, removeModules, type AddResult, type RemoveResult } from './install.js';
import { detectPackageManager, installDependencies } from './proc.js';
import type { PackageManager } from './types.js';
import { findProjectRoot, loadProject } from './project.js';
import { kitVersion } from './resolve.js';
import { buildRegistry } from './registry/build.js';
import { fetchRegistryIndex, planVersions, registryLocation } from './registry/source.js';
import { resolveRegistry, storableRegistry, withProject } from './registries.js';
import { diffModule, moduleStatus, type FileStatus } from './status.js';
import type { RegistryIndexModule } from './types.js';
import { DEFAULT_REGISTRY } from './types.js';

interface Base {
  cwd?: string;
  onProgress?: (message: string) => void;
}

export interface AddCommandOptions extends Base {
  modules: string[];
  registry?: string;
  force?: boolean;
  /** Swap an installed provider for a new provider of the same capability. */
  replace?: boolean;
  /** Name the CLI is run as, for commands quoted in refusals. */
  programName?: string;
  /** Skip the package manager's install. */
  noInstall?: boolean;
}
export interface AddCommandResult extends AddResult {
  gen: GenResult;
  install?: { command: string; ms: number };
}

export async function add(options: AddCommandOptions): Promise<AddCommandResult> {
  const cwd = resolve(options.cwd ?? process.cwd());
  if (options.modules.length === 0) throw new InputError('Name at least one module to add.');
  return withProject(cwd, async project => {
    const registry = options.registry
      ? await resolveRegistry(storableRegistry(options.registry, cwd))
      : undefined;
    const added = await addModules(project, options.modules, {
      cwd,
      registry,
      force: options.force,
      replace: options.replace,
      programName: options.programName,
    });
    const generated = await gen(added.project);
    const result: AddCommandResult = {
      installed: added.installed,
      envAdded: added.envAdded,
      notes: added.notes,
      replaced: added.replaced,
      envLeft: added.envLeft,
      gen: generated,
    };
    if (!options.noInstall) {
      const pm = project.stack.packageManager ?? detectPackageManager();
      const fresh = added.installed
        .filter(i => !added.replaced.some(r => r.by === i.name))
        .map(i => i.name);
      const done = [
        ...(fresh.length > 0 ? [`Installed ${fresh.join(', ')}`] : []),
        ...added.replaced.map(r => `Replaced ${r.removed} with ${r.by}`),
      ].join('; ');
      result.install = await installAfterWrite(project.root, pm, done);
    }
    return result;
  });
}

/** Runs the dependency install after the project files were written, and says so if it fails. */
async function installAfterWrite(
  root: string,
  pm: PackageManager,
  done: string
): Promise<{ command: string; ms: number }> {
  try {
    return await installDependencies(root, pm);
  } catch (err) {
    if (!(err instanceof CommandFailedError)) throw err;
    throw new CommandFailedError(
      `${done}. The project files are updated; only the dependency install failed.\n${err.message}`,
      err.output,
      `Fix the cause above, then run "${pm} install" in the project to finish.`
    );
  }
}

export interface RemoveCommandOptions extends Base {
  modules: string[];
  noInstall?: boolean;
}
export interface RemoveCommandResult extends RemoveResult {
  gen: GenResult;
  install?: { command: string; ms: number };
}

export async function remove(options: RemoveCommandOptions): Promise<RemoveCommandResult> {
  const cwd = resolve(options.cwd ?? process.cwd());
  if (options.modules.length === 0) throw new InputError('Name at least one module to remove.');
  return withProject(cwd, async project => {
    const removed = await removeModules(project, options.modules);
    const result: RemoveCommandResult = {
      removed: removed.removed,
      envLeft: removed.envLeft,
      gen: await gen(removed.project),
    };
    if (!options.noInstall) {
      result.install = await installAfterWrite(
        project.root,
        project.stack.packageManager ?? detectPackageManager(),
        `Removed ${removed.removed.join(', ')}`
      );
    }
    return result;
  });
}

export interface GenCommandResult {
  result: GenResult;
  check: boolean;
  /** False in check mode when any file would change. */
  upToDate: boolean;
}

export async function genCommand(
  options: Base & { check?: boolean } = {}
): Promise<GenCommandResult> {
  return withProject(resolve(options.cwd ?? process.cwd()), async project => {
    const result = await gen(project, { check: options.check });
    const upToDate = result.written.length === 0 && result.deleted.length === 0;
    return { result, check: options.check === true, upToDate };
  });
}

export interface ModuleStatus {
  name: string;
  changes: FileStatus[];
}
export interface StatusResult {
  modules: ModuleStatus[];
  /** Module folders with no lockfile entry, so there is nothing to compare them with. */
  unrecorded: string[];
  changed: boolean;
}

export async function status(options: Base & { module?: string } = {}): Promise<StatusResult> {
  return withProject(resolve(options.cwd ?? process.cwd()), async project => {
    const selected = options.module
      ? project.modules.filter(m => m.name === options.module)
      : project.modules;
    if (options.module && selected.length === 0) {
      throw new InputError(`"${options.module}" is not installed.`);
    }
    const modules: ModuleStatus[] = [];
    const unrecorded: string[] = [];
    for (const m of selected) {
      if (!m.locked) unrecorded.push(m.name);
      else modules.push({ name: m.name, changes: await moduleStatus(project, m.name) });
    }
    return { modules, unrecorded, changed: modules.some(m => m.changes.length > 0) };
  });
}

export async function diff(options: Base & { module: string }): Promise<string> {
  const cwd = resolve(options.cwd ?? process.cwd());
  return withProject(cwd, async project => {
    if (!project.modules.some(m => m.name === options.module)) {
      throw new InputError(`"${options.module}" is not installed.`);
    }
    return diffModule(project, options.module, { registries: project.stack.registries, cwd });
  });
}

export interface ListedModule extends RegistryIndexModule {
  installed: boolean;
  installedVersion?: string;
  /** The version this kit would install: the highest one it can run. */
  installable?: string;
  /** A newer version that needs another kit, with the range it needs. */
  newer?: { version: string; range: string };
}
export interface ListResult {
  registries: {
    name: string;
    location: string;
    modules: ListedModule[];
    stacks: { name: string; title?: string; description: string }[];
  }[];
}

export async function list(options: Base & { registry?: string } = {}): Promise<ListResult> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const root = findProjectRoot(cwd);
  const project = root ? await loadProject(root) : undefined;
  const wanted: Record<string, string> = options.registry
    ? { [options.registry]: storableRegistry(options.registry, cwd) }
    : (project?.stack.registries ?? { default: DEFAULT_REGISTRY });
  const registries: ListResult['registries'] = [];
  for (const [name, value] of Object.entries(wanted)) {
    const location = await resolveRegistry(registryLocation(value, wanted));
    const index = await fetchRegistryIndex(location);
    registries.push({
      name,
      location: value,
      stacks: index.stacks,
      modules: await Promise.all(
        index.modules.map(async m => {
          const here = project?.modules.find(i => i.name === m.name);
          let choice: Awaited<ReturnType<typeof planVersions>> = {};
          try {
            choice = await planVersions(location, m.name, kitVersion(), m);
          } catch {
            // A version that cannot be read is not offered; the entry still lists.
          }
          return {
            ...m,
            installed: here !== undefined,
            ...(here ? { installedVersion: here.manifest.version } : {}),
            ...(choice.chosen ? { installable: choice.chosen } : {}),
            ...(choice.skipped ? { newer: choice.skipped } : {}),
          };
        })
      ),
    });
  }
  return { registries };
}

export async function registryBuild(options: {
  from: string;
  out: string;
}): Promise<{ modules: string[]; stacks: string[] }> {
  return buildRegistry({ from: resolve(options.from), out: resolve(options.out) });
}
