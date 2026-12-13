import { afterEach, describe, test, expect } from '@jest/globals';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { buildRegistry } from '../../src/cli/registry/build.js';
import { addModules } from '../../src/cli/install.js';
import { loadProject } from '../../src/cli/project.js';
import { diffModule, moduleStatus } from '../../src/cli/status.js';
import type { Project } from '../../src/cli/types.js';
import {
  cleanTempDirs,
  makeProjectDir,
  makeSource,
  serveDir,
  tempDir,
  writeTree,
} from './helpers/cli-fixtures.js';

afterEach(cleanTempDirs);

async function installed(): Promise<{
  project: Project;
  root: string;
  registry: string;
  from: string;
}> {
  const from = await makeSource();
  const registry = await tempDir('stacks-reg-');
  await buildRegistry({ from, out: registry });
  const root = await makeProjectDir({ registries: { default: registry } });
  const { project } = await addModules(await loadProject(root), ['fx-notes']);
  return { project, root, registry, from };
}

describe('moduleStatus', () => {
  test('is empty right after install', async () => {
    const { project } = await installed();
    expect(await moduleStatus(project, 'fx-notes')).toEqual([]);
  });

  test('reports modified, added and deleted files, sorted', async () => {
    const { project, root } = await installed();
    const dir = join(root, 'modules/fx-notes');
    await writeFile(join(dir, 'server/service.ts'), 'changed\n');
    await writeFile(join(dir, 'server/extra.ts'), 'new\n');
    await rm(join(dir, 'web/register.ts'));
    expect(await moduleStatus(project, 'fx-notes')).toEqual([
      { path: 'server/extra.ts', state: 'added' },
      { path: 'server/service.ts', state: 'modified' },
      { path: 'web/register.ts', state: 'deleted' },
    ]);
  });

  test('ignores line-ending changes, generated files, node_modules and dot-folders', async () => {
    const { project, root } = await installed();
    const dir = join(root, 'modules/fx-notes');
    await writeFile(
      join(dir, 'server/service.ts'),
      'export const hello = "hi";\r\nexport const x = 2;\r\n'
    );
    await writeTree(dir, {
      'server/package.json': '{}',
      'node_modules/x/index.js': 'x',
      '.cache/y': 'y',
    });
    expect(await moduleStatus(project, 'fx-notes')).toEqual([]);
  });

  test('explains a module that is not installed or not in the lockfile', async () => {
    const { project, root } = await installed();
    await expect(moduleStatus(project, 'ghost')).rejects.toThrow(/not installed/);
    await writeTree(root, {
      'modules/hand-made/module.json': JSON.stringify({
        name: 'hand-made',
        version: '1.0.0',
        kind: 'feature',
        description: 'x',
        stacks: '^1.0.0',
        publisher: 'me',
        license: 'MIT',
      }),
    });
    await expect(moduleStatus(await loadProject(root), 'hand-made')).rejects.toThrow(
      /not recorded in moro\.lock\.json/
    );
  });
});

describe('diffModule', () => {
  test('shows edits, additions and deletions as a unified diff', async () => {
    const { project, root, registry } = await installed();
    const dir = join(root, 'modules/fx-notes');
    await writeFile(
      join(dir, 'server/service.ts'),
      'export const hello = "hi";\nexport const x = 3;\n'
    );
    await writeFile(join(dir, 'server/extra.ts'), 'brand new\n');
    await rm(join(dir, 'web/register.ts'));
    const diff = await diffModule(project, 'fx-notes', {
      registries: { default: registry },
      cwd: root,
    });
    expect(diff).toContain('--- a/server/service.ts');
    expect(diff).toContain('+++ b/server/service.ts');
    expect(diff).toContain('-export const x = 2;');
    expect(diff).toContain('+export const x = 3;');
    expect(diff).toContain('--- /dev/null\n+++ b/server/extra.ts');
    expect(diff).toContain('+brand new');
    expect(diff).toContain('--- a/web/register.ts\n+++ /dev/null');
    expect(diff).toContain('-export {};');
    expect(diff).not.toContain('tables.ts');
  });

  test('is empty when nothing changed', async () => {
    const { project, root, registry } = await installed();
    expect(
      await diffModule(project, 'fx-notes', { registries: { default: registry }, cwd: root })
    ).toBe('');
  });

  test('fetches the base over HTTP', async () => {
    const { project, root, registry } = await installed();
    await writeFile(join(root, 'modules/fx-notes/server/tables.ts'), 'edited\n');
    const served = await serveDir(registry, 26440);
    try {
      const diff = await diffModule(project, 'fx-notes', {
        registries: { default: served.url },
        cwd: root,
      });
      expect(diff).toContain('-export const notes = 1;');
    } finally {
      await served.close();
    }
  });

  test('says so clearly when the installed version cannot be fetched', async () => {
    const { project, root } = await installed();
    await writeFile(join(root, 'modules/fx-notes/server/tables.ts'), 'edited\n');
    const empty = await tempDir('stacks-empty-');
    await expect(
      diffModule(project, 'fx-notes', { registries: { default: empty }, cwd: root })
    ).rejects.toThrow(/Cannot diff "fx-notes": the installed version 1\.0\.0 could not be fetched/);
  });

  test('for a path source, notices when the source folder has moved on', async () => {
    const { from, root } = await installed();
    const { project } = await addModules(await loadProject(root), ['./modules/fx-notes'], {
      cwd: from,
      force: true,
    });
    await writeFile(join(root, 'modules/fx-notes/server/tables.ts'), 'edited\n');
    expect(project.lock.modules['fx-notes'].source).toEqual({
      type: 'path',
      path: relative(root, join(from, 'modules/fx-notes')).split(sep).join('/'),
    });
    const context = { registries: {}, cwd: tmpdir() };
    expect(await diffModule(project, 'fx-notes', context)).toContain('-export const notes = 1;');
    // An absolute path already in a lockfile still works.
    const abs = structuredClone(project);
    abs.lock.modules['fx-notes'].source = { type: 'path', path: join(from, 'modules/fx-notes') };
    expect(await diffModule(abs, 'fx-notes', context)).toContain('-export const notes = 1;');
    await writeFile(join(from, 'modules/fx-notes/server/tables.ts'), 'source changed\n');
    await expect(diffModule(project, 'fx-notes', context)).rejects.toThrow(
      /no longer matches the installed/
    );
  });
});
