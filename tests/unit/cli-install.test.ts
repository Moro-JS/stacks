import { afterEach, describe, test, expect } from '@jest/globals';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { buildRegistry } from '../../src/cli/registry/build.js';
import { addModules, removeModules, InstallError } from '../../src/cli/install.js';
import { add } from '../../src/cli/commands.js';
import { loadProject } from '../../src/cli/project.js';
import { checkSelection } from '../../src/cli/resolve.js';
import { parseManifest } from '../../src/kit/index.js';
import {
  cleanTempDirs,
  makeProjectDir,
  makeSource,
  manifestOf,
  serveDir,
  tempDir,
  writeTree,
} from './helpers/cli-fixtures.js';

afterEach(cleanTempDirs);

async function setup(
  options: { database?: 'postgres' | 'mysql'; env?: string; tree?: Record<string, string> } = {}
) {
  const from = await makeSource();
  if (options.tree) await writeTree(from, options.tree);
  const registry = await tempDir('stacks-reg-');
  await buildRegistry({ from, out: registry });
  const root = await makeProjectDir({
    database: options.database,
    registries: { default: registry },
    env: options.env,
  });
  return { from, registry, root, project: await loadProject(root) };
}

const snapshot = async (root: string) => ({
  stack: await readFile(join(root, 'moro.stack.json'), 'utf8'),
  lock: existsSync(join(root, 'moro.lock.json')),
  modules: existsSync(join(root, 'modules')),
  env: existsSync(join(root, '.env')),
});

describe('checkSelection', () => {
  const m = (fields: Record<string, unknown>) =>
    parseManifest(JSON.parse(manifestOf({ kind: 'feature', ...fields })));
  const db = m({
    name: 'db-a',
    kind: 'provider',
    slot: 'db',
    provides: ['db'],
    databases: ['postgres'],
  });

  test('orders providers first and accepts a satisfied selection', () => {
    const feature = m({
      name: 'feat',
      requires: ['db', 'events'],
      databases: ['postgres'],
      server: { tables: './t.ts' },
    });
    const queue = m({ name: 'q-a', kind: 'provider', slot: 'queue', provides: ['queue'] });
    const result = checkSelection([feature, db, queue], 'postgres');
    expect(result.problems).toEqual([]);
    expect(result.order.indexOf('db-a')).toBeLessThan(result.order.indexOf('feat'));
  });

  test('reports missing and duplicate providers, dialect, tables without databases and kit range', () => {
    const db2 = m({
      name: 'db-b',
      kind: 'provider',
      slot: 'db',
      provides: ['db'],
      databases: ['mysql'],
    });
    const needsQueue = m({
      name: 'feat',
      requires: ['queue'],
      server: { tables: './t.ts' },
      stacks: '^2.0.0',
    });
    const { problems } = checkSelection([db, db2, needsQueue], 'postgres');
    expect(problems.join('\n')).toMatch(/provided by both "db-a" and "db-b"/);
    expect(problems.join('\n')).toMatch(/"feat" requires "queue"/);
    expect(problems.join('\n')).toMatch(/db-b" supports mysql, not postgres/);
    expect(problems.join('\n')).toMatch(/"feat" has tables but does not declare/);
    // The version in the message is this package's own, whatever it currently is.
    expect(problems.join('\n')).toMatch(
      /"feat" needs @morojs\/stacks \^2\.0\.0, this is \d+\.\d+\.\d+/
    );
  });

  test('db and queue are never provided by the kit, events always is', () => {
    const queue = m({ name: 'q', kind: 'provider', slot: 'queue', provides: ['queue'] });
    const events = m({ name: 'a', requires: ['events'] });
    expect(checkSelection([db, queue, events], 'postgres').problems).toEqual([]);
    expect(checkSelection([m({ name: 'a', requires: ['db'] })], 'postgres').problems).toHaveLength(
      3
    );
    // The kit needs both even when no module asks for them.
    expect(checkSelection([db], 'postgres').problems).toEqual([
      'the kit requires "queue", but no installed module provides it',
    ]);
  });

  test('reports a dependency cycle', () => {
    const a = m({ name: 'a', provides: ['tenant'], requires: ['identity'] });
    const b = m({ name: 'b', provides: ['identity'], requires: ['tenant'] });
    expect(checkSelection([a, b], 'postgres').problems.join()).toMatch(/cycle/);
  });
});

describe('addModules', () => {
  test('installs a feature with the providers it needs, in dependency order', async () => {
    const { project, root, registry } = await setup();
    const result = await addModules(project, ['fx-notes']);
    expect(result.installed.map(i => i.name)).toEqual(['fx-db-postgres', 'fx-queue', 'fx-notes']);
    expect(result.installed[2].source).toEqual({ type: 'registry', registry: 'default' });
    expect(result.notes.join('\n')).toMatch(
      /Added "fx-queue" \(provider\) because "fx-notes" requires "queue"/
    );

    expect(existsSync(join(root, 'modules/fx-notes/server/service.ts'))).toBe(true);
    expect(existsSync(join(root, 'modules/fx-db-mysql'))).toBe(false);
    expect(result.project.modules.map(x => x.name)).toEqual([
      'fx-db-postgres',
      'fx-notes',
      'fx-queue',
    ]);
    expect(result.project.stack.providers).toEqual({ db: 'fx-db-postgres', queue: 'fx-queue' });
    expect(result.project.stack.modules).toEqual(['fx-notes']);
    const locked = result.project.lock.modules['fx-notes'];
    expect(locked.version).toBe('1.0.0');
    expect(Object.keys(locked.files)).toEqual([
      'module.json',
      'server/service.ts',
      'server/tables.ts',
      'web/register.ts',
    ]);
    const reloaded = await loadProject(root);
    expect(reloaded.lock).toEqual(result.project.lock);
    expect(registry).toBeTruthy();
  });

  test('provider auto-resolution: several candidates fail listing them', async () => {
    const { project, root } = await setup({
      tree: {
        'providers/fx-db-postgres-b/module.json': manifestOf({
          name: 'fx-db-postgres-b',
          kind: 'provider',
          slot: 'db',
          provides: ['db'],
          databases: ['postgres'],
        }),
      },
    });
    const before = await snapshot(root);
    const err = await addModules(project, ['fx-notes']).catch(e => e);
    expect(err).toBeInstanceOf(InstallError);
    expect(err.message).toMatch(
      /several registry modules provide "db" for postgres \(fx-db-postgres, fx-db-postgres-b\)/
    );
    expect(await snapshot(root)).toEqual(before);
  });

  test('provider auto-resolution: none fails naming the capability', async () => {
    const from = await tempDir('stacks-src-');
    await writeTree(from, {
      'modules/fx-notes/module.json': manifestOf({
        name: 'fx-notes',
        kind: 'feature',
        requires: ['db'],
      }),
    });
    const registry = await tempDir('stacks-reg-');
    await buildRegistry({ from, out: registry });
    const root = await makeProjectDir({ registries: { default: registry } });
    await expect(addModules(await loadProject(root), ['fx-notes'])).rejects.toThrow(
      /no module in the registry provides "db" for postgres/
    );
  });

  test('brings in any module that provides a missing capability, transitively', async () => {
    const { project, root } = await setup({
      tree: {
        'modules/fx-ident/module.json': manifestOf({
          name: 'fx-ident',
          kind: 'feature',
          provides: ['identity'],
          requires: ['db', 'mailer'],
          databases: ['postgres'],
        }),
        'modules/fx-mail/module.json': manifestOf({
          name: 'fx-mail',
          kind: 'feature',
          provides: ['mailer'],
        }),
        'modules/fx-orgs/module.json': manifestOf({
          name: 'fx-orgs',
          kind: 'feature',
          provides: ['tenant'],
          requires: ['identity'],
          databases: ['postgres'],
        }),
      },
    });
    const result = await addModules(project, ['fx-orgs']);
    const names = result.installed.map(i => i.name);
    expect([...names].sort()).toEqual([
      'fx-db-postgres',
      'fx-ident',
      'fx-mail',
      'fx-orgs',
      'fx-queue',
    ]);
    expect(names.indexOf('fx-mail')).toBeLessThan(names.indexOf('fx-ident'));
    expect(names.indexOf('fx-ident')).toBeLessThan(names.indexOf('fx-orgs'));
    expect(result.notes).toEqual(
      expect.arrayContaining([
        'Added "fx-ident" (feature) because "fx-orgs" requires "identity".',
        'Added "fx-mail" (feature) because "fx-ident" requires "mailer".',
      ])
    );
    expect(result.project.stack.modules).toEqual(['fx-mail', 'fx-ident', 'fx-orgs']);
    expect(existsSync(join(root, 'modules/fx-ident/module.json'))).toBe(true);
  });

  test('a provider for the other dialect is never chosen', async () => {
    const { project } = await setup({ database: 'mysql' });
    const result = await addModules(project, ['fx-notes']);
    expect(result.installed.map(i => i.name)).toContain('fx-db-mysql');
    expect(result.installed.map(i => i.name)).not.toContain('fx-db-postgres');
  });

  test('validation failure leaves the project untouched', async () => {
    const { project, root } = await setup({ env: 'KEEP=1\n' });
    const before = await snapshot(root);
    await expect(addModules(project, ['fx-notes'], { resolveProviders: false })).rejects.toThrow(
      /"fx-notes" requires "db"[\s\S]*"fx-notes" requires "queue"/
    );
    // A provider for the wrong dialect is rejected too.
    await expect(addModules(project, ['fx-db-mysql'])).rejects.toThrow(
      /supports mysql, not postgres/
    );
    expect(await snapshot(root)).toEqual(before);
    expect(await readFile(join(root, '.env'), 'utf8')).toBe('KEEP=1\n');
  });

  test('refuses to overwrite without force; force replaces the files', async () => {
    const { project, root } = await setup();
    const first = await addModules(project, ['fx-notes']);
    const service = join(root, 'modules/fx-notes/server/service.ts');
    await writeFile(service, 'edited\n');
    await expect(addModules(first.project, ['fx-notes'])).rejects.toThrow(
      /already installed; pass --force to reinstall it/
    );
    expect(await readFile(service, 'utf8')).toBe('edited\n');
    const again = await addModules(first.project, ['fx-notes'], { force: true });
    expect(again.installed.map(i => i.name)).toEqual(['fx-notes']);
    expect(await readFile(service, 'utf8')).toContain('export const hello');
    expect(again.project.stack.modules).toEqual(['fx-notes']);
  });

  test('accepts a path spec and a URL registry', async () => {
    const { from, registry, project, root } = await setup();
    const byPath = await addModules(project, ['./providers/fx-db-postgres'], { cwd: from });
    expect(byPath.installed[0].source).toEqual({
      type: 'path',
      path: relative(root, join(from, 'providers/fx-db-postgres')).split(sep).join('/'),
    });

    const served = await serveDir(registry, 26420);
    try {
      const root = await makeProjectDir({ registries: { default: served.url } });
      const result = await addModules(await loadProject(root), ['fx-notes@1.0.0']);
      expect(result.installed.map(i => i.name)).toEqual(['fx-db-postgres', 'fx-queue', 'fx-notes']);
    } finally {
      await served.close();
    }
  });

  test('env: appends only new keys, generates distinct secrets, never overwrites', async () => {
    const existing = '# mine\nFX_NOTES_TTL=5\nexport DATABASE_URL=postgres://x';
    const a = await setup({ env: existing });
    const resultA = await addModules(a.project, ['fx-notes']);
    const envA = await readFile(join(a.root, '.env'), 'utf8');
    expect(envA.startsWith(`${existing}\n`)).toBe(true);
    expect(envA).toContain('FX_NOTES_TTL=5');
    expect(envA).not.toContain('FX_NOTES_TTL=72');
    expect(envA.match(/DATABASE_URL/g)).toHaveLength(1);
    expect(resultA.envAdded).toEqual(['FX_QUEUE_SECRET', 'FX_NOTES_KEY', 'FX_NOTES_EMPTY']);
    expect(envA).toMatch(/^FX_NOTES_EMPTY=$/m);
    const keyA = /^FX_NOTES_KEY=([0-9a-f]{64})$/m.exec(envA)?.[1];
    expect(keyA).toBeDefined();

    const b = await setup();
    const resultB = await addModules(b.project, ['fx-notes']);
    const envB = await readFile(join(b.root, '.env'), 'utf8');
    expect(envB).toContain('FX_NOTES_TTL=72');
    expect(resultB.envAdded).toContain('DATABASE_URL');
    const keyB = /^FX_NOTES_KEY=([0-9a-f]{64})$/m.exec(envB)?.[1];
    expect(keyB).not.toBe(keyA);

    // Installing again with force reports nothing and keeps the secret.
    const again = await addModules(resultB.project, ['fx-notes'], { force: true });
    expect(again.envAdded).toEqual([]);
    expect(await readFile(join(b.root, '.env'), 'utf8')).toBe(envB);
  });

  test('installs the real modules from the real registry', async () => {
    const registry = await tempDir('stacks-real-');
    await buildRegistry({ from: resolve('registry'), out: registry });
    const root = await makeProjectDir({ registries: { default: registry } });
    const result = await addModules(await loadProject(root), ['auth', 'tenancy']);
    const names = result.installed.map(i => i.name);
    expect(names).toEqual(expect.arrayContaining(['db-postgres', 'auth', 'tenancy']));
    expect(names.indexOf('db-postgres')).toBeLessThan(names.indexOf('auth'));
    expect(existsSync(join(root, 'modules/tenancy/server/tables.ts'))).toBe(true);
    expect(existsSync(join(root, 'modules/tenancy/server/package.json'))).toBe(false);
    expect(result.project.stack.providers.db).toBe('db-postgres');
    expect(
      checkSelection(
        result.project.modules.map(m => m.manifest),
        'postgres'
      ).problems
    ).toEqual([]);
  });
});

describe('addModules --replace', () => {
  const altQueue = {
    'providers/fx-queue-b/module.json': manifestOf({
      name: 'fx-queue-b',
      kind: 'provider',
      slot: 'queue',
      provides: ['queue'],
      requires: ['db'],
      databases: ['postgres', 'mysql'],
      env: { FX_QUEUE_B_URL: { default: 'b' }, FX_QUEUE_SECRET: { generate: true, secret: true } },
    }),
    'providers/fx-queue-b/server/index.ts': 'export default {};\n',
  };

  test('refuses without the flag and says how to swap, changing nothing', async () => {
    const { project, root } = await setup({ tree: altQueue });
    const { project: installed } = await addModules(project, [
      'fx-db-postgres',
      'fx-queue',
      'fx-notes',
    ]);
    const before = await readFile(join(root, 'moro.stack.json'), 'utf8');
    await expect(addModules(installed, ['fx-queue-b'], { programName: 'stacks' })).rejects.toThrow(
      /"queue" is already provided by fx-queue\. To swap it, run: stacks add fx-queue-b --replace/
    );
    expect(await readFile(join(root, 'moro.stack.json'), 'utf8')).toBe(before);
    expect(existsSync(join(root, 'modules/fx-queue'))).toBe(true);
  });

  test('swaps the provider: files, stack, lock and env, with the old keys left alone', async () => {
    const { project, root } = await setup({ tree: altQueue });
    const { project: installed } = await addModules(project, [
      'fx-db-postgres',
      'fx-queue',
      'fx-notes',
    ]);
    const env = await readFile(join(root, '.env'), 'utf8');
    const result = await addModules(installed, ['fx-queue-b'], { replace: true });
    expect(result.installed.map(i => i.name)).toEqual(['fx-queue-b']);
    expect(result.replaced).toEqual([
      { removed: 'fx-queue', by: 'fx-queue-b', capabilities: ['queue'] },
    ]);
    expect(existsSync(join(root, 'modules/fx-queue'))).toBe(false);
    expect(existsSync(join(root, 'modules/fx-queue-b/module.json'))).toBe(true);
    expect(result.project.stack.providers.queue).toBe('fx-queue-b');
    expect(result.project.lock.modules['fx-queue']).toBeUndefined();
    expect(result.project.lock.modules['fx-queue-b']).toBeDefined();
    // The new module's new key is added; the old module's keys are not removed.
    expect(result.envAdded).toEqual(['FX_QUEUE_B_URL']);
    const after = await readFile(join(root, '.env'), 'utf8');
    expect(after.startsWith(env)).toBe(true);
    expect(after).toContain('FX_QUEUE_B_URL=b');
    expect(result.envLeft).toEqual([]);
  });

  test('refuses a swap that would leave a requirement unmet, writing nothing', async () => {
    const { project, root } = await setup({ tree: altQueue });
    const { project: installed } = await addModules(project, [
      'fx-db-postgres',
      'fx-queue',
      'fx-notes',
    ]);
    const before = await readFile(join(root, 'moro.stack.json'), 'utf8');
    // A feature-kind module that provides "queue" but needs a capability nothing provides.
    const bad = await tempDir('stacks-bad-');
    await writeTree(bad, {
      'module.json': manifestOf({
        name: 'fx-queue-c',
        kind: 'provider',
        slot: 'queue',
        provides: ['queue'],
        requires: ['mailer'],
        databases: ['postgres'],
      }),
    });
    await expect(
      addModules(installed, [bad], { replace: true, resolveProviders: false })
    ).rejects.toThrow(/requires "mailer"/);
    expect(await readFile(join(root, 'moro.stack.json'), 'utf8')).toBe(before);
    expect(existsSync(join(root, 'modules/fx-queue'))).toBe(true);
  });

  test('never swaps the database provider', async () => {
    const { project, root } = await setup({ database: 'mysql' });
    const { project: installed } = await addModules(project, ['fx-db-mysql']);
    const other = await tempDir('stacks-db-');
    await writeTree(other, {
      'module.json': manifestOf({
        name: 'fx-db-other',
        kind: 'provider',
        slot: 'db',
        provides: ['db'],
        databases: ['mysql'],
      }),
    });
    for (const replace of [false, true]) {
      await expect(addModules(installed, [other], { replace })).rejects.toThrow(
        /database cannot be swapped.*dialect \(mysql\) is fixed/
      );
    }
    expect(existsSync(join(root, 'modules/fx-db-mysql'))).toBe(true);
  });
});

describe('add: a failed dependency install', () => {
  test('says the files are written and only the install failed, with the command to retry', async () => {
    const { root } = await setup();
    const path = process.env.PATH;
    process.env.PATH = '';
    try {
      const err = await add({ cwd: root, modules: ['fx-db-postgres'] }).catch(e => e);
      expect(err.message).toMatch(
        /^Installed fx-db-postgres, fx-queue\. The project files are updated; only the dependency install failed\./
      );
      expect(err.hint).toBe(
        'Fix the cause above, then run "npm install" in the project to finish.'
      );
    } finally {
      process.env.PATH = path;
    }
    expect(existsSync(join(root, 'modules/fx-db-postgres'))).toBe(true);
  });
});

describe('removeModules', () => {
  test('refuses while a dependant needs a capability only this module provides', async () => {
    const { project, root } = await setup();
    const { project: installed } = await addModules(project, ['fx-notes']);
    const err = await removeModules(installed, ['fx-db-postgres']).catch(e => e);
    expect(err).toBeInstanceOf(InstallError);
    expect(err.message).toMatch(/"fx-notes", "fx-queue" require "db"/);
    expect(existsSync(join(root, 'modules/fx-db-postgres'))).toBe(true);
    await expect(removeModules(installed, ['ghost'])).rejects.toThrow(/"ghost" is not installed/);
  });

  test('removes a module, updates stack and lockfile, and reports the env keys left behind', async () => {
    const { project, root } = await setup();
    const { project: installed } = await addModules(project, ['fx-notes']);
    const env = await readFile(join(root, '.env'), 'utf8');
    const result = await removeModules(installed, ['fx-notes']);
    expect(result.removed).toEqual(['fx-notes']);
    expect(result.envLeft).toEqual(['FX_NOTES_EMPTY', 'FX_NOTES_KEY', 'FX_NOTES_TTL']);
    expect(existsSync(join(root, 'modules/fx-notes'))).toBe(false);
    expect(result.project.stack.modules).toEqual([]);
    expect(result.project.lock.modules['fx-notes']).toBeUndefined();
    expect(await readFile(join(root, '.env'), 'utf8')).toBe(env);

    // The kit itself needs a queue and a database, even when no module does.
    await expect(removeModules(result.project, ['fx-queue'])).rejects.toThrow(
      /cannot remove "fx-queue": the kit's events and schedules require "queue", which only "fx-queue" provides/
    );
    // Swapping: the caller says it will re-provide the capability, and the slot is cleared.
    const gone = await removeModules(result.project, ['fx-queue'], { replacing: ['queue'] });
    expect(gone.project.stack.providers).toEqual({ db: 'fx-db-postgres' });
    await expect(removeModules(gone.project, ['fx-db-postgres'])).rejects.toThrow(
      /data access require "db"/
    );
  });

  test('removing a provider with its dependants in the same call succeeds when replacing', async () => {
    const { project } = await setup();
    const { project: installed } = await addModules(project, ['fx-notes']);
    const result = await removeModules(installed, ['fx-notes', 'fx-queue', 'fx-db-postgres'], {
      replacing: ['db', 'queue'],
    });
    expect(result.project.modules).toEqual([]);
  });
});
