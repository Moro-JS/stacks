// `add <module>` — copy a real, functional module into an existing project, merge
// its deps + env, and wire it into the app entry. The inverse philosophy of a
// stack: instead of scaffolding a whole app, you grow one feature at a time.
import { mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { getModuleManifest, MODULE_NAMES } from './modules.js';
import type { AddOutcome } from './module-types.js';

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

  // imports -> after the last top-level import line.
  let lastImport = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^import\s/.test(lines[i])) lastImport = i;
  }
  if (lastImport === -1) return null;
  lines.splice(lastImport + 1, 0, ...imports);

  // setup -> immediately before `app.listen(` or `export default app.getHandler()`.
  let anchor = lines.findIndex(l => /\bapp\.listen\s*\(/.test(l));
  if (anchor === -1) anchor = lines.findIndex(l => /app\.getHandler\s*\(/.test(l));
  if (anchor === -1) return null;
  lines.splice(anchor, 0, '// Added by `morojs add`', ...setup, '');

  return lines.join('\n');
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
      : manifest.env;
    const { content, added } = mergeEnv(current, env);
    if (added.length) {
      await writeFile(p, content);
      if (envFile === '.env') envKeys.push(...added);
    }
  }

  // 4. Wire the app entry.
  let wired = false;
  const entryPath = join(projectDir, 'src', 'index.ts');
  if (existsSync(entryPath)) {
    const entry = await readFile(entryPath, 'utf8');
    const updated = injectWiring(entry, manifest.wiring.imports, manifest.wiring.setup);
    if (updated) {
      await writeFile(entryPath, updated);
      wired = true;
    }
  }

  const notes = [...(manifest.postAddNotes ?? [])];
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
    notes,
  };
}
