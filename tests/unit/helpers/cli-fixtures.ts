// Small module sources and projects for the CLI tests, built in temporary directories.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { disposeBundledRegistry } from '../../../src/cli/registries.js';

const dirs: string[] = [];

export async function tempDir(prefix = 'stacks-test-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

export async function cleanTempDirs(): Promise<void> {
  // Tests that name the `bundled` registry build it into a scratch folder of their own.
  disposeBundledRegistry();
  await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true })));
}

export async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
  }
}

export function manifestOf(fields: Record<string, unknown>): string {
  return `${JSON.stringify(
    {
      version: '1.0.0',
      description: 'A fixture module.',
      stacks: '^1.0.0',
      publisher: 'test',
      license: 'MIT',
      ...fields,
    },
    null,
    2
  )}\n`;
}

/** Providers for db (postgres and mysql), a queue provider, and a feature that needs both. */
export const fixtureTree: Record<string, string> = {
  'providers/fx-db-postgres/module.json': manifestOf({
    name: 'fx-db-postgres',
    kind: 'provider',
    slot: 'db',
    provides: ['db'],
    databases: ['postgres'],
    env: { DATABASE_URL: { required: true, secret: true } },
  }),
  'providers/fx-db-postgres/server/index.ts': 'export default {};\n',
  'providers/fx-db-mysql/module.json': manifestOf({
    name: 'fx-db-mysql',
    kind: 'provider',
    slot: 'db',
    provides: ['db'],
    databases: ['mysql'],
  }),
  'providers/fx-queue/module.json': manifestOf({
    name: 'fx-queue',
    kind: 'provider',
    slot: 'queue',
    provides: ['queue'],
    requires: ['db'],
    databases: ['postgres', 'mysql'],
    server: { tables: './server/tables.ts' },
    env: { FX_QUEUE_SECRET: { generate: true, secret: true } },
  }),
  'providers/fx-queue/server/tables.ts': 'export const tables = {};\n',
  'modules/fx-notes/module.json': manifestOf({
    name: 'fx-notes',
    kind: 'feature',
    requires: ['db', 'queue'],
    databases: ['postgres', 'mysql'],
    server: { tables: './server/tables.ts' },
    env: {
      FX_NOTES_KEY: { generate: true, secret: true },
      FX_NOTES_TTL: { default: '72' },
      FX_NOTES_EMPTY: {},
    },
  }),
  'modules/fx-notes/server/tables.ts': 'export const notes = 1;\n',
  'modules/fx-notes/server/service.ts': 'export const hello = "hi";\nexport const x = 2;\n',
  'modules/fx-notes/web/register.ts': 'export {};\n',
  'stacks/fx.json': `${JSON.stringify(
    {
      name: 'fx',
      description: 'Fixture stack.',
      providers: { queue: 'fx-queue' },
      modules: ['fx-notes'],
    },
    null,
    2
  )}\n`,
};

export async function makeSource(root?: string): Promise<string> {
  const dir = root ?? (await tempDir('stacks-src-'));
  await writeTree(dir, fixtureTree);
  return dir;
}

export interface ProjectOptions {
  database?: 'postgres' | 'mysql';
  registries?: Record<string, string>;
  env?: string;
}

/** An empty project on disk (stack file, no modules). */
export async function makeProjectDir(options: ProjectOptions = {}): Promise<string> {
  const root = await tempDir('stacks-proj-');
  const stack = {
    name: 'demo',
    stacks: '1.0.0',
    packageManager: 'npm',
    database: options.database ?? 'postgres',
    providers: {},
    modules: [],
    registries: options.registries ?? {},
  };
  await writeFile(join(root, 'moro.stack.json'), JSON.stringify(stack, null, 2));
  if (options.env !== undefined) await writeFile(join(root, '.env'), options.env);
  return root;
}

import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { resolve as resolvePath } from 'node:path';

/** Serves `dir` over HTTP on the first free port from `start` (tests use 26400-26449). */
export async function serveDir(
  dir: string,
  start: number
): Promise<{ url: string; server: Server; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const path = resolvePath(dir, `.${decodeURIComponent((req.url ?? '/').split('?')[0])}`);
    if (!path.startsWith(resolvePath(dir))) {
      res.writeHead(403).end();
      return;
    }
    readFile(path).then(
      body => res.writeHead(200, { 'content-type': 'application/json' }).end(body),
      () => res.writeHead(404).end('not found')
    );
  });
  for (let port = start; port < start + 10; port++) {
    const ok = await new Promise<boolean>(resolve => {
      server.once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => resolve(true));
    });
    if (ok) {
      return {
        url: `http://127.0.0.1:${port}`,
        server,
        close: () => new Promise<void>(resolve => server.close(() => resolve())),
      };
    }
  }
  throw new Error('no free test port');
}
