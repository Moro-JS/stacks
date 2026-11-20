import { describe, test, expect } from '@jest/globals';
import { mkdtemp, rm, readFile, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addModule } from '../../src/cli/add.js';
import { MODULE_NAMES, getModuleManifest } from '../../src/cli/modules.js';
import { scaffoldStack } from '../../src/cli/scaffold.js';
import { QUEUE_ADAPTER_DEPS } from '../../templates/modules/jobs/config.js';
import { belowFrameworkPeers } from './peer-ranges.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const templatesRoot = join(packageRoot, 'templates');

/** The entry of {@link bareProject}, with `createApp` called as given. */
const entryWith = (createAppCall: string, imports = "import { createApp } from '@morojs/moro';") =>
  [
    imports,
    '',
    `const app = await ${createAppCall};`,
    'const config = app.getConfig();',
    '',
    'app.listen(() => console.log(config.server.port));',
    '',
  ].join('\n');

/** A minimal app project on disk (entry + package.json + env). */
async function bareProject(dir: string, entry = entryWith('createApp()')) {
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'src', 'index.ts'), entry);
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'demo', dependencies: {} }, null, 2)
  );
  await writeFile(join(dir, '.env'), 'PORT=3000\n');
  await writeFile(join(dir, '.env.example'), 'PORT=\n');
}

describe('module registry', () => {
  test('auth module is registered with deps + wiring', () => {
    expect(MODULE_NAMES).toContain('auth');
    const auth = getModuleManifest('auth')!;
    expect(auth.dependencies['better-sqlite3']).toBeDefined();
    expect(auth.devDependencies?.['@types/better-sqlite3']).toBeDefined();
    expect(auth.wiring.imports.join('')).toContain('authMiddleware');
    expect(auth.env.AUTH_SECRET).toBeDefined();
  });

  test('billing module is registered with deps + wiring', () => {
    expect(MODULE_NAMES).toContain('billing');
    const billing = getModuleManifest('billing')!;
    expect(billing.dependencies['better-sqlite3']).toBeDefined();
    expect(billing.wiring.imports.join('')).toContain('registerBillingRoutes');
    expect(billing.env.STRIPE_SECRET_KEY).toBeDefined();
  });

  test('tenancy module is registered with deps + wiring', () => {
    expect(MODULE_NAMES).toContain('tenancy');
    const tenancy = getModuleManifest('tenancy')!;
    expect(tenancy.dependencies['better-sqlite3']).toBeDefined();
    expect(tenancy.wiring.imports.join('')).toContain('registerTenancyRoutes');
    expect(tenancy.wiring.setup.join('')).toContain('resolveOrg');
  });

  test('every module dependency range starts inside the framework peer range', () => {
    for (const name of MODULE_NAMES) {
      const manifest = getModuleManifest(name)!;
      expect(
        belowFrameworkPeers({ ...manifest.dependencies, ...manifest.devDependencies })
      ).toEqual([]);
    }
  });

  test('jobs queue adapter driver ranges start inside the framework peer range', () => {
    for (const drivers of Object.values(QUEUE_ADAPTER_DEPS)) {
      const ranges = Object.fromEntries(drivers.map(d => [d.name, d.version]));
      expect(belowFrameworkPeers(ranges)).toEqual([]);
    }
  });
});

describe('addModule', () => {
  test('copies the auth module, wires the entry, merges deps + env', async () => {
    const work = await mkdtemp(join(tmpdir(), 'moro-add-'));
    try {
      await bareProject(work);
      const outcome = await addModule({ module: 'auth', projectDir: work, templatesRoot });

      // Module source copied.
      expect(existsSync(join(work, 'src', 'modules', 'auth', 'index.ts'))).toBe(true);
      expect(existsSync(join(work, 'src', 'modules', 'auth', 'store.ts'))).toBe(true);
      expect(outcome.written).toContain(join('src', 'modules', 'auth', 'routes.ts'));

      // Entry auto-wired.
      expect(outcome.wired).toBe(true);
      const entry = await readFile(join(work, 'src', 'index.ts'), 'utf8');
      expect(entry).toContain('authMiddleware');
      expect(entry).toContain('registerAuthRoutes(app)');
      // Wiring is before listen.
      expect(entry.indexOf('registerAuthRoutes(app)')).toBeLessThan(entry.indexOf('app.listen'));

      // Deps + env merged.
      const pkg = JSON.parse(await readFile(join(work, 'package.json'), 'utf8'));
      expect(pkg.dependencies['better-sqlite3']).toBeDefined();
      const env = await readFile(join(work, '.env'), 'utf8');
      // .env gets a generated signing secret, never the manifest placeholder
      const secret = /^AUTH_SECRET=(.*)$/m.exec(env)?.[1] ?? '';
      expect(secret).toMatch(/^[0-9a-f]{64}$/);
      expect(env).not.toContain('change-me');
      // .env.example carries the key with no value
      expect(await readFile(join(work, '.env.example'), 'utf8')).toMatch(/^AUTH_SECRET=$/m);
      expect(outcome.envKeys).toContain('AUTH_SECRET');
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  test('refuses to overwrite an existing module without force', async () => {
    const work = await mkdtemp(join(tmpdir(), 'moro-add-'));
    try {
      await bareProject(work);
      await addModule({ module: 'auth', projectDir: work, templatesRoot });
      await expect(addModule({ module: 'auth', projectDir: work, templatesRoot })).rejects.toThrow(
        /already exists/
      );
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  test('unknown module throws', async () => {
    await expect(addModule({ module: 'nope', templatesRoot })).rejects.toThrow(/Unknown module/);
  });

  test('refuses to add into the @morojs/stacks package itself (no pollution)', async () => {
    const work = await mkdtemp(join(tmpdir(), 'moro-guard-'));
    try {
      // Simulate running `add` from the package root.
      await writeFile(
        join(work, 'package.json'),
        JSON.stringify({ name: '@morojs/stacks', version: '0.1.0' }, null, 2)
      );
      await expect(addModule({ module: 'auth', projectDir: work, templatesRoot })).rejects.toThrow(
        /Refusing to add a module into the @morojs\/stacks package/
      );
      // And it must not have written anything before refusing.
      expect(existsSync(join(work, 'src', 'modules'))).toBe(false);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });
});

describe('addModule: options a module needs on createApp()', () => {
  const REALTIME_CALL = 'createApp({ websocket: { adapter: new SocketIOAdapter() } })';
  const readEntry = (dir: string) => readFile(join(dir, 'src', 'index.ts'), 'utf8');

  /** Run `fn` in a bare project created with `entry`, then remove it. */
  async function inProject(entry: string, fn: (dir: string) => Promise<void>) {
    const work = await mkdtemp(join(tmpdir(), 'moro-add-'));
    try {
      await bareProject(work, entry);
      await fn(work);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  test('realtime turns createApp() into a call with the Socket.IO adapter and imports it', async () => {
    await inProject(entryWith('createApp()'), async work => {
      const outcome = await addModule({ module: 'realtime', projectDir: work, templatesRoot });

      const entry = await readEntry(work);
      expect(entry).toContain(`const app = await ${REALTIME_CALL};`);
      expect(entry).toContain("import { createApp, SocketIOAdapter } from '@morojs/moro';");
      expect(entry).toContain("import { registerRealtime } from './modules/realtime/index.js';");
      expect(entry.indexOf('registerRealtime(app);')).toBeLessThan(entry.indexOf('app.listen'));

      expect(outcome.wired).toBe(true);
      expect(outcome.appOptions).toEqual([{ key: 'websocket', state: 'added' }]);
      // The notes report the edit; none of them leaves a step for the user.
      expect(outcome.notes[0]).toBe(`src/index.ts now creates the app with ${REALTIME_CALL}.`);
      expect(outcome.notes.join('\n')).not.toMatch(/create your app with|Could not|by hand/i);
      // Straight after the edit: which server the whole app runs on from now on.
      expect(outcome.notes[1]).toContain('uses the Socket.IO adapter');
      expect(outcome.notes[1]).toContain('Node.js HTTP server instead of the native engine');
      expect(outcome.notes[1]).toContain('every HTTP route of the app');
    });
  });

  test('adding realtime a second time leaves the entry unchanged', async () => {
    await inProject(entryWith('createApp()'), async work => {
      await addModule({ module: 'realtime', projectDir: work, templatesRoot });
      const once = await readEntry(work);

      const again = await addModule({
        module: 'realtime',
        projectDir: work,
        templatesRoot,
        force: true,
      });
      expect(await readEntry(work)).toBe(once);
      expect(once.match(/websocket/g)).toHaveLength(1);
      expect(once.match(/SocketIOAdapter/g)).toHaveLength(2);
      expect(once.match(/registerRealtime\(app\);/g)).toHaveLength(1);
      // Already the module's own value: kept, and nothing to tell the user.
      expect(again.appOptions).toEqual([{ key: 'websocket', state: 'kept' }]);
      expect(again.notes.join('\n')).not.toContain('left as it is');
    });
  });

  test('an entry wired before the option existed gets it on the next add', async () => {
    const wiredWithoutOption = [
      "import { createApp } from '@morojs/moro';",
      "import { registerRealtime } from './modules/realtime/index.js';",
      '',
      'const app = await createApp();',
      '',
      'registerRealtime(app);',
      '',
      'app.listen(() => {});',
      '',
    ].join('\n');
    await inProject(wiredWithoutOption, async work => {
      await addModule({ module: 'realtime', projectDir: work, templatesRoot });
      const entry = await readEntry(work);
      expect(entry).toContain(`const app = await ${REALTIME_CALL};`);
      expect(entry.match(/registerRealtime\(app\);/g)).toHaveLength(1);
    });
  });

  test.each([
    ['an inline option', 'createApp({ websocket: { enabled: true } })'],
    ['an empty option', 'createApp({ websocket: {} })'],
    ['a quoted key', "createApp({ 'websocket': { enabled: true }, logger: false })"],
    [
      'a commented key in a multi-line literal',
      [
        'createApp({',
        '  logger: false,',
        '  // sockets on the native engine',
        '  websocket: {',
        '    enabled: true,',
        "    options: { cors: { origin: 'https://app.example.com' } },",
        '  },',
        '})',
      ].join('\n'),
    ],
    ['a shorthand property', 'createApp({ websocket })'],
  ])('an entry that already passes websocket options is left alone: %s', async (_label, call) => {
    await inProject(entryWith(call), async work => {
      const outcome = await addModule({ module: 'realtime', projectDir: work, templatesRoot });

      const entry = await readEntry(work);
      expect(entry).toContain(`const app = await ${call};`);
      expect(entry).not.toContain('SocketIOAdapter');
      // The module is still wired in; only the createApp call is the user's.
      expect(entry).toContain('registerRealtime(app);');
      expect(outcome.wired).toBe(true);
      expect(outcome.appOptions).toEqual([{ key: 'websocket', state: 'kept' }]);
      expect(outcome.notes[0]).toContain('already passes `websocket` to createApp()');
      expect(outcome.notes[0]).toContain(REALTIME_CALL);
    });
  });

  test('other createApp options are kept next to the added one', async () => {
    await inProject(entryWith('createApp({ logger: false })'), async work => {
      await addModule({ module: 'realtime', projectDir: work, templatesRoot });
      expect(await readEntry(work)).toContain(
        'const app = await createApp({ websocket: { adapter: new SocketIOAdapter() }, logger: false });'
      );
    });

    const multiline = ['createApp({', '  logger: false,', "  server: { host: '127.0.0.1' },", '})'];
    await inProject(entryWith(multiline.join('\n')), async work => {
      await addModule({ module: 'realtime', projectDir: work, templatesRoot });
      expect(await readEntry(work)).toContain(
        [
          'const app = await createApp({',
          '  websocket: { adapter: new SocketIOAdapter() },',
          '  logger: false,',
          "  server: { host: '127.0.0.1' },",
          '});',
        ].join('\n')
      );
    });

    await inProject(entryWith('createApp({})'), async work => {
      await addModule({ module: 'realtime', projectDir: work, templatesRoot });
      expect(await readEntry(work)).toContain(`const app = await ${REALTIME_CALL};`);
    });
  });

  test('the adapter import joins a multi-line import, or gets its own line', async () => {
    const multilineImport = ['import {', '  createApp,', '  z', "} from '@morojs/moro';"];
    await inProject(entryWith('createApp()', multilineImport.join('\n')), async work => {
      await addModule({ module: 'realtime', projectDir: work, templatesRoot });
      expect(await readEntry(work)).toContain(
        ['import {', '  createApp,', '  z,', '  SocketIOAdapter,', "} from '@morojs/moro';"].join(
          '\n'
        )
      );
    });

    await inProject(
      entryWith('moro.createApp()', "import * as moro from '@morojs/moro';"),
      async work => {
        await addModule({ module: 'realtime', projectDir: work, templatesRoot });
        const entry = await readEntry(work);
        expect(entry).toContain("import { SocketIOAdapter } from '@morojs/moro';");
        expect(entry).toContain(
          'const app = await moro.createApp({ websocket: { adapter: new SocketIOAdapter() } });'
        );
      }
    );
  });

  test.each([
    ['a variable', 'createApp(options)'],
    ['a spread', 'createApp({ ...options })'],
    ['another factory', 'createAppEdge()'],
  ])(
    'a call that cannot be edited is left alone and the notes say what to write: %s',
    async (_label, call) => {
      const entry = entryWith(call, "import { createApp, createAppEdge } from '@morojs/moro';");
      await inProject(entry, async work => {
        const outcome = await addModule({ module: 'realtime', projectDir: work, templatesRoot });

        const after = await readEntry(work);
        expect(after).toContain(`const app = await ${call};`);
        expect(after).not.toContain('SocketIOAdapter');
        expect(outcome.appOptions).toEqual([{ key: 'websocket', state: 'manual' }]);
        expect(outcome.notes[0]).toContain(REALTIME_CALL);
        expect(outcome.notes[0]).toContain("import SocketIOAdapter from '@morojs/moro'");
      });
    }
  );

  test('a createApp() mentioned in a comment or a string is not the call that is edited', async () => {
    const entry = [
      "import { createApp } from '@morojs/moro';",
      '',
      '// createApp() reads moro.config.ts on its own',
      "const hint = 'createApp()';",
      'const app = await createApp();',
      '',
      'app.listen(() => console.log(hint));',
      '',
    ].join('\n');
    await inProject(entry, async work => {
      await addModule({ module: 'realtime', projectDir: work, templatesRoot });
      const after = await readEntry(work);
      expect(after).toContain('// createApp() reads moro.config.ts on its own');
      expect(after).toContain("const hint = 'createApp()';");
      expect(after).toContain(`const app = await ${REALTIME_CALL};`);
    });
  });

  test('a module without createApp options does not touch the call', async () => {
    await inProject(entryWith('createApp()'), async work => {
      const outcome = await addModule({ module: 'jobs', projectDir: work, templatesRoot });
      expect(await readEntry(work)).toContain('const app = await createApp();');
      expect(outcome.appOptions).toEqual([]);
    });
  });

  test('wiring imports go after an import statement that spans several lines', async () => {
    const entry = [
      "import 'dotenv/config';",
      'import {',
      '  createApp,',
      '  z,',
      "} from '@morojs/moro';",
      '',
      'const app = await createApp();',
      '',
      'app.listen(() => console.log(z));',
      '',
    ].join('\n');
    await inProject(entry, async work => {
      await addModule({ module: 'jobs', projectDir: work, templatesRoot });
      expect(await readEntry(work)).toContain(
        [
          'import {',
          '  createApp,',
          '  z,',
          "} from '@morojs/moro';",
          "import { registerJobs } from './modules/jobs/index.js';",
        ].join('\n')
      );
    });
  });

  test.each(['api', 'saas', 'edge'])(
    'realtime added to a scaffolded %s project creates the app with the adapter',
    async stack => {
      const work = await mkdtemp(join(tmpdir(), 'moro-add-stack-'));
      try {
        const { projectDir } = await scaffoldStack({
          projectName: 'demo',
          stack,
          targetDir: work,
        });
        const outcome = await addModule({ module: 'realtime', projectDir });

        const entry = await readEntry(projectDir);
        expect(entry).toContain(`const app = await ${REALTIME_CALL};`);
        expect(entry).toMatch(/import \{ createApp, SocketIOAdapter \} from '@morojs\/moro';/);
        expect(outcome.appOptions).toEqual([{ key: 'websocket', state: 'added' }]);
        const pkg = JSON.parse(await readFile(join(projectDir, 'package.json'), 'utf8'));
        expect(pkg.dependencies['socket.io']).toBeDefined();
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    }
  );

  test.each(['vercel-edge', 'cloudflare-workers', 'aws-lambda'] as const)(
    'a serverless edge entry (%s) is not given the option, and the notes say why',
    async runtime => {
      const work = await mkdtemp(join(tmpdir(), 'moro-add-stack-'));
      try {
        const { projectDir } = await scaffoldStack({
          projectName: 'demo',
          stack: 'edge',
          runtime,
          targetDir: work,
        });
        const before = await readEntry(projectDir);
        const outcome = await addModule({ module: 'realtime', projectDir });

        const entry = await readEntry(projectDir);
        expect(entry).not.toContain('SocketIOAdapter');
        expect(entry).toContain(before.match(/const app = await createApp\w+\(\);/)![0]);
        expect(outcome.appOptions).toEqual([{ key: 'websocket', state: 'manual' }]);
        expect(outcome.notes[0]).toContain('No createApp(...) call found');
        expect(outcome.notes.join('\n')).toContain('a serverless entry');
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    }
  );

  test.each([
    ['realtime last', ['auth', 'billing', 'tenancy', 'jobs', 'graphql', 'realtime']],
    ['realtime first', ['realtime', 'auth', 'billing', 'tenancy', 'jobs', 'graphql']],
  ])('all modules added together keep one websocket option: %s', async (_label, order) => {
    const work = await mkdtemp(join(tmpdir(), 'moro-add-stack-'));
    try {
      const { projectDir } = await scaffoldStack({
        projectName: 'demo',
        stack: 'api',
        targetDir: work,
      });
      for (const name of order) await addModule({ module: name, projectDir });

      const entry = await readEntry(projectDir);
      expect(entry).toContain(`const app = await ${REALTIME_CALL};`);
      expect(entry.match(/websocket/g)).toHaveLength(1);
      expect(entry.match(/from '@morojs\/moro';/g)).toHaveLength(1);
      for (const name of MODULE_NAMES) {
        for (const line of getModuleManifest(name)!.wiring.setup) {
          expect(entry.split('\n').filter(l => l === line)).toHaveLength(1);
        }
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });
});
