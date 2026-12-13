import { afterEach, describe, expect, test } from '@jest/globals';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { moduleStatus } from '../../src/cli/status.js';
import { listUpdates, update } from '../../src/cli/update.js';
import { cleanTempDirs } from './helpers/cli-fixtures.js';
import { SERVICE_V1, makeUpdateEnv, updManifest, v1Files } from './helpers/cli-update.js';

afterEach(cleanTempDirs);

const read = (path: string) => readFile(path, 'utf8');
const service = (edits: Record<number, string>): string =>
  SERVICE_V1.split('\n')
    .map((l, i) => edits[i + 1] ?? l)
    .join('\n');

/** Edits `path` in the project, publishes 1.1.0 made of `v1` plus `next`, returns the env. */
async function scenario(
  local: Record<string, string | null>,
  next: Record<string, string | null>,
  manifest: Record<string, unknown> = { version: '1.1.0' }
) {
  const env = await makeUpdateEnv();
  for (const [path, content] of Object.entries(local)) {
    if (content === null) await rm(env.file(path));
    else {
      await mkdir(join(env.file(path), '..'), { recursive: true });
      await writeFile(env.file(path), content);
    }
  }
  const files: Record<string, string> = { ...v1Files(), 'module.json': updManifest(manifest) };
  for (const [path, content] of Object.entries(next)) {
    if (content === null) delete files[path];
    else files[path] = content;
  }
  await env.publish(files);
  return env;
}

const plan = (r: Awaited<ReturnType<typeof update>>) =>
  Object.fromEntries(r.files.filter(f => f.action !== 'unchanged').map(f => [f.path, f.action]));

describe('update: per file', () => {
  test('unchanged here, changed upstream: take theirs', async () => {
    const env = await scenario({}, { 'server/other.ts': 'export const other = 2;\n' });
    const r = await update({ cwd: env.root, module: 'upd' });
    expect(plan(r)).toMatchObject({ 'server/other.ts': 'take' });
    expect(await read(env.file('server/other.ts'))).toBe('export const other = 2;\n');
  });

  test('changed here, unchanged upstream: keep ours', async () => {
    const env = await scenario({ 'server/other.ts': '// mine\n' }, { 'README.md': '# upd 2\n' });
    const r = await update({ cwd: env.root, module: 'upd' });
    expect(plan(r)).toMatchObject({ 'server/other.ts': 'keep', 'README.md': 'take' });
    expect(await read(env.file('server/other.ts'))).toBe('// mine\n');
  });

  test('changed in both, different parts: merged with both changes', async () => {
    const env = await scenario(
      { 'server/service.ts': service({ 2: 'export const line2 = "mine";' }) },
      { 'server/service.ts': service({ 18: 'export const line18 = "theirs";' }) }
    );
    const r = await update({ cwd: env.root, module: 'upd' });
    expect(plan(r)).toMatchObject({ 'server/service.ts': 'merge' });
    const text = await read(env.file('server/service.ts'));
    expect(text).toContain('line2 = "mine"');
    expect(text).toContain('line18 = "theirs"');
    expect(text).not.toContain('<<<<<<<');
  });

  test('changed in both, same lines: conflict markers, reported, lock records the shipped file', async () => {
    const env = await scenario(
      { 'server/service.ts': service({ 5: 'export const line5 = "mine";' }) },
      { 'server/service.ts': service({ 5: 'export const line5 = "theirs";' }) }
    );
    const r = await update({ cwd: env.root, module: 'upd' });
    expect(r.conflicts).toEqual(['server/service.ts']);
    const text = await read(env.file('server/service.ts'));
    expect(text).toContain(
      '<<<<<<< yours\nexport const line5 = "mine";\n=======\nexport const line5 = "theirs";\n>>>>>>> upd@1.1.0\n'
    );
    expect(r.nextSteps.join('\n')).toContain('Resolve the conflicts');
    const project = await env.project();
    expect(project.lock.modules.upd.version).toBe('1.1.0');
    // Status lists exactly the file with markers.
    expect((await moduleStatus(project, 'upd')).map(s => `${s.state} ${s.path}`)).toEqual([
      'modified server/service.ts',
    ]);
  });

  test('added upstream: added; a different local file of that name: conflict', async () => {
    const env = await scenario(
      { 'server/clash.ts': 'export const mine = 1;\n' },
      { 'server/new.ts': 'export const n = 1;\n', 'server/clash.ts': 'export const theirs = 1;\n' }
    );
    const r = await update({ cwd: env.root, module: 'upd' });
    expect(plan(r)).toMatchObject({ 'server/new.ts': 'add', 'server/clash.ts': 'conflict' });
    expect(await read(env.file('server/new.ts'))).toBe('export const n = 1;\n');
    expect(await read(env.file('server/clash.ts'))).toContain('<<<<<<< yours');
  });

  test('deleted upstream: deleted when unchanged here, kept and reported when edited', async () => {
    const env = await scenario(
      { 'server/other.ts': '// edited\n' },
      { 'server/other.ts': null, README: null, 'README.md': null }
    );
    const r = await update({ cwd: env.root, module: 'upd' });
    expect(plan(r)).toMatchObject({ 'server/other.ts': 'kept-edited', 'README.md': 'delete' });
    expect(existsSync(env.file('README.md'))).toBe(false);
    expect(existsSync(env.file('server/other.ts'))).toBe(true);
    expect(r.nextSteps.join('\n')).toContain('server/other.ts');
  });

  test('deleted here, changed upstream: stays deleted and is reported', async () => {
    const env = await scenario(
      { 'server/other.ts': null },
      { 'server/other.ts': 'export const other = 2;\n' }
    );
    const r = await update({ cwd: env.root, module: 'upd' });
    expect(plan(r)).toMatchObject({ 'server/other.ts': 'kept-deleted' });
    expect(existsSync(env.file('server/other.ts'))).toBe(false);
    const project = await env.project();
    expect((await moduleStatus(project, 'upd')).map(s => `${s.state} ${s.path}`)).toEqual([
      'deleted server/other.ts',
    ]);
  });
});

describe('update: module.json', () => {
  test('is merged structurally: upstream fields taken, local edits to other fields kept', async () => {
    const env = await scenario(
      {
        'module.json': updManifest({ description: 'My own description.' }),
      },
      {},
      {
        version: '1.1.0',
        env: { UPD_ONE: { default: '1', description: 'First key' }, UPD_TWO: { default: '2' } },
      }
    );
    const r = await update({ cwd: env.root, module: 'upd' });
    expect(r.manifestConflicts).toEqual([]);
    const m = JSON.parse(await read(env.file('module.json')));
    expect(m.version).toBe('1.1.0');
    expect(m.description).toBe('My own description.');
    expect(Object.keys(m.env)).toEqual(['UPD_ONE', 'UPD_TWO']);
    expect(r.envAdded).toEqual(['UPD_TWO']);
    expect(await read(join(env.root, '.env'))).toContain('UPD_TWO=2');
  });

  test('a field edited on both sides is a conflict that shows both values and keeps yours', async () => {
    const env = await scenario(
      { 'module.json': updManifest({ description: 'Mine.' }) },
      {},
      { version: '1.1.0', description: 'Theirs.' }
    );
    const r = await update({ cwd: env.root, module: 'upd' });
    expect(r.manifestConflicts).toEqual([
      { field: 'description', yours: 'Mine.', theirs: 'Theirs.' },
    ]);
    expect(JSON.parse(await read(env.file('module.json'))).description).toBe('Mine.');
    expect(r.nextSteps.join('\n')).toContain('"Mine."');
    expect(r.nextSteps.join('\n')).toContain('"Theirs."');
  });

  test('keys removed upstream are reported, not deleted from .env', async () => {
    const env = await scenario({}, {}, { version: '1.1.0', env: {} });
    const r = await update({ cwd: env.root, module: 'upd' });
    expect(r.envRemoved).toEqual(['UPD_ONE']);
    expect(r.nextSteps.join('\n')).toContain('UPD_ONE');
  });
});

describe('update: the command', () => {
  test('--dry-run prints the plan and writes nothing', async () => {
    const env = await scenario(
      { 'server/service.ts': service({ 5: '// mine' }) },
      { 'server/service.ts': service({ 5: '// theirs' }), 'server/new.ts': 'export {};\n' }
    );
    const lockBefore = await read(join(env.root, 'moro.lock.json'));
    const r = await update({ cwd: env.root, module: 'upd', dryRun: true });
    expect(plan(r)).toMatchObject({ 'server/service.ts': 'conflict', 'server/new.ts': 'add' });
    expect(r.dryRun).toBe(true);
    expect(await read(join(env.root, 'moro.lock.json'))).toBe(lockBefore);
    expect(existsSync(env.file('server/new.ts'))).toBe(false);
    expect(await read(env.file('server/service.ts'))).not.toContain('<<<<<<<');
  });

  test('refuses while an earlier update left conflict markers', async () => {
    const env = await scenario(
      { 'server/service.ts': service({ 5: '// mine' }) },
      { 'server/service.ts': service({ 5: '// theirs' }) }
    );
    await update({ cwd: env.root, module: 'upd' });
    await env.publish({ ...v1Files(), 'module.json': updManifest({ version: '1.2.0' }) });
    await expect(update({ cwd: env.root, module: 'upd' })).rejects.toThrow(
      /unresolved conflict markers/
    );
    // Once resolved, the next update goes ahead.
    await writeFile(env.file('server/service.ts'), SERVICE_V1);
    expect((await update({ cwd: env.root, module: 'upd' })).to).toBe('1.2.0');
  });

  test('a write that fails half-way leaves the module as it was', async () => {
    const env = await scenario(
      {},
      {
        'server/other.ts': 'export const other = 2;\n',
        'README.md': '# changed\n',
        // Sorts last, and a folder sits where the file must go: the write fails after the others.
        'zzz.ts': 'export {};\n',
      },
      { version: '1.1.0', env: { UPD_ONE: { default: '1' }, UPD_NEW: { default: 'x' } } }
    );
    await mkdir(env.file('zzz.ts'), { recursive: true });
    const before = {
      other: await read(env.file('server/other.ts')),
      readme: await read(env.file('README.md')),
      manifest: await read(env.file('module.json')),
      lock: await read(join(env.root, 'moro.lock.json')),
      env: await read(join(env.root, '.env')).catch(() => ''),
    };
    await expect(update({ cwd: env.root, module: 'upd' })).rejects.toThrow(/rolled back/);
    expect(await read(env.file('server/other.ts'))).toBe(before.other);
    expect(await read(env.file('README.md'))).toBe(before.readme);
    expect(await read(env.file('module.json'))).toBe(before.manifest);
    expect(await read(join(env.root, 'moro.lock.json'))).toBe(before.lock);
    expect(await read(join(env.root, '.env')).catch(() => '')).toBe(before.env);
  });

  test('refuses when the installed version cannot be fetched from its source', async () => {
    const env = await scenario({}, {});
    await rm(join(env.registry, 'modules/upd/1.0.0.json'));
    await expect(update({ cwd: env.root, module: 'upd' })).rejects.toThrow(
      /installed version 1\.0\.0 could not be fetched/
    );
  });

  test('refuses when the base no longer matches the lockfile integrity', async () => {
    const env = await scenario({}, {});
    const lockPath = join(env.root, 'moro.lock.json');
    const lock = JSON.parse(await read(lockPath));
    lock.modules.upd.integrity = 'sha256-AAAA';
    await writeFile(lockPath, JSON.stringify(lock));
    await expect(update({ cwd: env.root, module: 'upd' })).rejects.toThrow(/no longer matches/);
  });

  test('--to picks a version; an unknown or older one is refused', async () => {
    const env = await scenario({}, {});
    await env.publish({ ...v1Files(), 'module.json': updManifest({ version: '1.2.0' }) });
    const r = await update({ cwd: env.root, module: 'upd', to: '1.1.0' });
    expect(r.to).toBe('1.1.0');
    await expect(update({ cwd: env.root, module: 'upd', to: '9.9.9' })).rejects.toThrow(
      /could not be fetched/
    );
    await expect(update({ cwd: env.root, module: 'upd', to: '1.0.0' })).rejects.toThrow(/older/);
  });

  test('already at the latest: nothing to do', async () => {
    const env = await makeUpdateEnv();
    expect((await update({ cwd: env.root, module: 'upd' })).upToDate).toBe(true);
  });

  test('reports tables that changed, dependencies and UPGRADE.md sections', async () => {
    const env = await scenario(
      {},
      {
        'server/tables.ts': (await import('./helpers/cli-update.js')).TABLES_V1.replace(
          'name: t.string(50),',
          'name: t.string(50),\n  note: t.text().nullable(),'
        ),
        'UPGRADE.md': '# Upgrading\n\n## 1.1.0\nRun migrate.\n\n## 0.9.0\nold\n',
      },
      { version: '1.1.0', dependencies: { server: { left: '^1.0.0' } } }
    );
    const r = await update({ cwd: env.root, module: 'upd' });
    expect(r.tablesChanged).toEqual(['upd_things']);
    expect(r.dependenciesChanged).toBe(true);
    expect(r.upgradeSections).toEqual(['1.1.0']);
    const steps = r.nextSteps.join('\n');
    expect(steps).toContain('migrate');
    expect(steps).toContain('upd_things');
    expect(steps).toContain('install');
    expect(steps).toContain('UPGRADE.md');
  });

  test('runs gen afterwards', async () => {
    const env = await scenario({}, { 'server/other.ts': 'export const other = 2;\n' });
    const r = await update({ cwd: env.root, module: 'upd' });
    expect(r.gen).toBeDefined();
    expect(existsSync(join(env.root, 'modules/upd/server/package.json'))).toBe(true);
  });

  test('refuses a module that is not installed', async () => {
    const env = await makeUpdateEnv();
    await expect(update({ cwd: env.root, module: 'nope' })).rejects.toThrow(/not installed/);
  });

  test('without a module name, lists installed and latest versions', async () => {
    const env = await scenario({}, {});
    const list = await listUpdates({ cwd: env.root });
    expect(list.find(l => l.name === 'upd')).toMatchObject({
      installed: '1.0.0',
      latest: '1.1.0',
      updatable: true,
    });
    expect(list.every(l => !l.error)).toBe(true);
  });
});
