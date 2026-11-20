// `add <module>` — copy a real, functional module into an existing project, merge
// its deps + env, and wire it into the app entry. The inverse philosophy of a
// stack: instead of scaffolding a whole app, you grow one feature at a time.
import { mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { getModuleManifest, MODULE_NAMES } from './modules.js';
import { addMoroImports, applyAppOption, lastImportLine } from './app-entry.js';
import type { AddOutcome, ModuleAppOption } from './module-types.js';

export interface AddOptions {
  /** Module to add (e.g. `auth`). */
  module: string;
  /** Project root. Default process.cwd(). */
  projectDir?: string;
  /** Overwrite an already-added module. Default false. */
  force?: boolean;
  /** Override the package templates dir (mainly for tests). */
  templatesRoot?: string;
}

/**
 * Manifest value for a secret each project must own. `add` writes a freshly
 * generated value to `.env` in its place, so no two projects (and no public
 * template) share a signing secret.
 */
export const SECRET_PLACEHOLDER = 'change-me-to-a-long-random-string';

function withGeneratedSecrets(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).map(([key, value]) => [
      key,
      value === SECRET_PLACEHOLDER ? randomBytes(32).toString('hex') : value,
    ])
  );
}

/** Absolute path to this package's `templates` dir (dist/cli -> root -> templates). */
function packageTemplatesDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, '..', '..', 'templates');
}

function mergeEnv(
  existing: string,
  env: Record<string, string>
): { content: string; added: string[] } {
  const present = new Set(
    existing
      .split('\n')
      .map(l => l.split('=')[0].trim())
      .filter(Boolean)
  );
  const added: string[] = [];
  const lines: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (present.has(key)) continue;
    lines.push(`${key}=${value}`);
    added.push(key);
  }
  if (lines.length === 0) return { content: existing, added };
  const sep = existing.length && !existing.endsWith('\n') ? '\n' : '';
  return { content: `${existing}${sep}${lines.join('\n')}\n`, added };
}

/** Inject import + setup lines into the app entry. Returns the new source or null if not wireable. */
function injectWiring(source: string, imports: string[], setup: string[]): string | null {
  // Already wired?
  if (imports.every(line => source.includes(line))) return source;

  const lines = source.split('\n');

  // imports -> after the last top-level import statement.
  const lastImport = lastImportLine(lines);
  if (lastImport === -1) return null;
  lines.splice(lastImport + 1, 0, ...imports);

  // setup -> immediately before `app.listen(` or `export default app.getHandler()`.
  let anchor = lines.findIndex(l => /\bapp\.listen\s*\(/.test(l));
  if (anchor === -1) anchor = lines.findIndex(l => /app\.getHandler\s*\(/.test(l));
  if (anchor === -1) return null;
  lines.splice(anchor, 0, '// Added by `morojs add`', ...setup, '');

  return lines.join('\n');
}

/** The `createApp(...)` call a module option asks for, as shown in the notes. */
function appOptionCall(option: ModuleAppOption): string {
  return `createApp({ ${option.key}: ${option.value} })`;
}

/** The same call, plus where the names its value uses are imported from. */
function appOptionByHand(option: ModuleAppOption): string {
  const names = option.moroImports ?? [];
  const from = names.length ? ` (import ${names.join(', ')} from '@morojs/moro')` : '';
  return `${appOptionCall(option)}${from}`;
}

export async function addModule(options: AddOptions): Promise<AddOutcome> {
  const manifest = getModuleManifest(options.module);
  if (!manifest) {
    throw new Error(`Unknown module "${options.module}". Available: ${MODULE_NAMES.join(', ')}.`);
  }

  const projectDir = resolve(options.projectDir ?? process.cwd());

  // Safety: refuse to add a module INTO the @morojs/stacks package itself. Running
  // `add` from the package root (instead of inside a generated app) would pollute the
  // package's own src/modules and package.json — catch that mistake before any writes.
  const guardPkgPath = join(projectDir, 'package.json');
  if (existsSync(guardPkgPath)) {
    let guardName: unknown;
    try {
      guardName = JSON.parse(await readFile(guardPkgPath, 'utf8'))?.name;
    } catch {
      // A malformed package.json is the user's to fix; don't block on it here.
    }
    if (guardName === '@morojs/stacks') {
      throw new Error(
        'Refusing to add a module into the @morojs/stacks package itself. cd into your ' +
          'generated app first (e.g. `cd my-app`), or create one with `morojs-stacks new <name> --stack=api`.'
      );
    }
  }

  const templatesDir = options.templatesRoot ?? packageTemplatesDir();
  const moduleSrcDir = join(templatesDir, 'modules', options.module);
  if (!existsSync(moduleSrcDir)) {
    throw new Error(
      `Could not locate module source at ${moduleSrcDir}. Ensure @morojs/stacks is installed with its templates.`
    );
  }

  const destDir = join(projectDir, 'src', 'modules', options.module);
  if (existsSync(destDir) && !options.force) {
    throw new Error(
      `src/modules/${options.module} already exists. Re-run with force to overwrite.`
    );
  }

  // 1. Copy the module source files.
  const files = await readdir(moduleSrcDir);
  const written: string[] = [];
  await mkdir(destDir, { recursive: true });
  for (const file of files) {
    const content = await readFile(join(moduleSrcDir, file), 'utf8');
    await writeFile(join(destDir, file), content);
    written.push(join('src', 'modules', options.module, file));
  }

  // 2. Merge dependencies + devDependencies into package.json.
  const pkgPath = join(projectDir, 'package.json');
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
    pkg.dependencies = pkg.dependencies ?? {};
    for (const [name, version] of Object.entries(manifest.dependencies)) {
      if (!pkg.dependencies[name]) pkg.dependencies[name] = version;
    }
    if (manifest.devDependencies) {
      pkg.devDependencies = pkg.devDependencies ?? {};
      for (const [name, version] of Object.entries(manifest.devDependencies)) {
        if (!pkg.devDependencies[name]) pkg.devDependencies[name] = version;
      }
    }
    await writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
  }

  // 3. Append env keys to .env and .env.example.
  const envKeys: string[] = [];
  for (const [envFile, blank] of [
    ['.env', false],
    ['.env.example', true],
  ] as const) {
    const p = join(projectDir, envFile);
    if (!existsSync(p)) continue;
    const current = await readFile(p, 'utf8');
    const env = blank
      ? Object.fromEntries(Object.keys(manifest.env).map(k => [k, '']))
      : withGeneratedSecrets(manifest.env);
    const { content, added } = mergeEnv(current, env);
    if (added.length) {
      await writeFile(p, content);
      if (envFile === '.env') envKeys.push(...added);
    }
  }

  // 4. Wire the app entry: imports + setup lines, then any option the module
  //    needs on the createApp(...) call.
  let wired = false;
  const appOptions: AddOutcome['appOptions'] = [];
  const optionNotes: string[] = [];
  const entryPath = join(projectDir, 'src', 'index.ts');
  const entry = existsSync(entryPath) ? await readFile(entryPath, 'utf8') : undefined;
  let updated = entry;
  if (entry !== undefined) {
    const withWiring = injectWiring(entry, manifest.wiring.imports, manifest.wiring.setup);
    if (withWiring !== null) {
      updated = withWiring;
      wired = true;
    }
  }
  for (const option of manifest.wiring.appOptions ?? []) {
    const edit: ReturnType<typeof applyAppOption> =
      updated === undefined
        ? { state: 'manual', reason: 'no-call' }
        : applyAppOption(updated, option);
    appOptions.push({ key: option.key, state: edit.state });
    if (edit.state === 'added') {
      updated = addMoroImports(edit.source, option.moroImports ?? []);
      optionNotes.push(`src/index.ts now creates the app with ${appOptionCall(option)}.`);
    } else if (edit.state === 'kept') {
      // The entry's own value stays. Say so unless it already is the module's.
      if (!edit.same) {
        optionNotes.push(
          `src/index.ts already passes \`${option.key}\` to createApp() and was left as it is. ` +
            `This module is built for ${appOptionByHand(option)}: the notes below assume it.`
        );
      }
    } else if (edit.reason === 'no-call') {
      optionNotes.push(
        `No createApp(...) call found in src/index.ts, so \`${option.key}\` was not set. ` +
          `This module needs an app created with ${appOptionByHand(option)}.`
      );
    } else {
      optionNotes.push(
        `Could not edit the createApp(...) call in src/index.ts. ` +
          `Create the app with ${appOptionByHand(option)}.`
      );
    }
  }
  if (updated !== undefined && updated !== entry) await writeFile(entryPath, updated);

  const notes = [...optionNotes, ...(manifest.postAddNotes ?? [])];
  if (!wired) {
    notes.unshift(
      'Could not auto-wire your app entry. Add these lines to src/index.ts:',
      ...manifest.wiring.imports,
      ...manifest.wiring.setup
    );
  }

  return {
    module: options.module,
    written,
    dependencies: manifest.dependencies,
    envKeys,
    wired,
    appOptions,
    notes,
  };
}
