// Eject — expand a stack's preset wiring into the user's own source. Copies the
// stack's `config.ts` + `index.ts` from the installed package into the project,
// rewriting package-internal imports to the public `@morojs/stacks` surface (the
// shared runtime helpers are legitimately reused — they're documented, not magic).
//
// After eject you own the composition: edit the `setup` directly, drop options,
// inline whatever you want. Same underlying MoroJS modules, no preset indirection.
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { getStackEntry, STACK_NAMES } from '../stacks/registry.js';

export interface EjectOptions {
  /** Stack to eject (e.g. `api`). */
  stack: string;
  /** Project root. Default process.cwd(). */
  projectDir?: string;
  /** Override the package source directory (mainly for tests). */
  sourceRoot?: string;
  /** Overwrite existing ejected files. Default false. */
  force?: boolean;
}

export interface EjectOutcome {
  stack: string;
  /** Project-relative paths written. */
  written: string[];
  /** The import path to use for the now-local stack. */
  importFrom: string;
  /** Set if the app entry's import was auto-rewired. */
  rewiredEntry?: string;
  notes: string[];
}

/** Resolve `<pkgRoot>/src/stacks` from this module's location (dist or src). */
function packageSrcStacksDir(): string {
  const here = dirname(fileURLToPath(import.meta.url)); // <pkg>/dist/cli | <pkg>/src/cli
  const pkgRoot = resolve(here, '..', '..');
  return join(pkgRoot, 'src', 'stacks');
}

/**
 * Rewrite relative imports that escape the stack directory (`../…`) to the public
 * package name. These point at the shared runtime/contract/sibling-stack code,
 * all re-exported from `@morojs/stacks`. Same-dir (`./config.js`) and external
 * (`@morojs/moro`) imports are left untouched.
 */
function rewriteImports(source: string): string {
  return source.replace(/from\s+(['"])(\.\.\/[^'"]+)\1/g, "from '@morojs/stacks'");
}

function ejectHeader(stack: string, fileName: string): string {
  return (
    `// Ejected from @morojs/stacks — the \`${stack}\` stack (${fileName}).\n` +
    `// You own this now: edit the wiring freely. Shared helpers still come from\n` +
    `// '@morojs/stacks' (they're documented building blocks, not magic).\n\n`
  );
}

export async function ejectStack(options: EjectOptions): Promise<EjectOutcome> {
  const entry = getStackEntry(options.stack);
  if (!entry) {
    throw new Error(`Unknown stack "${options.stack}". Available: ${STACK_NAMES.join(', ')}.`);
  }

  const projectDir = resolve(options.projectDir ?? process.cwd());
  const srcStacks = options.sourceRoot ?? packageSrcStacksDir();
  const stackSrcDir = join(srcStacks, options.stack);

  if (!existsSync(stackSrcDir)) {
    throw new Error(
      `Could not locate the source for "${options.stack}" at ${stackSrcDir}. ` +
        `Ensure @morojs/stacks is installed with its source files.`
    );
  }

  const destDir = join(projectDir, 'src', 'stacks', options.stack);
  const written: string[] = [];

  for (const fileName of ['config.ts', 'index.ts']) {
    const srcPath = join(stackSrcDir, fileName);
    if (!existsSync(srcPath)) continue;
    const destPath = join(destDir, fileName);
    if (existsSync(destPath) && !options.force) {
      throw new Error(`${destPath} already exists. Re-run with force to overwrite.`);
    }
    const raw = await readFile(srcPath, 'utf8');
    const content = ejectHeader(options.stack, fileName) + rewriteImports(raw);
    await mkdir(dirname(destPath), { recursive: true });
    await writeFile(destPath, content);
    written.push(join('src', 'stacks', options.stack, fileName));
  }

  const importFrom = `./stacks/${options.stack}/index.js`;
  const factoryName = `${options.stack}Stack`;

  // Best-effort: rewire the app entry to import the stack factory from the local
  // ejected source instead of the package. The scaffolded entry imports the factory
  // from '@morojs/stacks' — possibly alongside other helpers (e.g. `logRoutes`), which
  // must keep coming from the package. So we pull just the factory out of that import
  // and add a dedicated local import for it.
  let rewiredEntry: string | undefined;
  const entryPath = join(projectDir, 'src', 'index.ts');
  if (existsSync(entryPath)) {
    const entrySrc = await readFile(entryPath, 'utf8');
    // Match an `import { ...names... } from '@morojs/stacks'` line that includes the factory.
    const importLine = new RegExp(
      `import\\s*\\{\\s*([^}]*)\\}\\s*from\\s*['"]@morojs/stacks['"];?`
    );
    const match = entrySrc.match(importLine);
    if (match && new RegExp(`\\b${factoryName}\\b`).test(match[1])) {
      const others = match[1]
        .split(',')
        .map(s => s.trim())
        .filter(name => name && name !== factoryName);
      // Keep any remaining package helpers, then import the factory from local source.
      const replacement =
        (others.length ? `import { ${others.join(', ')} } from '@morojs/stacks';\n` : '') +
        `import { ${factoryName} } from '${importFrom}';`;
      const updated = entrySrc.replace(importLine, replacement);
      await writeFile(entryPath, updated);
      rewiredEntry = join('src', 'index.ts');
    }
  }

  const notes: string[] = [];
  if (!rewiredEntry) {
    notes.push(
      `Update your app entry: import { ${factoryName} } from '${importFrom}' (was '@morojs/stacks').`
    );
  }
  notes.push(
    `The ejected stack still imports shared helpers from '@morojs/stacks' — keep it as a dependency.`
  );

  return { stack: options.stack, written, importFrom, rewiredEntry, notes };
}
