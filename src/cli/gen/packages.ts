import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { InstalledModule, PackageManager, Project } from '../types.js';
import {
  MODULE_PARTS,
  packageName,
  partExists,
  relativeToPart,
  sortRecord,
  toJson,
  workspaceSpec,
  type ModulePart,
} from './shared.js';
import { IMPLICIT_VERSIONS } from './versions.js';

type Deps = Record<string, string>;

/** True when the folder holds a `*.test.ts` file under a `tests` folder. */
export function hasTests(serverDir: string): boolean {
  const walk = (dir: string): boolean => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    return entries.some(e =>
      e.isDirectory()
        ? e.name !== 'node_modules' && walk(join(dir, e.name))
        : /\.test\.[cm]?[jt]sx?$/.test(e.name)
    );
  };
  return walk(join(serverDir, 'tests'));
}

/** Packages `gen` gives a part of every module without the manifest listing them. */
export function implicitPackageNames(
  part: ModulePart,
  moduleName: string,
  hasContract = true
): string[] {
  const own = hasContract ? [packageName(moduleName, 'contract')] : [];
  const names: Record<ModulePart, string[]> = {
    contract: ['zod', '@morojs/client'],
    server: ['@stack/db', '@morojs/stacks', '@morojs/moro', 'zod', ...own, '@types/node', 'vitest'], // zod: a module's options schema; vitest is resolved by apps/api, which runs the tests
    web: [
      ...own,
      '@stack/ui',
      '@morojs/stacks',
      '@morojs/client',
      'lucide-react',
      'next',
      'react',
      'react-dom',
      '@types/react',
      '@types/react-dom',
    ],
  };
  return names[part];
}

/** Ranges the host apps declare, read from their package.json; the app's own range always wins. */
function hostRanges(root: string, first: 'api' | 'web'): Deps {
  const out: Deps = {};
  for (const app of first === 'api' ? ['web', 'api'] : ['api', 'web']) {
    let pkg: Record<string, Deps | undefined>;
    try {
      pkg = JSON.parse(readFileSync(join(root, 'apps', app, 'package.json'), 'utf8'));
    } catch {
      continue;
    }
    for (const field of ['peerDependencies', 'devDependencies', 'dependencies']) {
      for (const [name, range] of Object.entries(pkg[field] ?? {})) {
        if (!range.startsWith('workspace:') && range !== '*') out[name] = range;
      }
    }
  }
  return out;
}

function implicit(names: string[], pm: PackageManager, host: Deps = {}): Deps {
  const out: Deps = {};
  for (const n of names) {
    out[n] =
      n.startsWith('@stack/') || n.startsWith('@modules/')
        ? workspaceSpec(pm)
        : (host[n] ?? IMPLICIT_VERSIONS[n]);
  }
  return out;
}

function exportsFor(mod: InstalledModule, part: ModulePart): Record<string, string> {
  const m = mod.manifest;
  if (part === 'contract') return { '.': './index.ts' };
  if (part === 'server') {
    const out: Record<string, string> = {};
    const entry = m.server?.entry;
    if (entry) out['.'] = relativeToPart('server', entry);
    else if (existsSync(join(mod.dir, 'server', 'index.ts'))) out['.'] = './index.ts';
    if (m.server?.tables) out['./tables'] = relativeToPart('server', m.server.tables);
    out['./*'] = './*.ts';
    return out;
  }
  const register = m.web?.next?.register ?? './web/register.ts';
  return {
    './register': relativeToPart('web', register),
    './pages/*': './pages/*.tsx',
    './components/*': './components/*.tsx',
    './messages/*': './messages/*.json',
    './*': './*.ts',
  };
}

function packageJson(
  mod: InstalledModule,
  part: ModulePart,
  pm: PackageManager,
  host: Deps
): string {
  const hasContract = partExists(mod, 'contract');
  const own = hasContract ? [packageName(mod.name, 'contract')] : [];
  const base: Record<ModulePart, string[]> = {
    contract: ['zod', '@morojs/client'],
    server: ['@stack/db', '@morojs/stacks', '@morojs/moro', 'zod', ...own],
    web: [...own, '@stack/ui', '@morojs/stacks', '@morojs/client', 'lucide-react'],
  };
  // The manifest is more specific than the defaults, so it wins on a clash.
  const declared = mod.manifest.dependencies?.[part] ?? {};
  for (const dep of Object.keys(declared)) {
    if (part !== 'server' && /^@modules\/.+-server$/.test(dep)) {
      throw new Error(
        `Module "${mod.name}" lists "${dep}" in dependencies.${part}, but a ${part} package ` +
          `must never depend on a server package.`
      );
    }
  }
  const merged: Deps = { ...implicit(base[part], pm, host), ...declared };
  // Workspace packages are never fetched from a registry, so the manifest's range is ignored.
  for (const dep of Object.keys(merged)) {
    if (dep.startsWith('@modules/') || dep.startsWith('@stack/')) merged[dep] = workspaceSpec(pm);
  }
  const dependencies = sortRecord(merged);
  const pkg: Record<string, unknown> = {
    name: packageName(mod.name, part),
    version: mod.manifest.version,
    private: true,
    type: 'module',
    exports: exportsFor(mod, part),
    dependencies,
  };
  if (part === 'web') {
    pkg.peerDependencies = implicit(['next', 'react', 'react-dom'], pm, host);
    // The module's own folder must resolve the JSX runtime types under pnpm.
    pkg.devDependencies = implicit(['@types/react', '@types/react-dom'], pm, host);
  }
  // Type definitions only. A module package must never carry tooling (a test runner, a bundler,
  // a linter): under pnpm a tool present in one workspace package and absent or differently
  // resolved in another splits every library that lists it as an optional peer (better-auth and
  // drizzle-orm do) into two copies. The host apps own the tooling; apps/api runs the tests.
  if (part === 'server') pkg.devDependencies = implicit(['@types/node'], pm, host);
  return toJson(pkg);
}

/** `modules/<name>/<part>/package.json` for every part whose folder exists. */
export function genModulePackages(project: Project): Record<string, string> {
  const out: Record<string, string> = {};
  const hosts = {
    server: hostRanges(project.root, 'api'),
    contract: hostRanges(project.root, 'api'),
    web: hostRanges(project.root, 'web'),
  };
  for (const mod of project.modules) {
    for (const part of MODULE_PARTS) {
      if (!partExists(mod, part)) continue;
      out[`modules/${mod.name}/${part}/package.json`] = packageJson(
        mod,
        part,
        project.stack.packageManager,
        hosts[part]
      );
    }
  }
  return sortRecord(out);
}

/** The dependency entries gen manages in each app, with the module that asked for each host one. */
export function managedDependencies(project: Project): { api: Deps; web: Deps } {
  const spec = workspaceSpec(project.stack.packageManager);
  const api: Deps = {};
  const web: Deps = {};
  const askedBy: Record<string, { module: string; range: string }> = {};
  for (const mod of project.modules) {
    if (partExists(mod, 'server')) api[packageName(mod.name, 'server')] = spec;
    if (partExists(mod, 'web')) web[packageName(mod.name, 'web')] = spec;
    if (partExists(mod, 'contract')) web[packageName(mod.name, 'contract')] = spec;
    for (const [pkg, range] of Object.entries(mod.manifest.dependencies?.host ?? {})) {
      const prev = askedBy[pkg];
      if (prev && prev.range !== range) {
        throw new Error(
          `Modules "${prev.module}" and "${mod.name}" need different versions of the host package ` +
            `"${pkg}" ("${prev.range}" and "${range}"). Align one of them.`
        );
      }
      askedBy[pkg] = { module: mod.name, range };
      api[pkg] = range;
    }
  }
  return { api, web };
}

function indentOf(text: string): string | number {
  return /^([ \t]+)"/m.exec(text)?.[1] ?? 2;
}

function update(current: string, wanted: Deps, label: string): string {
  let pkg: Record<string, any>;
  try {
    pkg = JSON.parse(current);
  } catch (err) {
    throw new Error(`${label} is not valid JSON: ${(err as Error).message}`, { cause: err });
  }
  const previous: string[] = Array.isArray(pkg.stacks?.managed) ? pkg.stacks.managed : [];
  const deps: Deps = { ...(pkg.dependencies ?? {}) };
  for (const name of previous) delete deps[name];
  Object.assign(deps, wanted);
  pkg.dependencies = sortRecord(deps);
  pkg.stacks = { ...(pkg.stacks ?? {}), managed: Object.keys(wanted).sort() };
  return toJson(pkg, indentOf(current));
}

/** New text for `apps/api/package.json` and `apps/web/package.json`, touching only managed entries. */
export function genAppDependencies(
  project: Project,
  current: { api: string; web: string }
): { api: string; web: string } {
  const wanted = managedDependencies(project);
  return {
    api: update(current.api, wanted.api, 'apps/api/package.json'),
    web: update(current.web, wanted.web, 'apps/web/package.json'),
  };
}
