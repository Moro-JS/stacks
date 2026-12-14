// A clean module that passes every static `pack` check, and helpers to break it one rule at a time.
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pack, type PackCheck, type PackResult } from '../../../src/cli/pack/index.js';
import { manifestOf, tempDir } from './cli-fixtures.js';

export const CONTRACT_V1 = `import { z } from 'zod';
import { defineContract } from '@morojs/client/contract';
import { Item } from './item.js';

export const contract = defineContract({
  module: 'clean',
  routes: {
    list: { method: 'GET', path: '/items', response: z.array(Item) },
    create: {
      method: 'POST',
      path: '/items',
      body: z.object({ name: z.string() }),
      response: Item,
    },
    get: {
      method: 'GET',
      path: '/items/:id',
      params: z.object({ id: z.string() }),
      query: z.object({ verbose: z.boolean().optional() }),
      response: Item,
    },
  },
  events: { 'clean.item.created': z.object({ id: z.string(), name: z.string() }) },
});
`;

export function cleanManifest(fields: Record<string, unknown> = {}): string {
  return manifestOf({
    name: 'clean',
    kind: 'feature',
    title: 'Clean module',
    description: 'A clean module.',
    requires: ['db'],
    optional: ['mailer'],
    databases: ['postgres', 'sqlite'],
    env: { CLEAN_KEY: { default: 'x', description: 'A key' } },
    dependencies: { server: { 'left-pad': '^1.0.0' }, web: { clsx: '^2.0.0' } },
    server: { entry: './server/index.ts', tables: './server/tables.ts' },
    web: { next: { register: './web/register.ts', routes: { '/clean': './web/pages/clean.tsx' } } },
    ...fields,
  });
}

export function cleanFiles(): Record<string, string> {
  return {
    'module.json': cleanManifest(),
    'contract/index.ts': CONTRACT_V1,
    'contract/item.ts': `import { z } from 'zod';\nexport const Item = z.object({ id: z.string(), name: z.string() });\n`,
    'server/index.ts': `import { randomUUID } from 'node:crypto';
import { defineModule } from '@morojs/stacks/kit';
import { eq } from '@stack/db';
import leftPad from 'left-pad';
import manifest from '../module.json' with { type: 'json' };
import { contract } from '@modules/clean-contract';
import { things } from './tables.js';

// process.env.IGNORED_IN_COMMENT is not a read.
export default defineModule({
  manifest,
  setup(ctx) {
    void [randomUUID, eq, leftPad, contract, things, ctx.env.CLEAN_KEY, process.env.NODE_ENV, process.env.APP_URL];
  },
});
`,
    'server/tables.ts': `import { table, t } from '@morojs/stacks/kit';

export const things = table('clean_things', { id: t.id(), name: t.string(50) });
`,
    'server/tests/a.test.ts': `import { describe } from 'vitest';\nimport fs from 'node:fs';\nvoid [describe, fs, process.env.ANYTHING_IN_TESTS];\n`,
    'web/register.ts': `export default {};\n`,
    'web/pages/clean.tsx': `import Link from 'next/link';
import clsx from 'clsx';
import { contract } from '@modules/clean-contract';
export default function Page() {
  return <Link className={clsx('a')} href="/">Don't panic {String(contract)}</Link>;
}
`,
  };
}

export async function writeModule(files: Record<string, string>): Promise<string> {
  const dir = await tempDir('stacks-pack-');
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
  }
  return dir;
}

/** Packs the clean module with `changes` applied (a null removes a file). */
export async function packWith(
  changes: Record<string, string | null>,
  options: { skipRun?: boolean; out?: string; registry?: string } = { skipRun: true }
): Promise<{ result: PackResult; dir: string; check: (id: string) => PackCheck }> {
  const files = cleanFiles();
  for (const [path, content] of Object.entries(changes)) {
    if (content === null) delete files[path];
    else files[path] = content;
  }
  const dir = await writeModule(files);
  const result = await pack({ dir, skipRun: true, ...options });
  return {
    result,
    dir,
    check: id => {
      const found = result.checks.find(c => c.id === id);
      if (!found) throw new Error(`no check "${id}"`);
      return found;
    },
  };
}
