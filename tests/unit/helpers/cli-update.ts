// A registry that publishes versions of one module, and a project that installs it, for the
// `update` and `pack` tests. Providers come from the shared fixture tree (PostgreSQL project).
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { addModules } from '../../../src/cli/install.js';
import { loadProject } from '../../../src/cli/project.js';
import { buildRegistry } from '../../../src/cli/registry/build.js';
import type { Project } from '../../../src/cli/types.js';
import { fixtureTree, makeProjectDir, manifestOf, tempDir, writeTree } from './cli-fixtures.js';

export const TABLES_V1 = `import { table, t } from '@morojs/stacks/kit';

export const things = table('upd_things', {
  id: t.id(),
  name: t.string(50),
});
`;

export const SERVICE_V1 = `${Array.from({ length: 20 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join('\n')}\n`;

export function updManifest(fields: Record<string, unknown> = {}): string {
  return manifestOf({
    name: 'upd',
    kind: 'feature',
    version: '1.0.0',
    description: 'A module that gets updated.',
    requires: ['db'],
    databases: ['postgres'],
    env: { UPD_ONE: { default: '1', description: 'First key' } },
    server: { tables: './server/tables.ts' },
    ...fields,
  });
}

export function v1Files(): Record<string, string> {
  return {
    'module.json': updManifest(),
    'server/tables.ts': TABLES_V1,
    'server/service.ts': SERVICE_V1,
    'server/other.ts': 'export const other = 1;\n',
    'README.md': '# upd\n',
  };
}

export interface UpdateEnv {
  root: string;
  registry: string;
  project(): Promise<Project>;
  /** Publishes `files` as the whole module at its manifest's version. */
  publish(files: Record<string, string>): Promise<void>;
  file(path: string): string;
}

export async function makeUpdateEnv(): Promise<UpdateEnv> {
  const from = await tempDir('stacks-upd-src-');
  const registry = await tempDir('stacks-upd-reg-');
  const providers = Object.fromEntries(
    Object.entries(fixtureTree).filter(([k]) => k.startsWith('providers/'))
  );
  await writeTree(from, providers);
  const publish = async (files: Record<string, string>): Promise<void> => {
    await rm(join(from, 'modules'), { recursive: true, force: true });
    for (const [path, content] of Object.entries(files)) {
      const full = join(from, 'modules/upd', path);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, content);
    }
    await buildRegistry({ from, out: registry });
  };
  await publish(v1Files());
  const root = await makeProjectDir({ registries: { default: registry } });
  await addModules(await loadProject(root), ['upd']);
  return {
    root,
    registry,
    project: () => loadProject(root),
    publish,
    file: path => join(root, 'modules/upd', path),
  };
}
