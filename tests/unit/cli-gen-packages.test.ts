import { describe, expect, test } from '@jest/globals';
import { dbProvider, feature, project } from './helpers/cli-project.js';
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import {
  IMPLICIT_VERSIONS,
  genAppDependencies,
  genModulePackages,
  implicitPackageNames,
} from '../../src/cli/gen/index.js';

const base = {
  version: '2.1.0',
  kind: 'feature',
  description: 'x',
  stacks: '^1.0.0',
  publisher: 'me',
  license: 'MIT',
};
const full = (extra: Record<string, unknown> = {}) => ({
  manifest: {
    ...base,
    name: 'shop',
    server: { entry: './server/main.ts', tables: './server/db/tables.ts' },
    web: { next: { register: './web/reg.ts', routes: { '/shop': './web/pages/shop.tsx' } } },
    dependencies: {
      server: { stripe: '^1.0.0' },
      web: { clsx: '^2.0.0' },
      host: { sharp: '^0.33.0' },
    },
    ...extra,
  },
  files: {
    'contract/index.ts': 'export {};\n',
    'server/main.ts': 'export default {};\n',
    'server/db/tables.ts': 'export {};\n',
    'web/reg.ts': 'export default {};\n',
  },
});

describe('ranges shared with the host apps', () => {
  test('every fallback equals what the base template declares', async () => {
    const seen = new Map<string, string>();
    for (const app of ['api', 'web']) {
      const pkg = JSON.parse(
        await readFile(join(process.cwd(), 'templates/base/apps', app, 'package.json'), 'utf8')
      );
      for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
        for (const [n, r] of Object.entries<string>(pkg[field] ?? {})) seen.set(n, r);
      }
    }
    for (const [name, range] of Object.entries(IMPLICIT_VERSIONS)) {
      if (seen.has(name)) expect([name, range]).toEqual([name, seen.get(name)]);
    }
    expect(seen.get('@types/node')).toBe(IMPLICIT_VERSIONS['@types/node']);
  });

  test('a module package takes the host app range, not the fallback', async () => {
    const p = await project({ synthetic: [full()] });
    await writeFile(
      join(p.root, 'apps/api/package.json'),
      JSON.stringify({ name: 'a', devDependencies: { '@types/node': '^25.0.0' } })
    );
    await writeFile(
      join(p.root, 'apps/web/package.json'),
      JSON.stringify({
        name: 'w',
        dependencies: { react: '^19.9.0' },
        devDependencies: { '@types/react': '^19.9.1' },
      })
    );
    const files = genModulePackages(p);
    const server = JSON.parse(files['modules/shop/server/package.json']);
    const web = JSON.parse(files['modules/shop/web/package.json']);
    expect(server.devDependencies['@types/node']).toBe('^25.0.0');
    expect(web.peerDependencies.react).toBe('^19.9.0');
    expect(web.devDependencies['@types/react']).toBe('^19.9.1');
  });
});

describe('module packages carry no tooling', () => {
  // Under pnpm, a development tool (a test runner, a bundler, a linter) present in one workspace
  // package and absent or differently resolved in another splits every library that lists it as
  // an optional peer into two copies; better-auth and drizzle-orm do. The host apps own the
  // tooling, so a module package may carry type definitions and nothing else.
  test('gen writes only @types/* as devDependencies, with or without module tests', async () => {
    const withTests = full();
    withTests.files = {
      ...withTests.files,
      'server/tests/a.test.ts': "import 'vitest';\n",
    } as never;
    const p = await project({ synthetic: [withTests] });
    for (const [path, text] of Object.entries(genModulePackages(p))) {
      const pkg = JSON.parse(text);
      expect(Object.keys(pkg.devDependencies ?? {}).filter(n => !n.startsWith('@types/'))).toEqual(
        []
      );
      expect(pkg.scripts).toBeUndefined();
      expect(path).toMatch(/package\.json$/);
    }
  });
});

describe('genModulePackages', () => {
  test('writes the three package.json files from the manifest (pnpm)', async () => {
    const p = await project({ synthetic: [full()] });
    const files = genModulePackages(p);
    expect(Object.keys(files)).toEqual([
      'modules/shop/contract/package.json',
      'modules/shop/server/package.json',
      'modules/shop/web/package.json',
    ]);
    const contract = JSON.parse(files['modules/shop/contract/package.json']);
    expect(contract).toMatchObject({
      name: '@modules/shop-contract',
      version: '2.1.0',
      private: true,
      type: 'module',
      exports: { '.': './index.ts' },
      dependencies: { zod: IMPLICIT_VERSIONS.zod, '@morojs/client': '^0.2.0' },
    });
    const server = JSON.parse(files['modules/shop/server/package.json']);
    expect(server.exports).toEqual({
      '.': './main.ts',
      './tables': './db/tables.ts',
      './*': './*.ts',
    });
    expect(server.dependencies).toMatchObject({
      '@stack/db': 'workspace:*',
      '@modules/shop-contract': 'workspace:*',
      '@morojs/stacks': '^1.0.0',
      stripe: '^1.0.0',
    });
    const web = JSON.parse(files['modules/shop/web/package.json']);
    expect(web.exports).toEqual({
      './register': './reg.ts',
      './pages/*': './pages/*.tsx',
      './components/*': './components/*.tsx',
      './messages/*': './messages/*.json',
      './*': './*.ts',
    });
    expect(web.dependencies).toMatchObject({ '@stack/ui': 'workspace:*', clsx: '^2.0.0' });
    expect(web.devDependencies).toEqual({
      '@types/react': IMPLICIT_VERSIONS['@types/react'],
      '@types/react-dom': IMPLICIT_VERSIONS['@types/react-dom'],
    });
    expect(server.devDependencies).toEqual({ '@types/node': IMPLICIT_VERSIONS['@types/node'] });
    expect(contract.devDependencies).toBeUndefined();
    expect(Object.keys(contract.dependencies)).toEqual(['@morojs/client', 'zod']);
    expect(web.peerDependencies).toEqual({
      next: '^16.0.0',
      react: IMPLICIT_VERSIONS.react,
      'react-dom': IMPLICIT_VERSIONS['react-dom'],
    });
  });

  test('uses * for workspace packages under npm', async () => {
    const p = await project({ pm: 'npm', synthetic: [full()] });
    const server = JSON.parse(genModulePackages(p)['modules/shop/server/package.json']);
    expect(server.dependencies['@stack/db']).toBe('*');
    expect(server.dependencies['@modules/shop-contract']).toBe('*');
  });

  test('every server package gets zod, for the schema of its options', async () => {
    const p = await project({ synthetic: [full()] });
    const server = JSON.parse(genModulePackages(p)['modules/shop/server/package.json']);
    expect(server.dependencies.zod).toBe(IMPLICIT_VERSIONS.zod);
    expect(implicitPackageNames('server', 'shop')).toContain('zod');
  });

  test('skips parts whose folder does not exist and defaults the server entry', async () => {
    const lone = feature(
      'lone',
      { server: { tables: './server/tables.ts' } },
      { 'server/tables.ts': 'export {};\n' }
    );
    const p = await project({ synthetic: [lone, dbProvider('postgres')] });
    const files = genModulePackages(p);
    expect(Object.keys(files)).toEqual(['modules/lone/server/package.json']);
    const server = JSON.parse(files['modules/lone/server/package.json']);
    expect(server.exports).toEqual({ './tables': './tables.ts', './*': './*.ts' });
    expect(server.dependencies['@modules/lone-contract']).toBeUndefined();
  });

  test('real modules generate parseable packages named after their folders', async () => {
    const p = await project({ real: ['tenancy', 'auth', 'queue-db', 'db-postgres'] });
    for (const [path, text] of Object.entries(genModulePackages(p))) {
      const [, name, part] = path.split('/');
      expect(JSON.parse(text).name).toBe(`@modules/${name}-${part}`);
    }
  });
});

describe('workspace dependencies from a manifest', () => {
  const needs = (dep: string, part: 'web' | 'contract' = 'web') =>
    feature(
      'needy',
      { dependencies: { [part]: { [dep]: '^3.0.0', clsx: '^2.0.0' } } },
      {
        [`${part}/index.ts`]: 'export {};\n',
      }
    );

  test.each([
    ['pnpm', 'workspace:*'],
    ['npm', '*'],
  ] as const)('uses the workspace specifier under %s', async (pm, spec) => {
    const p = await project({ pm, synthetic: [needs('@modules/other-web'), needs2()] });
    const web = JSON.parse(genModulePackages(p)['modules/needy/web/package.json']);
    expect(web.dependencies['@modules/other-web']).toBe(spec);
    expect(web.dependencies.clsx).toBe('^2.0.0');
  });

  function needs2() {
    return feature('other', {}, { 'web/index.ts': 'export {};\n' });
  }

  test('a web or contract part may not depend on a server package', async () => {
    for (const part of ['web', 'contract'] as const) {
      const p = await project({ synthetic: [needs('@modules/other-server', part)] });
      expect(() => genModulePackages(p)).toThrow(/"needy".*@modules\/other-server.*server package/);
    }
  });
});

describe('genAppDependencies', () => {
  const read = async (p: Awaited<ReturnType<typeof project>>) => ({
    api: await readFile(join(p.root, 'apps/api/package.json'), 'utf8'),
    web: await readFile(join(p.root, 'apps/web/package.json'), 'utf8'),
  });

  test('manages module entries and host dependencies, leaving the rest alone', async () => {
    const p = await project({ synthetic: [full()] });
    const out = genAppDependencies(p, await read(p));
    const api = JSON.parse(out.api);
    const web = JSON.parse(out.web);
    expect(api.dependencies).toEqual({
      '@modules/shop-server': 'workspace:*',
      next: '^16.0.0',
      sharp: '^0.33.0',
    });
    expect(web.dependencies).toEqual({
      '@modules/shop-contract': 'workspace:*',
      '@modules/shop-web': 'workspace:*',
      next: '^16.0.0',
    });
    expect(api.stacks.managed).toEqual(['@modules/shop-server', 'sharp']);
    expect(api.name).toBe('@app/api');
  });

  test('entries of removed modules disappear and hand-added ones survive', async () => {
    const p = await project({ synthetic: [full()] });
    let cur = await read(p);
    let out = genAppDependencies(p, cur);
    const api = JSON.parse(out.api);
    api.dependencies['left-pad'] = '^1.0.0';
    cur = { api: JSON.stringify(api, null, 2), web: out.web };
    const without = { ...p, modules: [] };
    out = genAppDependencies(without, cur);
    const after = JSON.parse(out.api);
    expect(after.dependencies).toEqual({ 'left-pad': '^1.0.0', next: '^16.0.0' });
    expect(after.stacks.managed).toEqual([]);
    expect(JSON.parse(out.web).dependencies).toEqual({ next: '^16.0.0' });
  });

  test('fails naming both modules when host ranges conflict', async () => {
    const mk = (name: string, range: string) => ({
      manifest: { ...base, name, dependencies: { host: { sharp: range } } },
    });
    const p = await project({ synthetic: [mk('aaa', '^1.0.0'), mk('bbb', '^2.0.0')] });
    expect(() => genAppDependencies(p, { api: '{}', web: '{}' })).toThrow(
      /"aaa" and "bbb".*"sharp".*\^1\.0\.0.*\^2\.0\.0/
    );
  });

  test('the same host range from two modules is fine', async () => {
    const mk = (name: string) => ({
      manifest: { ...base, name, dependencies: { host: { sharp: '^1.0.0' } } },
    });
    const p = await project({ synthetic: [mk('aaa'), mk('bbb')] });
    expect(() => genAppDependencies(p, { api: '{}', web: '{}' })).not.toThrow();
  });
});
