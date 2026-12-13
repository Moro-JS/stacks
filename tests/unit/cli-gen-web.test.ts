import { describe, expect, test } from '@jest/globals';
import { project } from './helpers/cli-project.js';
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { genWebRoutes } from '../../src/cli/gen/index.js';

const mod = (name: string, routes: Record<string, string>) => ({
  manifest: {
    name,
    version: '1.0.0',
    kind: 'feature',
    description: 'x',
    stacks: '^1.0.0',
    web: { next: { register: './web/register.ts', routes } },
    publisher: 'me',
    license: 'MIT',
  },
  files: { 'web/register.ts': 'export default {};\n' },
});

describe('genWebRoutes', () => {
  test('writes a one-line re-export per route', async () => {
    const p = await project({
      synthetic: [
        mod('tenancy', {
          '/orgs': './web/pages/orgs.tsx',
          '/orgs/[id]/settings': './web/pages/org-settings.tsx',
        }),
      ],
    });
    expect(genWebRoutes(p)).toEqual({
      'apps/web/app/(app)/(modules)/orgs/page.tsx':
        "export { default } from '@modules/tenancy-web/pages/orgs';\n",
      'apps/web/app/(app)/(modules)/orgs/[id]/settings/page.tsx':
        "export { default } from '@modules/tenancy-web/pages/org-settings';\n",
    });
  });

  test('the root path maps to the group folder itself', async () => {
    const p = await project({ synthetic: [mod('home', { '/': './web/pages/home.tsx' })] });
    expect(Object.keys(genWebRoutes(p))).toEqual(['apps/web/app/(app)/(modules)/page.tsx']);
  });

  test('two modules claiming one path is an error naming both', async () => {
    const p = await project({
      synthetic: [
        mod('aaa', { '/x': './web/pages/a.tsx' }),
        mod('bbb', { '/x/': './web/pages/b.tsx' }),
      ],
    });
    expect(() => genWebRoutes(p)).toThrow(/"aaa" and "bbb".*"\/x/);
  });

  test('layouts choose the route group, and strings default to app', async () => {
    const p = await project({
      synthetic: [
        mod('auth', {
          '/login': { page: './web/pages/login.tsx', layout: 'auth' },
          '/print': { page: './web/pages/print.tsx', layout: 'bare' },
          '/account': { page: './web/pages/account.tsx' },
          '/': { page: './web/pages/home.tsx', layout: 'auth' },
        }),
      ],
    });
    expect(Object.keys(genWebRoutes(p))).toEqual([
      'apps/web/app/(app)/(modules)/account/page.tsx',
      'apps/web/app/(auth)/(modules)/login/page.tsx',
      'apps/web/app/(auth)/(modules)/page.tsx',
      'apps/web/app/(bare)/(modules)/print/page.tsx',
    ]);
  });

  test('the same path under different layouts is still a collision', async () => {
    const p = await project({
      synthetic: [
        mod('aaa', { '/x': './web/pages/a.tsx' }),
        mod('bbb', { '/x': { page: './web/pages/b.tsx', layout: 'bare' } }),
      ],
    });
    expect(() => genWebRoutes(p)).toThrow(/"aaa" and "bbb"/);
  });
});
