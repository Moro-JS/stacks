// `create`: scaffold the base template, install the selection, regenerate, install dependencies.
import { existsSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { HOST_ENV_KEYS, KIT_ENV_KEYS } from '../kit/index.js';
import { InputError, UsageError } from './errors.js';
import { generateFirstMigration } from './migrate.js';
import { gen, projectValues, type GenResult } from './gen/index.js';
import { addModules, type AddResult } from './install.js';
import { packLinks, type LinkResult } from './link.js';
import { detectPackageManager, installDependencies } from './proc.js';
import { saveLockFile, saveStackFile } from './project.js';
import { fetchStack } from './registry/source.js';
import { resolveRegistry, storableRegistry, withProject } from './registries.js';
import { kitVersion } from './resolve.js';
import { assertProjectName, renderBaseTemplate } from './template.js';
import {
  DEFAULT_REGISTRY,
  PROJECT_DIALECTS,
  type PackageManager,
  type ProjectDialect,
  type StackFile,
} from './types.js';

export interface CreateOptions {
  name: string;
  database?: ProjectDialect;
  /** Name shown in hints (default `morojs-stacks`). */
  programName?: string;
  /** A stack from the registry. Mutually exclusive with `modules`. */
  stack?: string;
  /** Module specs (names, name@version, URLs or paths). */
  modules?: string[];
  packageManager?: PackageManager;
  /** URL, local registry folder or `bundled`; default is the public registry. */
  registry?: string;
  /** Skip the package manager's install. */
  install?: boolean;
  /** Use local checkouts of this package, `@morojs/moro` and `@morojs/client`. */
  link?: boolean;
  linkMoro?: string;
  linkClient?: string;
  /** Parent folder; default is the working directory. */
  cwd?: string;
  /** Receives one line per step and the package manager's output. */
  onProgress?: (message: string) => void;
  env?: NodeJS.ProcessEnv;
}

export interface CreateResult {
  root: string;
  name: string;
  packageManager: PackageManager;
  database: ProjectDialect;
  /** Everything installed, providers and modules brought in automatically included. */
  installed: AddResult['installed'];
  notes: string[];
  gen: GenResult;
  install?: { command: string; ms: number };
  /** The first migration, generated after the install; absent with --no-install. */
  migration?: string;
  link?: LinkResult;
  nextSteps: string[];
}

// What a first .env sets, with the defaults taken from the kit. The other keys the kit reads
// (TRUST_PROXY, the shutdown timings) are documented in .env.example and default safely.
const ENV_KEYS = { ...KIT_ENV_KEYS, ...HOST_ENV_KEYS };
const KIT_ENV = ['APP_URL', 'PORT', 'HEALTH_PORT', 'LOG_LEVEL', 'API_INTERNAL_URL'].map(
  key => `${key}=${ENV_KEYS[key].default}`
);

async function assertTargetFree(root: string): Promise<void> {
  if (!existsSync(root)) return;
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    throw new InputError(`${root} exists and is not a folder.`);
  }
  if (entries.length > 0) {
    throw new InputError(
      `${root} already exists and is not empty.`,
      'Choose another name, or remove the folder first.'
    );
  }
}

export async function createProject(options: CreateOptions): Promise<CreateResult> {
  const say = options.onProgress ?? (() => undefined);
  const cwd = resolve(options.cwd ?? process.cwd());
  assertProjectName(options.name);
  if (!options.database) {
    throw new UsageError('A database is required.', 'Pass --database postgres, mysql or sqlite.');
  }
  if (!PROJECT_DIALECTS.includes(options.database)) {
    throw new UsageError(
      `Unknown database "${String(options.database)}".`,
      'Use postgres, mysql or sqlite.'
    );
  }
  if (options.stack && options.modules?.length) {
    throw new UsageError('Give either a stack or a list of modules, not both.');
  }
  const pm = options.packageManager ?? detectPackageManager(options.env);
  if (pm !== 'pnpm' && pm !== 'npm') {
    throw new UsageError(`Unknown package manager "${String(pm)}".`, 'Use pnpm or npm.');
  }
  const root = join(cwd, options.name);
  await assertTargetFree(root);

  const registryValue = storableRegistry(options.registry ?? DEFAULT_REGISTRY, cwd);
  const selection: { providers: string[]; modules: string[] } = {
    providers: [],
    modules: options.modules ?? [],
  };
  if (options.stack) {
    let stack;
    try {
      stack = await fetchStack(await resolveRegistry(registryValue), options.stack);
    } catch (err) {
      throw new InputError(
        `Unknown stack "${options.stack}": ${(err as Error).message}`,
        `Run "${options.programName ?? 'morojs-stacks'} list" to see the stacks in the registry.`
      );
    }
    selection.providers = Object.values(stack.providers);
    selection.modules = stack.modules;
  }

  let link: LinkResult | undefined;
  if (options.link) {
    say('Packing local checkouts');
    link = await packLinks({
      root,
      moro: options.linkMoro,
      client: options.linkClient,
      env: options.env,
      packageManager: pm,
    });
  }

  say(`Creating ${root}`);
  const files = renderBaseTemplate({
    name: options.name,
    packageManager: pm,
    database: options.database,
    overrides: link?.overrides,
  });
  for (const [rel, content] of Object.entries(files)) {
    const target = join(root, rel);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  const stack: StackFile = {
    name: options.name,
    stacks: kitVersion(),
    packageManager: pm,
    database: options.database,
    providers: {},
    modules: [],
    registries: { default: registryValue },
  };
  await saveStackFile(root, stack);
  await saveLockFile(root, { lockfileVersion: 1, modules: {} });
  // Secrets are appended to this file later, so it is private to the user from the start.
  await writeFile(join(root, '.env'), `${KIT_ENV.join('\n')}\n`, { mode: 0o600 });

  const specs = [
    ...new Set([
      `db-${options.database}`,
      'queue-db',
      ...selection.providers,
      ...selection.modules,
    ]),
  ];
  say(`Installing ${specs.join(', ')}`);
  const { added, generated } = await withProject(root, async project => {
    const added = await addModules(project, specs, { cwd, registry: 'default' });
    // The project's own deploy settings: written once, here, and never regenerated.
    // A SQLite project has no chart, so it has no values to keep.
    if (options.database !== 'sqlite') {
      await mkdir(join(root, 'deploy'), { recursive: true });
      await writeFile(join(root, 'deploy/values.yaml'), projectValues(added.project), {
        flag: 'wx',
      });
    }
    return { added, generated: await gen(added.project) };
  });

  const install = options.install !== false;
  const result: CreateResult = {
    root,
    name: options.name,
    packageManager: pm,
    database: options.database,
    installed: added.installed,
    notes: [...(link?.notes ?? []), ...added.notes],
    gen: generated,
    link,
    nextSteps: [`cd ${options.name}`, ...(install ? [] : [`${pm} install`]), `${pm} run dev`],
  };
  if (install) {
    say(`Running ${pm} install`);
    result.install = await installDependencies(root, pm);
    // The first migration needs drizzle-kit, which the install just provided, and no database.
    say('Generating the first migration');
    result.migration = await generateFirstMigration(root);
  } else {
    result.notes.push(
      'No migration exists yet: "migrate" (and "dev") will create the first one once dependencies are installed.'
    );
  }
  return result;
}
