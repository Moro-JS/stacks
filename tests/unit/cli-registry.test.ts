import { afterEach, describe, test, expect } from '@jest/globals';
import { mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildRegistry } from '../../src/cli/registry/build.js';
import {
  fetchRegistryIndex,
  fetchStack,
  readModuleFolder,
  resolveModule,
} from '../../src/cli/registry/source.js';
import { hashContent } from '../../src/cli/hash.js';
import {
  cleanTempDirs,
  makeSource,
  manifestOf,
  serveDir,
  tempDir,
  writeTree,
} from './helpers/cli-fixtures.js';

afterEach(cleanTempDirs);

const REAL = resolve('registry');

async function builtFixture() {
  const from = await makeSource();
  const out = await tempDir('stacks-out-');
  await buildRegistry({ from, out });
  return { from, out };
}

const readJson = async (path: string) => JSON.parse(await readFile(path, 'utf8'));

describe('readModuleFolder', () => {
  test('sorts files, skips derived and build files, hashes content', async () => {
    const dir = await tempDir();
    await writeTree(dir, {
      'module.json': manifestOf({ name: 'demo', kind: 'feature' }),
      'server/z.ts': 'z\r\n',
      'server/a.ts': 'a\n',
      'server/package.json': '{}',
      'contract/package.json': '{}',
      'web/package.json': '{}',
      'node_modules/x/index.js': 'x',
      '.git/config': 'x',
      'dist/out.js': 'x',
      'server/.cache/y': 'y',
      '.DS_Store': 'x',
      'package.json': '{"keep":"root package.json is not a derived file"}',
    });
    const payload = await readModuleFolder(dir);
    expect(payload.files.map(f => f.path)).toEqual([
      'module.json',
      'package.json',
      'server/a.ts',
      'server/z.ts',
    ]);
    expect(payload.files[3].sha256).toBe(hashContent('z\n'));
    expect(payload.files[3].content).toBe('z\r\n');
    expect(payload.integrity).toMatch(/^sha256-/);
  });

  test('rejects a file that is not UTF-8 text, naming it', async () => {
    const dir = await tempDir();
    await writeTree(dir, { 'module.json': manifestOf({ name: 'demo', kind: 'feature' }) });
    await writeFile(join(dir, 'logo.png'), Buffer.from([0x89, 0x50, 0xff, 0xfe, 0x00, 0xc3, 0x28]));
    await expect(readModuleFolder(dir)).rejects.toThrow(/logo\.png is not valid UTF-8/);
  });

  test('rejects a folder with no module.json', async () => {
    await expect(readModuleFolder(await tempDir())).rejects.toThrow(/no module\.json/);
  });

  test('reads the real tenancy module without derived files', async () => {
    const payload = await readModuleFolder(join(REAL, 'modules', 'tenancy'));
    expect(payload.manifest.name).toBe('tenancy');
    const paths = payload.files.map(f => f.path);
    expect(paths).toContain('module.json');
    expect(paths).toContain('server/tables.ts');
    expect(paths).not.toContain('server/package.json');
  });
});

describe('buildRegistry', () => {
  test('writes the static layout', async () => {
    const { out } = await builtFixture();
    const index = await readJson(join(out, 'index.json'));
    expect(index.registryVersion).toBe(1);
    expect(index.modules.map((m: { name: string }) => m.name)).toEqual([
      'fx-db-mysql',
      'fx-db-postgres',
      'fx-notes',
      'fx-queue',
    ]);
    const queue = index.modules.find((m: { name: string }) => m.name === 'fx-queue');
    expect(queue).toMatchObject({
      kind: 'provider',
      slot: 'queue',
      latest: '1.0.0',
      versions: ['1.0.0'],
      provides: ['queue'],
      requires: ['db'],
      databases: ['postgres', 'mysql'],
      publisher: 'test',
    });
    expect(index.stacks).toEqual([{ name: 'fx', description: 'Fixture stack.' }]);
    const latest = await readJson(join(out, 'modules', 'fx-notes', 'latest.json'));
    expect(latest).toEqual(await readJson(join(out, 'modules', 'fx-notes', '1.0.0.json')));
    expect(await fetchStack(out, 'fx')).toMatchObject({ modules: ['fx-notes'] });
    const moduleSchema = await readJson(join(out, 'schema', 'module.json'));
    expect(moduleSchema.properties.name).toBeDefined();
    expect(moduleSchema.required).toEqual(expect.arrayContaining(['name', 'version', 'kind']));
    expect((await readJson(join(out, 'schema', 'stack.json'))).properties.database).toBeDefined();
  });

  test('is deterministic and rebuilding identical content is a no-op', async () => {
    const { from, out } = await builtFixture();
    const other = await tempDir('stacks-out-');
    await buildRegistry({ from, out: other });
    for (const rel of ['index.json', 'modules/fx-notes/1.0.0.json', 'schema/module.json']) {
      expect(await readFile(join(out, rel), 'utf8')).toBe(await readFile(join(other, rel), 'utf8'));
    }
    const before = await readFile(join(out, 'index.json'), 'utf8');
    expect(await buildRegistry({ from, out })).toEqual({
      modules: ['fx-db-mysql', 'fx-db-postgres', 'fx-notes', 'fx-queue'],
      stacks: ['fx'],
    });
    expect(await readFile(join(out, 'index.json'), 'utf8')).toBe(before);
  });

  test('refuses to change a published version, asks for a bump, and keeps older versions', async () => {
    const { from, out } = await builtFixture();
    await writeFile(
      join(from, 'modules/fx-notes/server/service.ts'),
      'export const changed = 1;\n'
    );
    await expect(buildRegistry({ from, out })).rejects.toThrow(/fx-notes@1\.0\.0.*bump/s);

    await writeFile(
      join(from, 'modules/fx-notes/module.json'),
      manifestOf({
        name: 'fx-notes',
        kind: 'feature',
        version: '1.1.0',
        requires: ['db', 'queue'],
        databases: ['postgres', 'mysql'],
        server: { tables: './server/tables.ts' },
      })
    );
    await buildRegistry({ from, out });
    const index = await readJson(join(out, 'index.json'));
    const notes = index.modules.find((m: { name: string }) => m.name === 'fx-notes');
    expect(notes.versions).toEqual(['1.0.0', '1.1.0']);
    expect(notes.latest).toBe('1.1.0');
    expect((await readJson(join(out, 'modules/fx-notes/latest.json'))).manifest.version).toBe(
      '1.1.0'
    );
    expect((await readJson(join(out, 'modules/fx-notes/1.0.0.json'))).manifest.version).toBe(
      '1.0.0'
    );

    // Versions sort semantically (1.10.0 > 1.9.0), and every earlier one stays listed.
    for (const version of ['1.9.0', '1.10.0']) {
      const m = JSON.parse(await readFile(join(from, 'modules/fx-notes/module.json'), 'utf8'));
      await writeFile(
        join(from, 'modules/fx-notes/module.json'),
        JSON.stringify({ ...m, version })
      );
      await buildRegistry({ from, out });
    }
    const again = (await readJson(join(out, 'index.json'))).modules.find(
      (m: { name: string }) => m.name === 'fx-notes'
    );
    expect(again.versions).toEqual(['1.0.0', '1.1.0', '1.9.0', '1.10.0']);
    expect(again.latest).toBe('1.10.0');
  });

  test('rejects a folder whose name differs from its manifest, and unknown stack members', async () => {
    const from = await makeSource();
    await writeTree(from, {
      'modules/wrong-name/module.json': manifestOf({ name: 'other', kind: 'feature' }),
    });
    await expect(buildRegistry({ from, out: await tempDir() })).rejects.toThrow(/must match/);

    const from2 = await makeSource();
    await writeTree(from2, {
      'stacks/bad.json': JSON.stringify({
        name: 'bad',
        description: 'x',
        providers: {},
        modules: ['ghost'],
      }),
    });
    await expect(buildRegistry({ from: from2, out: await tempDir() })).rejects.toThrow(
      /unknown module "ghost"/
    );
  });

  test('refuses a source folder with nothing in it and writes no registry', async () => {
    const from = await tempDir('stacks-empty-');
    const out = join(await tempDir('stacks-out-'), 'r');
    await expect(buildRegistry({ from, out })).rejects.toThrow(
      /No modules, providers or stacks found/
    );
    await expect(readFile(join(out, 'index.json'), 'utf8')).rejects.toThrow();
  });

  test('builds the real registry folder', async () => {
    const out = await tempDir('stacks-real-');
    const result = await buildRegistry({ from: REAL, out });
    expect(result.modules).toEqual(
      expect.arrayContaining(['auth', 'tenancy', 'db-postgres', 'db-mysql', 'queue-db'])
    );
    const index = await fetchRegistryIndex(out);
    expect(index.modules.find(m => m.name === 'tenancy')?.latest).toBe('1.1.0');
    // Every shipped module and stack carries its plain title, and the titles reach the index.
    for (const m of index.modules) expect(m.title).toBeTruthy();
    expect(index.modules.find(m => m.name === 'billing')?.title).toBe('Billing & plans');
    expect(index.stacks.map(s => [s.name, s.title])).toEqual([
      ['api', 'API starter'],
      ['saas', 'SaaS starter'],
    ]);
    expect((await fetchStack(out, 'saas')).title).toBe('SaaS starter');
  });
});

describe('titles', () => {
  test('a module title goes into the index entry and the payload; a bad one is refused', async () => {
    const from = await tempDir('stacks-title-');
    await writeTree(from, {
      'modules/titled/module.json': manifestOf({
        name: 'titled',
        kind: 'feature',
        title: 'A plain name',
      }),
      'modules/titled/server/index.ts': 'export default {};\n',
    });
    const out = await tempDir('stacks-out-');
    await buildRegistry({ from, out });
    expect((await fetchRegistryIndex(out)).modules[0]?.title).toBe('A plain name');
    expect((await readJson(join(out, 'modules/titled/1.0.0.json'))).manifest.title).toBe(
      'A plain name'
    );

    for (const title of ['x'.repeat(41), 'two\nlines', '']) {
      await writeTree(from, {
        'modules/titled/module.json': manifestOf({ name: 'titled', kind: 'feature', title }),
      });
      await expect(buildRegistry({ from, out: await tempDir('stacks-out-') })).rejects.toThrow(
        /title/
      );
    }
  });
});

describe('registry build is the strict side', () => {
  test('an unknown manifest key in a source module is refused', async () => {
    const from = await tempDir('stacks-strict-');
    await writeTree(from, {
      'modules/typo/module.json': manifestOf({ name: 'typo', kind: 'feature', requries: ['db'] }),
      'modules/typo/server/index.ts': 'export default {};\n',
    });
    await expect(buildRegistry({ from, out: await tempDir('stacks-out-') })).rejects.toThrow(
      /requries/
    );
  });
});

describe('resolveModule', () => {
  test('name, name@version and the real tenancy module against a built registry', async () => {
    const out = await tempDir('stacks-real-');
    await buildRegistry({ from: REAL, out });
    const ctx = { registries: { default: out, other: out }, cwd: process.cwd() };
    const latest = await resolveModule('tenancy', ctx);
    expect(latest.source).toEqual({ type: 'registry', registry: 'default' });
    expect(latest.payload.manifest.name).toBe('tenancy');
    const pinned = await resolveModule('tenancy@1.1.0', { ...ctx, registry: 'other' });
    expect(pinned.source).toEqual({ type: 'registry', registry: 'other' });
    expect(pinned.payload.integrity).toBe(latest.payload.integrity);
    await expect(resolveModule('tenancy@9.9.9', ctx)).rejects.toThrow(/Not found/);
    await expect(resolveModule('tenancy', { ...ctx, registry: 'nope' })).rejects.toThrow(
      /Unknown registry "nope"/
    );
    await expect(resolveModule('Not A Name', ctx)).rejects.toThrow(/not a module name/);
  });

  test('a path to a module folder: relative, absolute and ~', async () => {
    const from = await makeSource();
    const ctx = { registries: {}, cwd: join(from, 'modules') };
    const rel = await resolveModule('./fx-notes', ctx);
    expect(rel.source).toEqual({
      type: 'path',
      path: join(await realpath(from), 'modules', 'fx-notes'),
    });
    const project = join(from, 'app');
    const recorded = await resolveModule('./fx-notes', { ...ctx, projectRoot: project });
    expect(recorded.source).toEqual({ type: 'path', path: '../modules/fx-notes' });
    const up = await resolveModule('../providers/fx-queue', ctx);
    expect(up.payload.manifest.name).toBe('fx-queue');
    const abs = await resolveModule(join(from, 'modules', 'fx-notes'), ctx);
    expect(abs.payload.integrity).toBe(rel.payload.integrity);
    // `~` expands to the home directory.
    await expect(resolveModule('~/no-such-module-folder', ctx)).rejects.toThrow(
      new RegExp(homedir().replace(/[\\/]/g, '.') + '.no-such-module-folder')
    );
  });

  test('records a path source relative to the real project root, through symlinks', async () => {
    const base = await tempDir();
    await writeTree(base, {
      'modules/fx-notes/module.json': manifestOf({ name: 'fx-notes', kind: 'feature' }),
      'app/keep': 'x',
    });
    const link = join(await tempDir(), 'link');
    await symlink(base, link);
    const ctx = { registries: {}, cwd: link, projectRoot: join(link, 'app') };
    const viaLink = await resolveModule('./modules/fx-notes', ctx);
    const viaReal = await resolveModule(join(base, 'modules/fx-notes'), ctx);
    expect(viaLink.source).toEqual({ type: 'path', path: '../modules/fx-notes' });
    expect(viaReal.source).toEqual(viaLink.source);
  });

  test('rejects tampered content, a stale hash and a stale integrity', async () => {
    const { out } = await builtFixture();
    const ctx = { registries: { default: out }, cwd: process.cwd() };
    const file = join(out, 'modules', 'fx-notes', '1.0.0.json');
    const original = await readJson(file);

    const edited = structuredClone(original);
    edited.files[1].content += '// evil\n';
    await writeFile(file, JSON.stringify(edited));
    await expect(resolveModule('fx-notes@1.0.0', ctx)).rejects.toThrow(
      /integrity check failed.*does not match its hash/
    );

    const rehashed = structuredClone(edited);
    rehashed.files[1].sha256 = hashContent(rehashed.files[1].content);
    await writeFile(file, JSON.stringify(rehashed));
    await expect(resolveModule('fx-notes@1.0.0', ctx)).rejects.toThrow(
      /integrity check failed \(expected/
    );

    const bad = structuredClone(original);
    bad.integrity = 'sha256-AAAA';
    await writeFile(file, JSON.stringify(bad));
    await expect(resolveModule('fx-notes@1.0.0', ctx)).rejects.toThrow(/integrity check failed/);
  });

  test('rejects a payload that tries to write outside the module folder', async () => {
    const { out } = await builtFixture();
    const file = join(out, 'modules', 'fx-notes', '1.0.0.json');
    const payload = await readJson(file);
    payload.files.push({ path: '../evil.ts', sha256: hashContent('x'), content: 'x' });
    await writeFile(file, JSON.stringify(payload));
    await expect(
      resolveModule('fx-notes@1.0.0', { registries: { default: out }, cwd: '.' })
    ).rejects.toThrow(/unsafe file path/);
  });

  test('over HTTP: registry location and a direct payload URL', async () => {
    const { out } = await builtFixture();
    const served = await serveDir(out, 26400);
    try {
      const ctx = { registries: { default: served.url }, cwd: process.cwd() };
      const byName = await resolveModule('fx-notes', ctx);
      expect(byName.source).toEqual({ type: 'registry', registry: 'default' });
      const direct = `${served.url}/modules/fx-notes/1.0.0.json`;
      const byUrl = await resolveModule(direct, ctx);
      expect(byUrl.source).toEqual({ type: 'url', url: direct });
      expect(byUrl.payload.integrity).toBe(byName.payload.integrity);
      expect((await fetchRegistryIndex(`${served.url}/`)).modules).toHaveLength(4);
      expect((await fetchStack(served.url, 'fx')).name).toBe('fx');
      await expect(resolveModule('ghost', ctx)).rejects.toThrow(/HTTP 404/);
      await expect(resolveModule(`${served.url}/nothing.json`, ctx)).rejects.toThrow(/HTTP 404/);
    } finally {
      await served.close();
    }
  });
});
