import { afterEach, describe, expect, test } from '@jest/globals';
import { existsSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createProject, run } from '../../src/cli/index.js';
import { disposeBundledRegistry } from '../../src/cli/registries.js';
import { cleanTempDirs, tempDir } from './helpers/cli-fixtures.js';

afterEach(cleanTempDirs);

const scratchNow = (): string[] =>
  readdirSync(tmpdir()).filter(n => n.startsWith('morojs-stacks-'));

function capture() {
  const sink = { write: () => true };
  return { stdout: sink, stderr: sink, env: {}, interactive: false };
}

describe('scratch folders', () => {
  test('a command that uses the bundled registry leaves nothing in the temp directory', async () => {
    const before = new Set(scratchNow());
    expect(await run(['list', '--registry', 'bundled'], capture())).toBe(0);
    expect(scratchNow().filter(n => !before.has(n))).toEqual([]);
  });

  test('createProject with the bundled registry is cleaned by dispose, and records no path', async () => {
    const before = new Set(scratchNow());
    const cwd = await tempDir();
    await createProject({
      name: 'app',
      database: 'postgres',
      packageManager: 'pnpm',
      registry: 'bundled',
      install: false,
      cwd,
    });
    expect(scratchNow().filter(n => !before.has(n)).length).toBe(1);
    disposeBundledRegistry();
    expect(scratchNow().filter(n => !before.has(n))).toEqual([]);
    const stack = JSON.parse(await readFile(join(cwd, 'app/moro.stack.json'), 'utf8'));
    expect(stack.registries).toEqual({ default: 'bundled' });
  });

  describe.each(['pnpm', 'npm'] as const)('create --link (%s)', pm => {
    test('keeps the tarballs inside the project, relative, ignored and replaced on a second pack', async () => {
      const before = new Set(scratchNow());
      const cwd = await tempDir();
      const r = await createProject({
        name: 'app',
        database: 'postgres',
        packageManager: pm,
        registry: 'bundled',
        install: false,
        link: true,
        cwd,
      });
      disposeBundledRegistry();
      expect(scratchNow().filter(n => !before.has(n))).toEqual([]);

      const root = join(cwd, 'app');
      expect(r.link?.dir).toBe(join(root, '.stacks-link'));
      const spec = r.link?.overrides['@morojs/stacks'];
      // npm resolves an override from the workspace that asks, so it needs an absolute path to
      // the same folder; pnpm resolves from the root and keeps the relative one.
      if (pm === 'pnpm') expect(spec).toMatch(/^file:\.stacks-link\/[^/]+\.tgz$/);
      else expect(spec).toBe(`file:${join(root, '.stacks-link')}/${spec!.split('/').pop()}`);
      expect(existsSync(resolve(root, spec!.slice('file:'.length)))).toBe(true);
      expect(await readFile(join(root, '.gitignore'), 'utf8')).toContain('.stacks-link');

      const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      const overrides = pm === 'pnpm' ? pkg.pnpm.overrides : pkg.overrides;
      expect(overrides['@morojs/stacks']).toBe(spec);
      if (pm === 'npm') expect(pkg.devDependencies['@morojs/stacks']).toBe(spec);

      // Packing again for the same project replaces what is there.
      const { packLinks } = await import('../../src/cli/link.js');
      await packLinks({ root });
      expect(readdirSync(join(root, '.stacks-link'))).toHaveLength(1);
    });
  });
});
