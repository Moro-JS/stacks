// Installing and removing modules: resolve, validate the whole selection, then write.
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import type { Manifest } from '../kit/manifest.js';
import { mergeEnvKeys } from './envfile.js';
import { loadProject, saveLockFile, saveStackFile } from './project.js';
import { SQLITE_URL } from './sqlite.js';
import {
  fetchRegistryIndex,
  registryLocation,
  resolveModule,
  skippedNotice,
  type ResolveContext,
} from './registry/source.js';
import { KIT_PROVIDED, KIT_REQUIRED, checkSelection, kitVersion } from './resolve.js';
import type {
  LockedModule,
  ModulePayload,
  ModuleSource,
  Project,
  RegistryIndexModule,
} from './types.js';

export interface AddOptions {
  /** Registry for bare names and for provider lookup; `default` when omitted. */
  registry?: string;
  /** Reinstall modules that are already installed. */
  force?: boolean;
  /** Swap an installed module for a new one that provides the same capability. */
  replace?: boolean;
  /** Name the CLI is run as, for the commands quoted in refusals. */
  programName?: string;
  /** Install a provider for each required capability that has none (default true). */
  resolveProviders?: boolean;
  /** Base for relative path specs (default: the process's working directory). */
  cwd?: string;
  /** The kit version to choose module versions for; this package's own when omitted (tests set it). */
  kit?: string;
}

export interface AddResult {
  installed: { name: string; version: string; source: ModuleSource }[];
  /** Keys appended to `.env`. */
  envAdded: string[];
  notes: string[];
  /** Installed modules swapped out for a new provider of the same capability. */
  replaced: { removed: string; by: string; capabilities: string[] }[];
  /** Env keys the swapped-out modules declared; they stay in `.env`. */
  envLeft: string[];
}

export interface RemoveResult {
  removed: string[];
  /** Env keys the removed modules declared; they stay in `.env`. */
  envLeft: string[];
}

/** A refusal that lists every reason, so the user can fix them in one go. */
export class InstallError extends Error {
  readonly problems: string[];
  constructor(title: string, problems: string[]) {
    super(`${title}:\n${problems.map(p => `  - ${p}`).join('\n')}`);
    this.name = 'InstallError';
    this.problems = problems;
  }
}

const MAX_PROVIDER_ROUNDS = 10;

/** Modules in the registry that provide `capability` for this dialect (empty `databases` = any). */
function candidatesFor(
  index: { modules: RegistryIndexModule[] },
  capability: string,
  dialect: string
): RegistryIndexModule[] {
  return index.modules.filter(
    m =>
      m.provides.includes(capability) && (m.databases.length === 0 || m.databases.includes(dialect))
  );
}

function unmetCapabilities(manifests: readonly Manifest[]): string[] {
  const provided = new Set(manifests.flatMap(m => m.provides as string[]));
  const missing = new Set<string>();
  if (manifests.length > 0) {
    for (const cap of KIT_REQUIRED) if (!provided.has(cap)) missing.add(cap);
  }
  for (const m of manifests) {
    for (const cap of m.requires) {
      if (!KIT_PROVIDED.includes(cap) && !provided.has(cap)) missing.add(cap);
    }
  }
  return [...missing].sort();
}

interface Resolved {
  payload: ModulePayload;
  source: ModuleSource;
}

export async function addModules(
  startProject: Project,
  specs: readonly string[],
  options: AddOptions = {}
): Promise<AddResult & { project: Project }> {
  let project = startProject;
  const context: ResolveContext = {
    registries: project.stack.registries,
    cwd: resolve(options.cwd ?? process.cwd()),
    registry: options.registry,
    projectRoot: project.root,
    kit: options.kit,
  };
  const notes: string[] = [];
  const incoming = new Map<string, Resolved>();

  const take = async (spec: string, why?: string): Promise<void> => {
    const resolved = await resolveModule(spec, context);
    const name = resolved.payload.manifest.name;
    if (incoming.has(name)) throw new InstallError('Cannot install', [`"${name}" was given twice`]);
    incoming.set(name, resolved);
    if (why) notes.push(`Added "${name}" (${resolved.payload.manifest.kind}) because ${why}.`);
    // A newer version this kit cannot run was left alone: one line, with how to get it.
    if (resolved.skipped) {
      notes.push(
        skippedNotice(
          name,
          resolved.payload.manifest.version,
          resolved.skipped,
          context.kit ?? kitVersion()
        )
      );
    }
  };
  for (const spec of specs) await take(spec);

  const problems: string[] = [];
  for (const [name] of incoming) {
    const exists =
      project.modules.some(m => m.name === name) || existsSync(join(project.root, 'modules', name));
    if (exists && !options.force) {
      problems.push(`"${name}" is already installed; pass --force to reinstall it`);
    }
  }

  // An installed module that provides what a new one provides is swapped out with --replace.
  const swaps = new Map<string, { by: string; capabilities: string[] }>();
  const program = options.programName ?? 'morojs-stacks';
  for (const [name, r] of incoming) {
    for (const cap of r.payload.manifest.provides) {
      const holder = project.modules.find(
        m => m.name !== name && !incoming.has(m.name) && m.manifest.provides.includes(cap)
      );
      if (!holder) continue;
      if (cap === 'db') {
        problems.push(
          `"db" is provided by ${holder.name}; the database cannot be swapped, because the project's dialect (${project.stack.database}) is fixed when it is created`
        );
      } else if (!options.replace) {
        problems.push(
          `"${cap}" is already provided by ${holder.name}. To swap it, run: ${program} add ${specs.join(' ')} --replace`
        );
      } else {
        const swap = swaps.get(holder.name) ?? { by: name, capabilities: [] };
        swap.capabilities.push(cap);
        swaps.set(holder.name, swap);
      }
    }
  }
  if (problems.length > 0) throw new InstallError('Cannot install', problems);

  const selection = () => [
    ...project.modules
      .filter(m => !incoming.has(m.name) && !swaps.has(m.name))
      .map(m => m.manifest),
    ...[...incoming.values()].map(r => r.payload.manifest),
  ];

  if (options.resolveProviders !== false) {
    const dialect = project.stack.database;
    let index: Awaited<ReturnType<typeof fetchRegistryIndex>> | undefined;
    for (let round = 0; round < MAX_PROVIDER_ROUNDS; round++) {
      const missing = unmetCapabilities(selection());
      if (missing.length === 0) break;
      try {
        index ??= await fetchRegistryIndex(
          registryLocation(context.registry ?? 'default', context.registries)
        );
      } catch (err) {
        throw new InstallError('Cannot install', [
          `no provider is installed for ${missing.map(c => `"${c}"`).join(', ')}, and the registry index could not be read: ${(err as Error).message}`,
        ]);
      }
      for (const cap of missing) {
        const found = candidatesFor(index, cap, dialect);
        if (found.length === 0) {
          problems.push(`no module in the registry provides "${cap}" for ${dialect}`);
        } else if (found.length > 1) {
          problems.push(
            `several registry modules provide "${cap}" for ${dialect} (${found.map(f => f.name).join(', ')}); install one explicitly`
          );
        } else if (!incoming.has(found[0].name)) {
          const needer = selection().find(m => m.requires.includes(cap as never))?.name;
          await take(
            found[0].name,
            needer ? `"${needer}" requires "${cap}"` : `the kit requires "${cap}"`
          );
        }
      }
      if (problems.length > 0) throw new InstallError('Cannot install', problems);
    }
  }

  const manifests = selection();
  const check = checkSelection(manifests, project.stack.database);
  if (check.problems.length > 0) throw new InstallError('Cannot install', check.problems);

  // Everything is valid; from here on we write. A swap removes the old provider first, exactly
  // as `remove` does, then the new one is installed on top of the result.
  let envLeft: string[] = [];
  if (swaps.size > 0) {
    const removed = await removeModules(project, [...swaps.keys()], {
      replacing: [...swaps.values()].flatMap(w => w.capabilities),
    });
    envLeft = removed.envLeft;
    project = removed.project;
  }
  const installOrder = check.order.filter(n => incoming.has(n));
  const lock = { ...project.lock, modules: { ...project.lock.modules } };
  const stack = {
    ...project.stack,
    providers: { ...project.stack.providers },
    modules: [...project.stack.modules],
  };
  const installed: AddResult['installed'] = [];

  for (const name of installOrder) {
    const { payload, source } = incoming.get(name)!;
    const dir = join(project.root, 'modules', name);
    if (existsSync(dir)) await rm(dir, { recursive: true, force: true });
    for (const file of payload.files) {
      const target = resolve(dir, file.path);
      if (!target.startsWith(dir + sep))
        throw new Error(`Refusing to write outside ${dir}: ${file.path}`);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, file.content);
    }
    const locked: LockedModule = {
      version: payload.manifest.version,
      source,
      integrity: payload.integrity,
      files: Object.fromEntries(payload.files.map(f => [f.path, f.sha256])),
    };
    lock.modules[name] = locked;
    if (payload.manifest.kind === 'provider') {
      stack.providers[payload.manifest.slot!] = name;
    } else if (!stack.modules.includes(name)) {
      stack.modules.push(name);
    }
    installed.push({ name, version: locked.version, source });
  }

  const envAdded = await mergeEnvKeys(
    project.root,
    installOrder.map(n => incoming.get(n)!.payload.manifest),
    stack.database === 'sqlite' ? { DATABASE_URL: SQLITE_URL } : {}
  );
  await saveLockFile(project.root, lock);
  await saveStackFile(project.root, stack);
  const replaced = [...swaps].map(([removed, w]) => ({ removed, ...w }));
  // A key the new modules declare too stays in use, so it is not "left behind".
  const stillUsed = new Set(
    installOrder.flatMap(n => Object.keys(incoming.get(n)!.payload.manifest.env))
  );
  envLeft = envLeft.filter(k => !stillUsed.has(k));
  return {
    installed,
    envAdded,
    notes,
    replaced,
    envLeft,
    project: await loadProject(project.root),
  };
}

export async function removeModules(
  project: Project,
  names: readonly string[],
  options: { replacing?: readonly string[] } = {}
): Promise<RemoveResult & { project: Project }> {
  const problems: string[] = [];
  const removing = new Set(names);
  for (const name of removing) {
    if (!project.modules.some(m => m.name === name)) problems.push(`"${name}" is not installed`);
  }
  const remaining = project.modules.filter(m => !removing.has(m.name));
  const provided = new Set(remaining.flatMap(m => m.manifest.provides as string[]));
  for (const gone of project.modules.filter(m => removing.has(m.name))) {
    for (const cap of gone.manifest.provides) {
      // A caller that is about to add another provider names the capability in `replacing`.
      if (provided.has(cap) || options.replacing?.includes(cap)) continue;
      const dependants = remaining.filter(m => m.manifest.requires.includes(cap)).map(m => m.name);
      if (dependants.length > 0) {
        problems.push(
          `cannot remove "${gone.name}": ${dependants.map(d => `"${d}"`).join(', ')} require${dependants.length === 1 ? 's' : ''} "${cap}", which only it provides`
        );
      }
      if (KIT_REQUIRED.includes(cap)) {
        const why = cap === 'queue' ? 'events and schedules' : 'data access';
        problems.push(
          `cannot remove "${gone.name}": the kit's ${why} require "${cap}", which only "${gone.name}" provides`
        );
      }
    }
  }
  if (problems.length > 0) throw new InstallError('Cannot remove', problems);

  const gone = project.modules.filter(m => removing.has(m.name));
  const lock = { ...project.lock, modules: { ...project.lock.modules } };
  const stack = { ...project.stack, providers: { ...project.stack.providers } };
  for (const m of gone) {
    await rm(m.dir, { recursive: true, force: true });
    delete lock.modules[m.name];
  }
  stack.modules = stack.modules.filter(n => !removing.has(n));
  for (const [slot, name] of Object.entries(stack.providers)) {
    if (removing.has(name)) delete stack.providers[slot];
  }
  await saveLockFile(project.root, lock);
  await saveStackFile(project.root, stack);
  const envLeft = [...new Set(gone.flatMap(m => Object.keys(m.manifest.env)))].sort();
  return { removed: gone.map(m => m.name), envLeft, project: await loadProject(project.root) };
}
