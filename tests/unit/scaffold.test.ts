import { describe, test, expect } from '@jest/globals';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planScaffold, scaffoldStack } from '../../src/cli/scaffold.js';
import { ejectStack } from '../../src/cli/eject.js';
import { STACK_NAMES } from '../../src/stacks/registry.js';
import { saasStack } from '../../src/stacks/saas/index.js';
import { belowFrameworkPeers, floorIsWithin } from './peer-ranges.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const sourceRoot = join(packageRoot, 'src', 'stacks');

describe('planScaffold', () => {
  test('every stack scaffolds a coherent project', () => {
    for (const stack of STACK_NAMES) {
      const plan = planScaffold({ projectName: 'demo', stack });
      const paths = plan.files.map(f => f.path);
      expect(paths).toContain('package.json');
      expect(paths).toContain('tsconfig.json');
      expect(paths).toContain('src/index.ts');
      // Always depends on the framework + the stacks package.
      expect(plan.dependencies['@morojs/moro']).toBeDefined();
      expect(plan.dependencies['@morojs/stacks']).toBeDefined();
      // package.json is valid JSON with the project name.
      const pkg = JSON.parse(plan.files.find(f => f.path === 'package.json')!.content);
      expect(pkg.name).toBe('demo');
      expect(pkg.type).toBe('module');
      // Generated entry wires the stack's preset.
      const index = plan.files.find(f => f.path === 'src/index.ts')!.content;
      expect(index).toContain(`${stack}Stack`);
    }
  });

  test('node entrypoints load .env first; serverless entrypoints do not', () => {
    for (const stack of STACK_NAMES) {
      const plan = planScaffold({ projectName: 'demo', stack });
      const index = plan.files.find(f => f.path === 'src/index.ts')!.content;
      const imports = index.split('\n').filter(line => line.startsWith('import '));
      // First import, so modules that read process.env while loading see .env
      expect(imports[0]).toBe("import 'dotenv/config';");
      expect(plan.dependencies['dotenv']).toBeDefined();
      const pkg = JSON.parse(plan.files.find(f => f.path === 'package.json')!.content);
      expect(pkg.dependencies.dotenv).toBeDefined();
    }

    for (const runtime of ['vercel-edge', 'cloudflare-workers', 'aws-lambda'] as const) {
      const plan = planScaffold({ projectName: 'demo', stack: 'edge', runtime });
      const index = plan.files.find(f => f.path === 'src/index.ts')!.content;
      expect(index).not.toContain('dotenv');
      expect(plan.dependencies['dotenv']).toBeUndefined();
    }
  });

  test('moro.config.ts offers trustProxy as a commented line and sets no value', () => {
    for (const stack of STACK_NAMES) {
      const plan = planScaffold({ projectName: 'demo', stack });
      const config = plan.files.find(f => f.path === 'moro.config.ts')!.content;
      expect(config).toMatch(
        /host: [^\n]+\n\s+\/\/ Behind a load balancer or reverse proxy, set this: [^\n]+\n\s+\/\/ trustProxy: 1,\n/
      );
      expect(config).not.toMatch(/^\s*trustProxy:/m);
    }
  });

  test('database selection pulls the right driver', () => {
    const pg = planScaffold({ projectName: 'demo', stack: 'saas', database: 'postgres' });
    expect(pg.dependencies['pg']).toBeDefined();

    const mysql = planScaffold({ projectName: 'demo', stack: 'saas', database: 'mysql' });
    expect(mysql.dependencies['mysql2']).toBeDefined();
  });

  test('every generated dependency range starts inside the framework peer range', () => {
    const databases = ['none', 'postgres', 'mysql', 'sqlite', 'mongodb'] as const;
    for (const stack of STACK_NAMES) {
      for (const database of databases) {
        const plan = planScaffold({ projectName: 'demo', stack, database });
        expect(belowFrameworkPeers({ ...plan.dependencies, ...plan.devDependencies })).toEqual([]);
      }
    }
  });

  test('generated projects depend on a zod release without the collection-size memory problem', () => {
    for (const stack of STACK_NAMES) {
      const plan = planScaffold({ projectName: 'demo', stack });
      expect(plan.dependencies.zod).toMatch(/^\^4\./);
      expect(floorIsWithin(plan.dependencies.zod, '>=4.6.6')).toBe(true);
    }
  });

  test('unknown stack throws a helpful error', () => {
    expect(() => planScaffold({ projectName: 'demo', stack: 'nope' })).toThrow(/Unknown stack/);
  });
});

describe('saas preset peer dependencies', () => {
  test('every database and mail driver range starts inside the framework peer range', () => {
    const databases = ['postgres', 'postgresql', 'mysql', 'sqlite', 'mongodb'];
    const mailAdapters = ['console', 'resend', 'sendgrid', 'ses', 'nodemailer'] as const;
    for (const type of databases) {
      for (const adapter of mailAdapters) {
        const described = saasStack({
          database: { type, connection: {} },
          email: { adapter },
        } as any).describe();
        const ranges = Object.fromEntries(described.peerDependencies.map(p => [p.name, p.version]));
        expect(belowFrameworkPeers(ranges)).toEqual([]);
      }
    }
  });
});

describe('scaffoldStack + ejectStack (end to end on disk)', () => {
  test('scaffolds to disk then ejects the preset into owned source', async () => {
    const work = await mkdtemp(join(tmpdir(), 'moro-stacks-'));
    try {
      const outcome = await scaffoldStack({
        projectName: 'my-api',
        stack: 'api',
        targetDir: work,
      });
      const projectDir = outcome.projectDir;
      expect(existsSync(join(projectDir, 'package.json'))).toBe(true);
      expect(existsSync(join(projectDir, 'src', 'index.ts'))).toBe(true);

      // Eject expands the api preset into the project's own source.
      const ejected = await ejectStack({ stack: 'api', projectDir, sourceRoot });
      expect(ejected.written).toContain(join('src', 'stacks', 'api', 'index.ts'));

      const ejectedIndex = await readFile(
        join(projectDir, 'src', 'stacks', 'api', 'index.ts'),
        'utf8'
      );
      // Package-internal imports were rewritten to the public surface.
      expect(ejectedIndex).toContain("from '@morojs/stacks'");
      expect(ejectedIndex).not.toContain('../../runtime');
      expect(ejectedIndex).not.toContain('../../contract');

      // The app entry's import was rewired to the local stack.
      expect(ejected.rewiredEntry).toBe(join('src', 'index.ts'));
      const entry = await readFile(join(projectDir, 'src', 'index.ts'), 'utf8');
      expect(entry).toContain("from './stacks/api/index.js'");
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });
});
