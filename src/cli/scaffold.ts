// The scaffolder — turns a stack + options into a real, owned, runnable project
// on disk. Composes the base project files with the stack's template output.
import { mkdir, writeFile, readdir } from 'node:fs/promises';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StackRuntime } from '../contract/types.js';
import { getStackEntry, STACK_NAMES } from '../stacks/registry.js';
import { addModule } from './add.js';
import type { GeneratedFile, PackageManager, ScaffoldContext, ScaffoldDatabase } from './types.js';
import { buildBaseFiles, baseDevDependencies, type BaseProjectInputs } from './base-project.js';
import { VERSIONS, DATABASE_DRIVERS, toCaret } from './versions.js';

export interface ScaffoldOptions {
  /** Project name (also the npm package name + directory). Use '.' for cwd. */
  projectName: string;
  /** Which stack to scaffold. */
  stack: string;
  /** Target runtime. Default 'node'. */
  runtime?: StackRuntime;
  /** Database selection. Default 'none'. */
  database?: ScaffoldDatabase;
  /** Package manager. Default 'npm'. */
  packageManager?: PackageManager;
  /** Directory to create the project in. Default process.cwd(). */
  targetDir?: string;
  /** Overwrite a non-empty target directory. Default false. */
  force?: boolean;
  /**
   * Point `@morojs/stacks` at this local package via a `file:` reference instead
   * of the npm version. Use for local/pre-publish testing (before `@morojs/stacks`
   * is published, `npm install` would 404 on the version range).
   */
  link?: boolean;
}

/** Absolute path to this installed `@morojs/stacks` package root (dist/cli -> root). */
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * The local on-disk path of `@morojs/moro` IF this package resolves it to a local
 * checkout (its node_modules entry is a symlink — a moro+stacks dev setup). Returns
 * undefined for a normal npm-installed moro, so `--link` only links moro when it's
 * genuinely local.
 */
function localLinkedMoro(): string | undefined {
  try {
    const link = join(PACKAGE_ROOT, 'node_modules', '@morojs', 'moro');
    if (lstatSync(link).isSymbolicLink()) return realpathSync(link);
  } catch {
    // No local moro symlink — fall through to the npm version.
  }
  return undefined;
}

export interface ScaffoldPlan {
  files: GeneratedFile[];
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  scripts: Record<string, string>;
  env: Record<string, string>;
  postInstallNotes: string[];
}

export interface ScaffoldOutcome extends ScaffoldPlan {
  projectDir: string;
  stack: string;
}

function mapDatabaseOption(
  database: ScaffoldDatabase
): { type: string; connection: object } | undefined {
  if (database === 'none') return undefined;
  return { type: database, connection: {} };
}

/**
 * Compute the full set of files + deps for a scaffold WITHOUT touching disk.
 * Pure and deterministic — used by tests and by {@link scaffoldStack}.
 */
export function planScaffold(options: ScaffoldOptions): ScaffoldPlan {
  const entry = getStackEntry(options.stack);
  if (!entry) {
    throw new Error(
      `Unknown stack "${options.stack}". Available stacks: ${STACK_NAMES.join(', ')}.`
    );
  }

  const ctx: ScaffoldContext = {
    projectName: options.projectName === '.' ? 'app' : options.projectName,
    runtime: options.runtime ?? 'node',
    database: options.database ?? 'none',
    packageManager: options.packageManager ?? 'npm',
    stackVersion: VERSIONS.stacks,
    moroVersion: VERSIONS.moro,
  };

  // Stack peer deps, made database-aware so e.g. auth/saas pull the right driver.
  const dbOption = mapDatabaseOption(ctx.database);
  const describeOptions = dbOption ? { database: dbOption } : {};
  const described = entry.factory(describeOptions).describe();

  const dependencies: Record<string, string> = {
    '@morojs/moro': VERSIONS.moro,
    '@morojs/stacks': VERSIONS.stacks,
    // Zod is MoroJS's first-class validator (re-exported as `z`) and the scaffolded
    // example modules use it, so every generated project depends on it.
    zod: VERSIONS.zod,
  };
  for (const peer of described.peerDependencies) {
    dependencies[peer.name] = toCaret(peer.version);
  }

  // The explicitly-chosen database driver (the user may use it in their own code).
  const driver = DATABASE_DRIVERS[ctx.database];
  if (driver) dependencies[driver.name] = driver.version;

  // Local/pre-publish testing: resolve `@morojs/stacks` to this package on disk.
  if (options.link) {
    dependencies['@morojs/stacks'] = `file:${PACKAGE_ROOT}`;
    // If this @morojs/stacks install resolves @morojs/moro to a local checkout (its
    // node_modules entry is a symlink — i.e. a moro+stacks dev setup), link that too,
    // so local test apps pick up unpublished moro changes. A normal npm-installed moro
    // isn't a symlink, so this no-ops for ordinary `--link` users.
    const localMoro = localLinkedMoro();
    if (localMoro) dependencies['@morojs/moro'] = `file:${localMoro}`;
  }

  const template = entry.template(ctx);
  Object.assign(dependencies, template.dependencies);

  const devDependencies: Record<string, string> = {
    ...baseDevDependencies(),
    ...template.devDependencies,
  };

  const env: Record<string, string> = { ...template.env };

  const baseInputs: BaseProjectInputs = {
    ...ctx,
    stackName: entry.name,
    dependencies,
    devDependencies,
    scripts: template.scripts,
    env,
  };

  const files: GeneratedFile[] = [...buildBaseFiles(baseInputs), ...template.files];

  return {
    files,
    dependencies,
    devDependencies,
    scripts: template.scripts,
    env,
    postInstallNotes: template.postInstallNotes ?? [],
  };
}

/** Scaffold a project to disk. Returns the plan plus the resolved project dir. */
export async function scaffoldStack(options: ScaffoldOptions): Promise<ScaffoldOutcome> {
  const plan = planScaffold(options);
  const targetDir = options.targetDir ?? process.cwd();
  const projectDir =
    options.projectName === '.' ? resolve(targetDir) : resolve(targetDir, options.projectName);

  if (existsSync(projectDir)) {
    const entries = await readdir(projectDir).catch(() => []);
    if (entries.length > 0 && !options.force) {
      throw new Error(
        `Target directory "${projectDir}" is not empty. Use force to scaffold anyway.`
      );
    }
  }

  for (const file of plan.files) {
    const fullPath = join(projectDir, file.path);
    await mkdir(dirname(fullPath), { recursive: true });
    await writeFile(fullPath, file.content);
  }

  // Compose the stack's functional modules (e.g. auth/saas pull in the real `auth`
  // module): copies the module source, merges its deps + env, and wires the entry.
  const entry = getStackEntry(options.stack);
  for (const moduleName of entry?.modules ?? []) {
    await addModule({ module: moduleName, projectDir, force: true });
  }

  return { ...plan, projectDir, stack: options.stack };
}
