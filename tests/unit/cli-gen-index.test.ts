import { describe, expect, test } from '@jest/globals';
import { project } from './helpers/cli-project.js';
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { existsSync } from 'node:fs';
import { gen } from '../../src/cli/gen/index.js';

const routed = {
  manifest: {
    name: 'shop',
    version: '1.0.0',
    kind: 'feature',
    description: 'x',
    stacks: '^1.0.0',
    web: { next: { register: './web/register.ts', routes: { '/shop': './web/pages/shop.tsx' } } },
    publisher: 'me',
    license: 'MIT',
  },
  files: { 'web/register.ts': 'export default {};\n', 'web/pages/shop.tsx': 'export default 1;\n' },
};

describe.each([
  ['postgres', 'db-postgres'],
  ['mysql', 'db-mysql'],
] as const)('gen (%s)', (database, provider) => {
  test('writes everything, then a second run has nothing to do', async () => {
    const p = await project({
      database,
      real: ['auth', 'tenancy', 'queue-db', provider],
      synthetic: [routed],
    });
    const first = await gen(p);
    expect(first.deleted).toEqual([]);
    const withTablesDirs = p.modules.filter(m => m.manifest.server?.tables).map(m => m.name);
    for (const f of [
      ...withTablesDirs.map(n => `packages/db/src/schema/${n}.ts`),
      'apps/api/src/modules.gen.ts',
      'apps/web/modules.gen.mjs',
      'apps/web/src/contracts.gen.ts',
      'apps/web/app/(app)/(modules)/shop/page.tsx',
      'deploy/compose.yaml',
      '.env.example',
    ]) {
      expect(first.written).toContain(f);
      expect(existsSync(join(p.root, f))).toBe(true);
    }
    expect(existsSync(join(p.root, '.env'))).toBe(false);
    const api = JSON.parse(await readFile(join(p.root, 'apps/api/package.json'), 'utf8'));
    for (const name of api.stacks.managed) expect(api.dependencies[name]).toBeDefined();

    // stack.config.ts is the app's, like roles.ts: gen never writes it, even when it is missing.
    expect(first.written).not.toContain('apps/api/src/stack.config.ts');
    expect(existsSync(join(p.root, 'apps/api/src/stack.config.ts'))).toBe(false);

    const second = await gen(p);
    expect(second.written).toEqual([]);
    expect(second.deleted).toEqual([]);
    expect(second.unchanged).toBe(first.written.length);
  });
});

describe('gen check mode and stale files', () => {
  test('check writes nothing and reports exactly what differs', async () => {
    const p = await project({ real: ['tenancy', 'db-postgres'] });
    const dry = await gen(p, { check: true });
    expect(dry.written.length).toBeGreaterThan(5);
    expect(existsSync(join(p.root, 'packages'))).toBe(false);
    expect(existsSync(join(p.root, '.env.example'))).toBe(false);

    await gen(p);
    expect(await gen(p, { check: true })).toMatchObject({ written: [], deleted: [] });

    await writeFile(join(p.root, '.env.example'), 'stale\n');
    const one = await gen(p, { check: true });
    expect(one.written).toEqual(['.env.example']);
    expect(await readFile(join(p.root, '.env.example'), 'utf8')).toBe('stale\n');
  });

  test('deletes stale schema files, route stubs and package.json files', async () => {
    const p = await project({ real: ['tenancy', 'db-postgres'], synthetic: [routed] });
    await gen(p);
    const stale = [
      'packages/db/src/schema/gone.ts',
      'apps/web/app/(bare)/(modules)/old/deep/page.tsx',
      'apps/web/app/(modules)/legacy/page.tsx',
    ];
    for (const f of stale) {
      await mkdir(join(p.root, f, '..'), { recursive: true });
      await writeFile(join(p.root, f), 'x');
    }
    // A module part whose files were removed leaves only its package.json behind.
    await mkdir(join(p.root, 'modules/shop/server'));
    await writeFile(join(p.root, 'modules/shop/server/package.json'), '{}');
    await writeFile(join(p.root, 'hand-written.ts'), 'keep');

    const dry = await gen(p, { check: true });
    expect(dry.deleted).toEqual([...stale, 'modules/shop/server/package.json'].sort());
    expect(existsSync(join(p.root, stale[0]))).toBe(true);

    const done = await gen(p);
    expect(done.deleted).toEqual(dry.deleted);
    for (const f of done.deleted) expect(existsSync(join(p.root, f))).toBe(false);
    expect(existsSync(join(p.root, 'apps/web/app/(bare)/(modules)/old'))).toBe(false);
    expect(existsSync(join(p.root, 'apps/web/app/(app)/(modules)/shop/page.tsx'))).toBe(true);
    expect(existsSync(join(p.root, 'hand-written.ts'))).toBe(true);
  });
});

describe('gen and the type file Next.js writes', () => {
  const types = (root: string) => join(root, 'apps/web/.next/types');
  const fixture = async (root: string) => {
    await mkdir(types(root), { recursive: true });
    await writeFile(join(types(root), 'validator.ts'), 'import "x";\n');
  };

  test('removed when a route stub is added or deleted, and the result says so', async () => {
    const p = await project({ real: ['queue-db', 'db-postgres'], synthetic: [routed] });
    await fixture(p.root);
    const first = await gen(p);
    expect(first.cleaned).toEqual(['apps/web/.next/types']);
    expect(existsSync(types(p.root))).toBe(false);

    // Nothing changed: a type file Next wrote since is left alone.
    await fixture(p.root);
    expect((await gen(p)).cleaned).toEqual([]);
    expect(existsSync(types(p.root))).toBe(true);

    // A stale stub is deleted (the module's page is gone): the type file goes again.
    const stub = 'apps/web/app/(app)/(modules)/old/page.tsx';
    await mkdir(join(p.root, stub, '..'), { recursive: true });
    await writeFile(join(p.root, stub), 'x');
    const done = await gen(p);
    expect(done.deleted).toContain(stub);
    expect(done.cleaned).toEqual(['apps/web/.next/types']);
  });

  test('check mode touches nothing', async () => {
    const p = await project({ real: ['queue-db', 'db-postgres'], synthetic: [routed] });
    await fixture(p.root);
    const r = await gen(p, { check: true });
    expect(r.cleaned).toEqual([]);
    expect(existsSync(types(p.root))).toBe(true);
  });
});
