import { afterEach, describe, expect, test } from '@jest/globals';
import { existsSync } from 'node:fs';
import { readFile, readdir, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { list } from '../../src/cli/commands.js';
import { payloadIntegrity } from '../../src/cli/hash.js';
import { addModules } from '../../src/cli/install.js';
import { loadProject } from '../../src/cli/project.js';
import { fetchRegistryIndex, fetchStack, resolveModule } from '../../src/cli/registry/source.js';
import { kitVersion } from '../../src/cli/resolve.js';
import { reportList, reportUpdate, reportUpdateList, makeStyle } from '../../src/cli/report.js';
import { listUpdates, update } from '../../src/cli/update.js';
import { cleanTempDirs, makeProjectDir } from './helpers/cli-fixtures.js';
import { makeUpdateEnv, updManifest, v1Files } from './helpers/cli-update.js';

afterEach(cleanTempDirs);

const plain = makeStyle(false);
const rj = async (path: string) => JSON.parse(await readFile(path, 'utf8'));
const wj = (path: string, value: unknown) => writeFile(path, `${JSON.stringify(value, null, 2)}\n`);

/**
 * A registry "from the future": upd 1.0.0 (^1.0.0, installed), 1.1.0 (^1.1.0) and 9.0.0 (^9.0.0),
 * with keys this kit has never heard of in the index, in every manifest, in the payload envelope
 * and in a stack file.
 */
async function future() {
  const env = await makeUpdateEnv();
  await env.publish({
    ...v1Files(),
    'module.json': updManifest({ version: '1.1.0', stacks: '^1.1.0' }),
    'server/service.ts': 'export const line1 = 11;\n',
  });
  await env.publish({
    ...v1Files(),
    'module.json': updManifest({ version: '9.0.0', stacks: '^9.0.0' }),
    'server/service.ts': 'export const line1 = 99;\n',
  });
  const modules = join(env.registry, 'modules/upd');
  // Published versions never change, so 1.0.0 (installed) stays as it was.
  for (const file of (await readdir(modules)).filter(f => f !== '1.0.0.json')) {
    const payload = await rj(join(modules, file));
    payload.manifest.futureKey = { nested: true };
    payload.manifest.env.UPD_ONE.futureEnvKey = 1;
    payload.manifest.server.futureServerKey = 1;
    payload.futureEnvelopeKey = 'x';
    // A publisher that knows the key signs it into the integrity.
    payload.integrity = payloadIntegrity(payload.manifest, payload.files);
    await wj(join(modules, file), payload);
  }
  await mkdir(join(env.registry, 'stacks'), { recursive: true });
  await wj(join(env.registry, 'stacks/fut.json'), {
    name: 'fut',
    title: 'Future',
    description: 'A stack with a newer shape.',
    providers: {},
    modules: ['upd'],
    futureStackKey: { a: 1 },
  });
  const index = await rj(join(env.registry, 'index.json'));
  index.futureIndexKey = [1, 2];
  index.modules[0].futureEntryKey = true;
  index.stacks.push({ name: 'fut', description: 'x', futureStackEntryKey: 1 });
  await wj(join(env.registry, 'index.json'), index);
  return env;
}

describe('a registry from the future', () => {
  test('the built index says per version which kit it needs, beside versions and latest', async () => {
    const env = await future();
    const entry = (await rj(join(env.registry, 'index.json'))).modules.find(
      (m: any) => m.name === 'upd'
    );
    expect(entry.versions).toEqual(['1.0.0', '1.1.0', '9.0.0']);
    expect(entry.latest).toBe('9.0.0');
    expect(entry.kitRanges).toEqual({ '1.0.0': '^1.0.0', '1.1.0': '^1.1.0', '9.0.0': '^9.0.0' });
  });

  test('reads the index, a stack file and payloads that carry unknown keys', async () => {
    const env = await future();
    expect((await fetchRegistryIndex(env.registry)).stacks.map(s => s.name)).toContain('fut');
    expect((await fetchStack(env.registry, 'fut')).modules).toEqual(['upd']);
    const ctx = { registries: { default: env.registry }, cwd: env.root };
    const { payload } = await resolveModule('upd@1.1.0', ctx);
    expect((payload.manifest as Record<string, unknown>).futureKey).toEqual({ nested: true });
  });

  test('list shows the version this kit installs and marks the newer one', async () => {
    const env = await future();
    const result = await list({ cwd: env.root });
    const upd = result.registries[0].modules.find(m => m.name === 'upd')!;
    expect(upd.installable).toBe('1.1.0');
    expect(upd.newer).toEqual({ version: '9.0.0', range: '^9.0.0' });
    const lines = reportList(result);
    const at = lines.findIndex(l => /^\s+(\* \S+\s+)?upd\s{2,}/.test(l));
    expect(lines[at]).toMatch(/1\.1\.0$/);
    expect(lines.join('\n')).toContain(
      '! 9.0.0 needs @morojs/stacks ^9.0.0; this kit installs 1.1.0'
    );
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(100 + 60); // paths in the header only
  });

  test('add installs 1.1.0, never 9.0.0, and says so in one line', async () => {
    const env = await future();
    const root = await makeProjectDir({ registries: { default: env.registry } });
    const added = await addModules(await loadProject(root), ['upd']);
    expect(added.installed.map(i => `${i.name}@${i.version}`)).toContain('upd@1.1.0');
    const notices = added.notes.filter(n => n.includes('9.0.0'));
    expect(notices).toEqual([
      `upd@9.0.0 needs @morojs/stacks ^9.0.0 (this is ${kitVersion()}), so 1.1.0 was used; upgrade with "npm install @morojs/stacks@latest" (pnpm: "pnpm add @morojs/stacks@latest").`,
    ]);
  });

  test('a stack carrying an unknown key creates its members the same way', async () => {
    const env = await future();
    const stack = await fetchStack(env.registry, 'fut');
    const root = await makeProjectDir({ registries: { default: env.registry } });
    const added = await addModules(await loadProject(root), stack.modules);
    expect(added.installed.find(i => i.name === 'upd')?.version).toBe('1.1.0');
  });

  test('update moves 1.0.0 to 1.1.0, lists 9.0.0 as needing a newer kit, and never touches it', async () => {
    const env = await future();
    const listed = (await listUpdates({ cwd: env.root })).find(e => e.name === 'upd')!;
    expect(listed).toMatchObject({
      latest: '1.1.0',
      updatable: true,
      newer: { version: '9.0.0', range: '^9.0.0' },
    });
    expect(reportUpdateList([listed], plain).join('\n')).toContain(
      '9.0.0 needs @morojs/stacks ^9.0.0'
    );
    const result = await update({ module: 'upd', cwd: env.root });
    expect(result.to).toBe('1.1.0');
    expect(reportUpdate(result, plain).filter(l => l.includes('9.0.0'))).toHaveLength(1);
    expect((await env.project()).modules.find(m => m.name === 'upd')?.manifest.version).toBe(
      '1.1.0'
    );
    // Again: nothing newer that this kit can run, still one line about 9.0.0.
    const again = await update({ module: 'upd', cwd: env.root });
    expect(again.upToDate).toBe(true);
    expect(reportUpdate(again, plain).join('\n')).toContain(
      'upd@9.0.0 needs @morojs/stacks ^9.0.0'
    );
  });

  test('an explicit version this kit cannot run is refused before anything is written', async () => {
    const env = await future();
    const root = await makeProjectDir({ registries: { default: env.registry } });
    const before = await readFile(join(root, 'moro.stack.json'), 'utf8');
    await expect(addModules(await loadProject(root), ['upd@9.0.0'])).rejects.toThrow(
      /upd@9\.0\.0 needs @morojs\/stacks \^9\.0\.0, and this is .*npm install @morojs\/stacks@latest/
    );
    expect(existsSync(join(root, 'modules'))).toBe(false);
    expect(await readFile(join(root, 'moro.stack.json'), 'utf8')).toBe(before);
    await expect(update({ module: 'upd', to: '9.0.0', cwd: env.root })).rejects.toThrow(
      /Cannot update "upd": upd@9\.0\.0 needs @morojs\/stacks \^9\.0\.0/
    );
  });

  test('when no version fits, it says so and gives the upgrade hint', async () => {
    const env = await future();
    const root = await makeProjectDir({ registries: { default: env.registry } });
    await expect(addModules(await loadProject(root), ['upd'], { kit: '0.5.0' })).rejects.toThrow(
      /No version of "upd" works with @morojs\/stacks 0\.5\.0.*npm install/
    );
  });

  test('an index without kitRanges (built before 1.1.0) falls back to reading the payloads', async () => {
    const env = await future();
    const index = await rj(join(env.registry, 'index.json'));
    for (const m of index.modules) delete m.kitRanges;
    await wj(join(env.registry, 'index.json'), index);
    const root = await makeProjectDir({ registries: { default: env.registry } });
    const added = await addModules(await loadProject(root), ['upd']);
    expect(added.installed.find(i => i.name === 'upd')?.version).toBe('1.1.0');
    expect(added.notes.join('\n')).toContain('upd@9.0.0 needs');
  });
});
