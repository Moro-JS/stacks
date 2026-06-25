import { describe, test, expect } from '@jest/globals';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planScaffold, scaffoldStack } from '../../src/cli/scaffold.js';
import { ejectStack } from '../../src/cli/eject.js';
import { STACK_NAMES } from '../../src/stacks/registry.js';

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

  test('database selection pulls the right driver', () => {
    const pg = planScaffold({ projectName: 'demo', stack: 'saas', database: 'postgres' });
    expect(pg.dependencies['pg']).toBeDefined();

    const mysql = planScaffold({ projectName: 'demo', stack: 'saas', database: 'mysql' });
    expect(mysql.dependencies['mysql2']).toBeDefined();
  });

  test('unknown stack throws a helpful error', () => {
    expect(() => planScaffold({ projectName: 'demo', stack: 'nope' })).toThrow(/Unknown stack/);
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
