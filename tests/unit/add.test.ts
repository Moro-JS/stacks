import { describe, test, expect } from '@jest/globals';
import { mkdtemp, rm, readFile, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addModule } from '../../src/cli/add.js';
import { MODULE_NAMES, getModuleManifest } from '../../src/cli/modules.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const templatesRoot = join(packageRoot, 'templates');

/** A minimal app project on disk (entry + package.json + env). */
async function bareProject(dir: string) {
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(
    join(dir, 'src', 'index.ts'),
    [
      "import { createApp } from '@morojs/moro';",
      '',
      'const app = await createApp();',
      'const config = app.getConfig();',
      '',
      'app.listen(() => console.log(config.server.port));',
      '',
    ].join('\n')
  );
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
      expect(env).toContain('AUTH_SECRET=');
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
