// `create --link`: pack local checkouts into tarballs and hand them to the template as overrides.
// Linking a checkout would pull its devDependencies into the tree and split libraries into
// several copies; a tarball installs the way a published package does.
import { existsSync } from 'node:fs';
import { mkdir, rm, rmdir } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InputError } from './errors.js';
import { runChecked } from './proc.js';

/** Where a project keeps its tarballs; the project's `.gitignore` excludes it. */
export const LINK_DIR = '.stacks-link';

export interface LinkOptions {
  /** The project the tarballs belong to; they are packed into its `.stacks-link/` folder. */
  root: string;
  /** Checkout of @morojs/moro; falls back to `MORO_LINK_MORO`. */
  moro?: string;
  /** Checkout of @morojs/client; falls back to `MORO_LINK_CLIENT`. */
  client?: string;
  env?: NodeJS.ProcessEnv;
  /** npm resolves a relative override from each workspace, not the root, so it gets absolute paths. */
  packageManager?: 'pnpm' | 'npm';
}

export interface LinkResult {
  /** Package name -> `file:` specifier (relative to the project; absolute under npm). */
  overrides: Record<string, string>;
  /** Folder holding the tarballs, inside the project; it lives and moves with it. */
  dir: string;
  notes: string[];
}

/** The package this CLI is running from. */
export const STACKS_CHECKOUT = fileURLToPath(new URL('../../', import.meta.url));

async function pack(checkout: string, out: string): Promise<string> {
  const dir = resolve(checkout);
  if (!existsSync(join(dir, 'package.json'))) {
    throw new InputError(`${dir} is not a package folder (no package.json).`);
  }
  const result = await runChecked(
    'npm',
    ['pack', '--ignore-scripts', '--pack-destination', out, '--silent'],
    { cwd: dir, what: `npm pack in ${dir}` }
  );
  const file = result.output.trim().split('\n').pop();
  if (!file) throw new InputError(`npm pack in ${dir} printed no file name.`);
  return join(out, file);
}

export async function packLinks(options: LinkOptions): Promise<LinkResult> {
  const env = options.env ?? process.env;
  if (!existsSync(join(STACKS_CHECKOUT, 'dist/cli/bin.js'))) {
    throw new InputError(
      `${STACKS_CHECKOUT} has no dist/cli/bin.js, so it cannot be packed.`,
      'Run "npm run build" in the checkout first.'
    );
  }
  const root = resolve(options.root);
  const dir = join(root, LINK_DIR);
  // Packing again replaces the tarballs instead of adding to them.
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  // pnpm resolves `file:` overrides from the project root; npm resolves them from the workspace
  // that asks, which sits at a different depth for apps, packages and modules.
  const spec = (file: string): string =>
    options.packageManager === 'npm' ? `file:${file}` : `file:${LINK_DIR}/${basename(file)}`;
  const overrides: Record<string, string> = {};
  const notes: string[] = [];
  try {
    overrides['@morojs/stacks'] = spec(await pack(STACKS_CHECKOUT, dir));
    const others: [string, string | undefined, string][] = [
      ['@morojs/moro', options.moro ?? env.MORO_LINK_MORO, '--link-moro or MORO_LINK_MORO'],
      [
        '@morojs/client',
        options.client ?? env.MORO_LINK_CLIENT,
        '--link-client or MORO_LINK_CLIENT',
      ],
    ];
    for (const [name, checkout, how] of others) {
      if (!checkout) {
        notes.push(`${name} is not linked (no ${how}); it will come from the package registry.`);
        continue;
      }
      overrides[name] = spec(await pack(checkout, dir));
    }
  } catch (err) {
    // A failed pack leaves nothing behind; the project folder goes too if it was only made for this.
    await rm(dir, { recursive: true, force: true });
    await rmdir(root).catch(() => undefined);
    throw err;
  }
  return { overrides, dir, notes };
}
