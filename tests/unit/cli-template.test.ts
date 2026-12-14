import { describe, test, expect } from '@jest/globals';
import { renderBaseTemplate, type BaseTemplateOptions } from '../../src/cli/template.js';

const base = (over: Partial<BaseTemplateOptions> = {}): BaseTemplateOptions => ({
  name: 'my-app',
  packageManager: 'pnpm',
  database: 'postgres',
  ...over,
});
const json = (files: Record<string, string>, path: string): any => JSON.parse(files[path]);

describe('renderBaseTemplate', () => {
  test('pnpm: workspace file, no workspaces field, workspace:* specifiers', () => {
    const files = renderBaseTemplate(base());
    expect(files['pnpm-workspace.yaml']).toBe(
      "packages:\n  - 'apps/*'\n  - 'modules/*/*'\n  - 'packages/*'\n"
    );
    expect(json(files, 'package.json').workspaces).toBeUndefined();
    expect(json(files, 'apps/api/package.json').dependencies['@stack/db']).toBe('workspace:*');
    expect(json(files, 'apps/web/package.json').dependencies['@stack/ui']).toBe('workspace:*');
    expect(json(files, 'package.json').scripts.build).toBe('pnpm -r --if-present run build');
  });

  test('npm: workspaces field, no workspace file, * specifiers', () => {
    const files = renderBaseTemplate(base({ packageManager: 'npm' }));
    expect(files['pnpm-workspace.yaml']).toBeUndefined();
    expect(json(files, 'package.json').workspaces).toEqual(['apps/*', 'modules/*/*', 'packages/*']);
    expect(json(files, 'apps/api/package.json').dependencies['@stack/db']).toBe('*');
    expect(json(files, 'apps/web/package.json').dependencies['@stack/ui']).toBe('*');
    expect(json(files, 'package.json').scripts.test).toBe('npm run test --workspaces --if-present');
    expect(Object.values(files).join('\n')).not.toContain('workspace:*');
  });

  test('Dockerfiles: one variant per package manager, no markers left, one build context', () => {
    for (const pm of ['pnpm', 'npm'] as const) {
      const files = renderBaseTemplate(base({ packageManager: pm }));
      for (const path of ['apps/api/Dockerfile', 'apps/web/Dockerfile']) {
        const text = files[path];
        expect(text).not.toMatch(/^#(pnpm|npm) /m);
        expect(text).toContain(pm === 'pnpm' ? 'pnpm install' : 'npm ci');
        expect(text).not.toContain(pm === 'pnpm' ? 'npm ci' : 'pnpm install');
        expect(text).toContain('COPY .deploy-vendor* /vendor/');
      }
      const server = files['apps/api/Dockerfile'];
      expect(server).toContain('WORKDIR /app/apps/api');
      expect(server).toContain('USER node');
      expect(server).toContain('CMD ["node", "dist/api.js"]');
      expect(server).toContain('COPY --chown=node:node apps/api/drizzle ./drizzle');
      const web = files['apps/web/Dockerfile'];
      expect(web).toContain('USER node');
      expect(web).toContain('.next/standalone');
      expect(web).toContain('CMD ["node", "server.js"]');
      expect(files['.dockerignore']).toMatch(/^\.env$/m);
      expect(files['.dockerignore']).toMatch(/^\*\*\/node_modules$/m);
    }
  });

  test('accepts sqlite and keeps its data folder out of git and images', () => {
    const files = renderBaseTemplate({ ...base(), database: 'sqlite' });
    expect(files['.gitignore']).toMatch(/^\/data$/m);
    expect(files['.dockerignore']).toMatch(/^data$/m);
    expect(() => renderBaseTemplate({ ...base(), database: 'oracle' as never })).toThrow(
      /Unknown database/
    );
  });

  test('the server app builds a bundle and has the four entry files', () => {
    const files = renderBaseTemplate(base());
    const api = json(files, 'apps/api/package.json');
    // The bundler belongs to the CLI: an app that declares one can split libraries under pnpm.
    expect(api.scripts.build).toBe('morojs-stacks build');
    expect(api.devDependencies.esbuild).toBeUndefined();
    expect(files['apps/api/build.mjs']).toBeUndefined();
    for (const entry of ['api', 'worker', 'migrate', 'realtime']) {
      expect(files[`apps/api/src/${entry}.ts`]).toBeDefined();
    }
    expect(files['apps/api/src/realtime.ts']).toContain("process: 'realtime'");
  });

  test('validates the project name', () => {
    for (const bad of ['', 'My-App', 'my app', '-x', '.x', '../x', '@scope/x', 'a'.repeat(215)]) {
      expect(() => renderBaseTemplate(base({ name: bad }))).toThrow(/Invalid project name/);
    }
    expect(() => renderBaseTemplate(base({ name: 'app_1.x-y' }))).not.toThrow();
  });

  test('overrides go to pnpm.overrides or overrides, and only when given', () => {
    const overrides = { '@morojs/stacks': 'link:/x/stacks', '@morojs/moro': 'link:/x/moro' };
    const pnpm = json(renderBaseTemplate(base({ overrides })), 'package.json');
    expect(pnpm.pnpm.overrides).toEqual(overrides);
    expect(pnpm.overrides).toBeUndefined();
    const npm = json(
      renderBaseTemplate(base({ packageManager: 'npm', overrides })),
      'package.json'
    );
    expect(npm.overrides).toEqual(overrides);
    expect(npm.pnpm).toBeUndefined();
    // npm refuses an override that differs from a direct dependency's specifier.
    expect(npm.devDependencies['@morojs/stacks']).toBe('link:/x/stacks');
    expect(pnpm.devDependencies['@morojs/stacks']).toBe('^1.0.0');
    const none = json(renderBaseTemplate(base({ overrides: {} })), 'package.json');
    expect(none.pnpm).toBeUndefined();
    expect(none.overrides).toBeUndefined();
  });

  test('is deterministic, with sorted keys', () => {
    const a = renderBaseTemplate(base());
    const b = renderBaseTemplate(base());
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(Object.keys(a)).toEqual([...Object.keys(a)].sort());
  });

  test('the root package declares only the CLI', () => {
    for (const packageManager of ['pnpm', 'npm'] as const) {
      const pkg = json(renderBaseTemplate(base({ packageManager })), 'package.json');
      expect(pkg.dependencies).toBeUndefined();
      expect(Object.keys(pkg.devDependencies)).toEqual(['@morojs/stacks']);
      expect(pkg.private).toBe(true);
      expect(pkg.name).toBe('my-app');
    }
  });

  test('ships placeholders for generated files, never real generated content', () => {
    const files = renderBaseTemplate(base());
    const paths = Object.keys(files);
    expect(paths.filter(p => p.startsWith('packages/db/'))).toEqual([]);
    expect(paths.filter(p => p.includes('(modules)'))).toEqual([]);
    for (const absent of [
      'deploy/compose.yaml',
      '.env',
      '.env.example',
      'moro.stack.json',
      'moro.lock.json',
    ]) {
      expect(paths).not.toContain(absent);
    }
    expect(files['apps/api/src/modules.gen.ts']).toContain('modules: ModuleDefinition[] = []');
    expect(files['apps/web/src/modules.gen.ts']).toContain('modules: WebModule[] = []');
    expect(files['apps/web/src/modules.gen.ts']).toContain("from '@morojs/stacks/web'");
    expect(files['apps/web/src/contracts.gen.ts']).toContain('contracts = {} as const');
    expect(files['apps/web/modules.gen.mjs']).toContain('transpilePackages = []');
  });

  test('the entry files pass the app-owned stack.config.ts to createStack', () => {
    const files = renderBaseTemplate(base());
    for (const entry of ['api', 'worker', 'realtime']) {
      const text = files[`apps/api/src/${entry}.ts`];
      expect(text).toContain("import { config } from './stack.config.js';");
      expect(text).toMatch(/roles,\n {2}config,\n/);
    }
    const config = files['apps/api/src/stack.config.ts'];
    expect(config).toContain('defineStackConfig<ModuleOptions>');
    expect(config).toContain("from './modules.gen.js'");
    // The empty generated list the template ships is what `gen` writes for a project with no modules.
    expect(files['apps/api/src/modules.gen.ts']).toContain('export type ModuleOptions = {};');
  });

  test('every placeholder is substituted', () => {
    for (const packageManager of ['pnpm', 'npm'] as const) {
      const files = renderBaseTemplate(base({ packageManager, name: 'acme-site' }));
      for (const [path, content] of Object.entries(files)) {
        expect(`${path}: ${/\{\{(?:name|run:\w+)\}\}/.exec(content)?.[0] ?? ''}`).toBe(`${path}: `);
      }
      expect(files['README.md']).toContain('# acme-site');
      expect(files['apps/web/app/layout.tsx']).toContain("default: 'acme-site'");
      expect(files['apps/web/app/(auth)/layout.tsx']).toContain("'acme-site'");
    }
  });

  test('contains the files the base template promises', () => {
    const paths = Object.keys(renderBaseTemplate(base()));
    for (const p of [
      'tsconfig.base.json',
      '.gitignore',
      'README.md',
      'apps/api/src/api.ts',
      'apps/api/src/worker.ts',
      'apps/api/src/migrate.ts',
      'apps/api/src/roles.ts',
      'apps/api/src/stack.config.ts',
      'apps/api/drizzle/.gitkeep',
      'apps/web/next.config.mjs',
      'apps/web/postcss.config.mjs',
      'apps/web/app/layout.tsx',
      'apps/web/app/globals.css',
      'apps/web/app/not-found.tsx',
      'apps/web/app/error.tsx',
      'apps/web/app/(app)/layout.tsx',
      'apps/web/app/(app)/page.tsx',
      'apps/web/app/(app)/settings/page.tsx',
      'apps/web/app/(auth)/layout.tsx',
      'apps/web/app/(bare)/layout.tsx',
      'apps/web/src/shell.ts',
      'apps/web/src/api.ts',
      'apps/web/src/session.ts',
      'apps/web/messages/en.json',
      'apps/web/components.json',
      'packages/ui/components.json',
      'packages/ui/src/lib/utils.ts',
      'packages/ui/src/styles/globals.css',
    ]) {
      expect(paths).toContain(p);
    }
  });

  test('the web shell: dependencies, UI components and message keys', () => {
    for (const packageManager of ['pnpm', 'npm'] as const) {
      const files = renderBaseTemplate(base({ packageManager }));
      const web = json(files, 'apps/web/package.json');
      for (const dep of ['@morojs/client', '@morojs/stacks', '@stack/ui', 'next', 'react']) {
        expect(web.dependencies[dep]).toBeDefined();
      }
      expect(web.scripts.start).toBe('node start.mjs');
      expect(files['apps/web/start.mjs']).toContain('.next/standalone/apps/web/server.js');
      const ui = json(files, 'packages/ui/package.json');
      for (const dep of [
        '@base-ui/react',
        'class-variance-authority',
        'cn',
        'lucide-react',
        'next-themes',
        'sonner',
        'tw-animate-css',
      ]) {
        expect(ui.dependencies[dep]).toBeDefined();
      }
      expect(ui.dependencies['@radix-ui/react-toast']).toBeUndefined();
      expect(Object.keys(ui.exports)).toEqual([
        './globals.css',
        './lib/*',
        './components/*',
        './hooks/*',
      ]);
    }
    const files = renderBaseTemplate(base());
    // Real shadcn/ui: the same style, base color and icon library in both packages, and the
    // aliases a `shadcn add` run in apps/web needs to write into packages/ui.
    const webJson = JSON.parse(files['apps/web/components.json']);
    const uiJson = JSON.parse(files['packages/ui/components.json']);
    for (const key of ['style', 'iconLibrary']) expect(webJson[key]).toBe(uiJson[key]);
    expect(webJson.tailwind.baseColor).toBe(uiJson.tailwind.baseColor);
    expect(webJson.aliases.ui).toBe('@stack/ui/components');
    expect(webJson.aliases.utils).toBe('@stack/ui/lib/utils');
    expect(uiJson.aliases.components).toBe('@stack/ui/components');
    expect(json(files, 'apps/web/tsconfig.json').compilerOptions.paths['@stack/ui/*']).toEqual([
      '../../packages/ui/src/*',
    ]);
    for (const name of [
      'alert',
      'avatar',
      'badge',
      'button',
      'card',
      'checkbox',
      'dialog',
      'dropdown-menu',
      'input',
      'label',
      'select',
      'sheet',
      'skeleton',
      'sonner',
      'table',
      'tabs',
      'textarea',
      'empty-state',
      'form-field',
      'page-header',
    ]) {
      expect(files[`packages/ui/src/components/${name}.tsx`]).toBeDefined();
    }
    expect(files['packages/ui/src/index.ts']).toBeUndefined();
    // Nothing imports the old barrel.
    for (const [path, content] of Object.entries(files)) {
      if (/\.tsx?$/.test(path)) expect(content).not.toMatch(/from '@stack\/ui'/);
    }
    // Every `t('shell.…')` the shell's source asks for is in its catalog.
    const catalog = JSON.parse(files['apps/web/messages/en.json']) as Record<string, string>;
    const used = new Set<string>();
    for (const [path, content] of Object.entries(files)) {
      if (!path.startsWith('apps/web/') || !/\.tsx?$/.test(path)) continue;
      for (const m of content.matchAll(/\bt\('(shell\.[A-Za-z.]+)'/g)) used.add(m[1]);
    }
    expect(used.size).toBeGreaterThan(10);
    expect([...used].filter(k => !(k in catalog))).toEqual([]);
  });
});
