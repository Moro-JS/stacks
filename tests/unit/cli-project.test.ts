import { afterEach, describe, test, expect } from '@jest/globals';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  findProjectRoot,
  loadProject,
  saveLockFile,
  saveStackFile,
} from '../../src/cli/project.js';
import {
  cleanTempDirs,
  makeProjectDir,
  manifestOf,
  tempDir,
  writeTree,
} from './helpers/cli-fixtures.js';

afterEach(cleanTempDirs);

describe('findProjectRoot', () => {
  test('walks up to the folder holding moro.stack.json', async () => {
    const root = await makeProjectDir();
    const deep = join(root, 'apps', 'api', 'src');
    await mkdir(deep, { recursive: true });
    expect(findProjectRoot(deep)).toBe(root);
    expect(findProjectRoot(root)).toBe(root);
  });

  test('returns null outside a project', async () => {
    expect(findProjectRoot(await tempDir())).toBeNull();
  });
});

describe('loadProject', () => {
  test('treats a missing lockfile as empty and lists modules that have a module.json', async () => {
    const root = await makeProjectDir();
    await writeTree(root, {
      'modules/b-mod/module.json': manifestOf({ name: 'b-mod', kind: 'feature' }),
      'modules/a-mod/module.json': manifestOf({ name: 'a-mod', kind: 'feature' }),
      'modules/not-a-module/readme.md': 'x',
    });
    const project = await loadProject(root);
    expect(project.lock).toEqual({ lockfileVersion: 1, modules: {} });
    expect(project.modules.map(m => m.name)).toEqual(['a-mod', 'b-mod']);
    expect(project.modules[0].locked).toBeUndefined();
    expect(project.modules[0].dir).toBe(join(root, 'modules', 'a-mod'));
  });

  test('attaches the lock entry', async () => {
    const root = await makeProjectDir();
    await writeTree(root, {
      'modules/a-mod/module.json': manifestOf({ name: 'a-mod', kind: 'feature' }),
    });
    const entry = {
      version: '1.0.0',
      source: { type: 'path' as const, path: '/x' },
      integrity: 'sha256-x',
      files: { 'module.json': 'sha256-y' },
    };
    await saveLockFile(root, { lockfileVersion: 1, modules: { 'a-mod': entry } });
    expect((await loadProject(root)).modules[0].locked).toEqual(entry);
  });

  test('reports malformed files clearly', async () => {
    const root = await makeProjectDir();
    await writeFile(join(root, 'moro.lock.json'), '{ nope');
    await expect(loadProject(root)).rejects.toThrow(/moro\.lock\.json.*not valid JSON/);

    await writeFile(join(root, 'moro.lock.json'), '{"lockfileVersion":2,"modules":{}}');
    await expect(loadProject(root)).rejects.toThrow(/moro\.lock\.json is invalid/);

    await writeFile(join(root, 'moro.stack.json'), '{"name":"x"}');
    await expect(loadProject(root)).rejects.toThrow(/moro\.stack\.json is invalid[\s\S]*database/);
  });

  test('rejects a manifest that is invalid or does not match its folder', async () => {
    const root = await makeProjectDir();
    await writeTree(root, { 'modules/a-mod/module.json': '{"name":"a-mod"}' });
    await expect(loadProject(root)).rejects.toThrow(/Invalid module manifest/);
    await writeTree(root, {
      'modules/a-mod/module.json': manifestOf({ name: 'other', kind: 'feature' }),
    });
    await expect(loadProject(root)).rejects.toThrow(/folder and the name must match/);
  });
});

describe('save', () => {
  test('writes stable, sorted, 2-space JSON with a trailing newline', async () => {
    const root = await makeProjectDir();
    const project = await loadProject(root);
    await saveStackFile(root, {
      ...project.stack,
      providers: { queue: 'q', db: 'd' },
      registries: { z: 'z', default: 'd' },
      modules: ['b', 'a'],
    });
    const text = await readFile(join(root, 'moro.stack.json'), 'utf8');
    expect(text.endsWith('}\n')).toBe(true);
    expect(Object.keys(JSON.parse(text))).toEqual([
      'name',
      'stacks',
      'packageManager',
      'database',
      'providers',
      'modules',
      'registries',
    ]);
    expect(Object.keys(JSON.parse(text).providers)).toEqual(['db', 'queue']);
    expect(JSON.parse(text).modules).toEqual(['b', 'a']);
    expect(text).toContain('\n  "name"');

    await saveLockFile(root, {
      lockfileVersion: 1,
      modules: {
        zed: {
          version: '1.0.0',
          source: { type: 'registry', registry: 'default' },
          integrity: 'i',
          files: { b: '2', a: '1' },
        },
        alpha: { version: '1.0.0', source: { type: 'url', url: 'u' }, integrity: 'i', files: {} },
      },
    });
    const lock = JSON.parse(await readFile(join(root, 'moro.lock.json'), 'utf8'));
    expect(Object.keys(lock.modules)).toEqual(['alpha', 'zed']);
    expect(Object.keys(lock.modules.zed.files)).toEqual(['a', 'b']);
    expect(Object.keys(lock.modules.zed)).toEqual(['version', 'source', 'integrity', 'files']);
  });
});
