// `build`: bundles the api's entry files into plain JavaScript for the server image, so
// `node dist/api.js` and the other three run without a TypeScript loader. The bundler is this
// package's own dependency: no app or module package declares it, because under pnpm a tool
// declared in one workspace package and resolved differently in another splits every library
// that lists it as an optional peer (better-auth does) into two copies.
//
// Workspace packages (@modules/*, @stack/*) are TypeScript source, so they are compiled into the
// bundle. Real npm packages stay external: they keep their native parts, peer ranges and single
// copies. Which ones the bundle needs is written to dist/package.json, and the image installs
// exactly those, without the rest of the workspace (the web app, development tools).
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { InputError, NotInProjectError } from './errors.js';
import { findProjectRoot } from './project.js';

export interface BuildOptions {
  cwd?: string;
}

export interface BuildResult {
  /** Folder the bundles were written to. */
  outdir: string;
  /** npm packages the bundle imports, with the versions written to `dist/package.json`. */
  dependencies: Record<string, string>;
  warnings: string[];
}

const ENTRIES = ['src/api.ts', 'src/worker.ts', 'src/migrate.ts', 'src/realtime.ts'];
const bundled = /^@(modules|stack)\//;

const packageName = (path: string): string =>
  path.startsWith('@') ? path.split('/').slice(0, 2).join('/') : path.split('/')[0];

/** The installed version of a package, found the way Node would find it from `dir`. */
function installedVersion(name: string, dir: string): string | undefined {
  for (let d = resolve(dir); ; d = dirname(d)) {
    try {
      return JSON.parse(readFileSync(join(d, 'node_modules', name, 'package.json'), 'utf8'))
        .version as string;
    } catch {
      /* keep looking upwards */
    }
    if (dirname(d) === d) return undefined;
  }
}

export async function buildApi(options: BuildOptions = {}): Promise<BuildResult> {
  const from = options.cwd ?? process.cwd();
  const root = findProjectRoot(from);
  if (!root) throw new NotInProjectError(from);
  const here = join(root, 'apps/api');
  let own: { name: string; dependencies?: Record<string, string> };
  try {
    own = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'));
  } catch {
    throw new InputError('apps/api/package.json is missing.');
  }
  const { build } = await import('esbuild');
  const external = new Map<string, string>(); // package name -> a folder it was imported from

  await build({
    absWorkingDir: here,
    entryPoints: ENTRIES,
    outdir: 'dist',
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    sourcemap: 'linked',
    logLevel: 'info',
    plugins: [
      {
        name: 'workspace-only',
        setup(b) {
          // Leaves every bare import external except the workspace packages.
          b.onResolve({ filter: /^[^./]/ }, args => {
            if (args.kind === 'entry-point' || bundled.test(args.path)) return undefined;
            if (/^[a-zA-Z]:[\\/]/.test(args.path)) return undefined;
            if (!args.path.startsWith('node:') && !external.has(packageName(args.path))) {
              external.set(packageName(args.path), args.resolveDir);
            }
            return { path: args.path, external: true };
          });
        },
      },
    ],
  });

  // Libraries MoroJS loads on a module's behalf are not imported by any file; the app lists them.
  for (const name of Object.keys(own.dependencies ?? {})) {
    if (!bundled.test(name) && !external.has(name)) external.set(name, here);
  }

  // A project that links local checkouts overrides some packages with tarballs. Carry the override
  // across, and make the dependency say the same thing (npm refuses an override that differs).
  let rootPkg: {
    pnpm?: { overrides?: Record<string, string> };
    overrides?: Record<string, string>;
  } = {};
  try {
    rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  } catch {
    /* an app outside a workspace has no overrides */
  }
  const overrides = { ...(rootPkg.pnpm?.overrides ?? {}), ...(rootPkg.overrides ?? {}) };

  const dependencies: Record<string, string> = {};
  const warnings: string[] = [];
  for (const [name, dir] of [...external].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const version = installedVersion(name, dir);
    if (name in overrides) dependencies[name] = overrides[name];
    else if (version) dependencies[name] = version;
    else warnings.push(`${name} is imported but not installed; left out of dist/package.json`);
  }
  const usedOverrides = Object.fromEntries(
    Object.entries(overrides).filter(([name]) => name in dependencies)
  );
  writeFileSync(
    join(here, 'dist/package.json'),
    `${JSON.stringify(
      {
        name: `${own.name}-runtime`,
        private: true,
        type: 'module',
        dependencies,
        ...(Object.keys(usedOverrides).length ? { overrides: usedOverrides } : {}),
      },
      null,
      2
    )}\n`
  );
  return { outdir: join(here, 'dist'), dependencies, warnings };
}
