// Runs one registry module against a real database: generates the db package for the dialect,
// migrates with drizzle-kit, typechecks the module, then runs its Vitest suite.
//
//   npx tsx tests/integration/module-harness/run.ts --module <name>[,<name>...] --dialect postgres|mysql|sqlite|all|every
//
// `all` is postgres and mysql, the two server databases; `every` adds sqlite, which runs on a
// temporary database file instead of a server.
//
// A module lives in registry/modules/<name> or registry/providers/<name>. Several modules
// named together are installed into one workspace and one database.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { access, cp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import mysql from 'mysql2/promise';
import pg from 'pg';
import { loadModuleTables, writeDbPackage } from '@morojs/stacks/codegen';

type Dialect = 'postgres' | 'mysql' | 'sqlite';
type ServerDialect = Exclude<Dialect, 'sqlite'>;

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const bin = (name: string): string => join(root, 'node_modules/.bin', name);

const servers: Record<ServerDialect, { admin: string; url: (db: string) => string }> = {
  postgres: {
    admin: 'postgres://stack:stack@127.0.0.1:55432/postgres',
    url: db => `postgres://stack:stack@127.0.0.1:55432/${db}`,
  },
  mysql: {
    admin: 'mysql://root:stack@127.0.0.1:53306/mysql',
    url: db => `mysql://root:stack@127.0.0.1:53306/${db}`,
  },
};

function parseArgs(argv: string[]): { modules: string[]; dialects: Dialect[] } {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const modules = (get('--module') ?? '').split(',').filter(Boolean);
  const dialect = get('--dialect') ?? 'all';
  if (modules.length === 0 || !modules.every(m => /^[a-z][a-z0-9-]*$/.test(m))) {
    throw new Error(
      'Usage: run.ts --module <name>[,<name>...] --dialect postgres|mysql|sqlite|all|every'
    );
  }
  if (!['all', 'every', 'postgres', 'mysql', 'sqlite'].includes(dialect)) {
    throw new Error(`Unknown dialect "${dialect}"`);
  }
  const dialects: Dialect[] =
    dialect === 'all'
      ? ['postgres', 'mysql']
      : dialect === 'every'
        ? ['postgres', 'mysql', 'sqlite']
        : [dialect as Dialect];
  return { modules, dialects };
}

async function recreateDatabase(dialect: ServerDialect, name: string): Promise<void> {
  if (dialect === 'postgres') {
    const client = new pg.Client({ connectionString: servers.postgres.admin });
    await client.connect();
    try {
      await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await client.query(`CREATE DATABASE ${name}`);
    } finally {
      await client.end();
    }
    return;
  }
  const conn = await mysql.createConnection(servers.mysql.admin);
  try {
    await conn.query(`DROP DATABASE IF EXISTS ${name}`);
    await conn.query(`CREATE DATABASE ${name}`);
  } finally {
    await conn.end();
  }
}

function run(command: string, args: string[], cwd: string, env: Record<string, string>): string {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  if (result.status !== 0) throw new Error(output || `exited with ${result.status}`);
  return output;
}

interface StepResult {
  step: string;
  ok: boolean;
  detail: string;
}

async function runDialect(names: string[], dialect: Dialect): Promise<StepResult[]> {
  const results: StepResult[] = [];
  const dbName = `ws_${names.join('_').replace(/-/g, '_')}`.slice(0, 60);
  // Named by module set as well as dialect so two runs for different modules can overlap.
  const ws = join(root, 'tests/.tmp', `ws-${names.join('-')}-${dialect}`.slice(0, 80));
  // SQLite has no server: the database is a file in the workspace, recreated on every run.
  const url =
    dialect === 'sqlite' ? `file:${join(ws, 'data/app.db')}` : servers[dialect].url(dbName);
  const dbDir = join(ws, 'packages/db');
  const env = { DATABASE_URL: url };

  const step = async (name: string, fn: () => Promise<string> | string): Promise<boolean> => {
    try {
      const detail = await fn();
      results.push({ step: name, ok: true, detail });
      return true;
    } catch (error) {
      results.push({
        step: name,
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  };

  const ready = await step('workspace', async () => {
    await rm(ws, { recursive: true, force: true });
    await mkdir(ws, { recursive: true });
    // A module's own package.json ends the self-reference scope, so the kit is linked in the
    // way an installed project would see it.
    await mkdir(join(ws, 'node_modules/@morojs'), { recursive: true });
    await symlink(root, join(ws, 'node_modules/@morojs/stacks'), 'dir');
    const tables = [];
    // `@modules/<name>-contract` for every installed module that has a contract folder.
    const contracts: Record<string, string> = {};
    const installed: { name: string; dir: string; manifest: unknown }[] = [];
    for (const name of names) {
      const moduleDir = join(ws, 'modules', name);
      await cp(await findModule(name), moduleDir, { recursive: true });
      const manifest = JSON.parse(await readFile(join(moduleDir, 'module.json'), 'utf8'));
      installed.push({ name, dir: moduleDir, manifest });
      const contractFile = join(moduleDir, 'contract/index.ts');
      if (await exists(contractFile)) contracts[`@modules/${name}-contract`] = contractFile;
      const tablesFile = join(moduleDir, manifest.server?.tables ?? 'server/tables.ts');
      // A module without tables (a provider without storage) adds nothing to the db package.
      if (await exists(tablesFile)) tables.push(await loadModuleTables(name, tablesFile));
    }
    // The module packages' package.json files are derived from the manifest, exactly as `gen`
    // writes them in a project, so the registry never holds a hand-written copy.
    const { genModulePackages } = (await import(
      pathToFileURL(join(root, 'dist/cli/gen/packages.js')).href
    )) as {
      genModulePackages: (project: unknown) => Record<string, string>;
    };
    const packages = genModulePackages({
      root: ws,
      stack: { packageManager: 'npm', database: dialect },
      modules: installed,
    });
    for (const [path, content] of Object.entries(packages)) {
      await writeFile(join(ws, path), content);
    }
    await writeDbPackage(dbDir, {
      dialect,
      modules: tables,
      migrationsDir: '../../migrations',
    });
    const aliases = {
      '@stack/db': join(dbDir, 'src/index.ts'),
      '@stack/db/schema': join(dbDir, 'src/schema/index.ts'),
      '@stack/db/schema/*': join(dbDir, 'src/schema/*.ts'),
      '@morojs/stacks/kit': join(root, 'dist/kit/index.js'),
      // The contract package is a sibling repo, not yet an installed dependency.
      '@morojs/client/contract': join(root, '../MoroJS Client/dist/contract.js'),
    };
    await writeFile(
      join(ws, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            esModuleInterop: true,
            resolveJsonModule: true,
            types: ['node'],
            typeRoots: [join(root, 'node_modules/@types')],
            baseUrl: '.',
            paths: {
              '@stack/db': [aliases['@stack/db']],
              '@stack/db/schema': [aliases['@stack/db/schema']],
              '@stack/db/schema/*': [aliases['@stack/db/schema/*']],
              // Points at the declaration file next to the built kit.
              '@morojs/stacks/kit': [join(root, 'dist/kit/index.d.ts')],
              '@morojs/client/contract': [join(root, '../MoroJS Client/dist/contract.d.ts')],
              ...Object.fromEntries(Object.entries(contracts).map(([k, v]) => [k, [v]])),
            },
          },
          include: ['modules/*/server/**/*.ts', 'modules/*/contract/**/*.ts'],
        },
        null,
        2
      )
    );
    const alias = ([find, replacement]: [string, string]): string =>
      `    { find: ${JSON.stringify(find)}, replacement: ${JSON.stringify(replacement)} },`;
    await writeFile(
      join(ws, 'vitest.config.ts'),
      `import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: ${JSON.stringify(ws)},
  resolve: {
    alias: [
${alias(['@stack/db/schema/', `${join(dbDir, 'src/schema')}/`])}
${alias(['@stack/db/schema', aliases['@stack/db/schema']])}
${alias(['@stack/db', aliases['@stack/db']])}
${alias(['@morojs/stacks/kit', aliases['@morojs/stacks/kit']])}
${alias(['@morojs/client/contract', aliases['@morojs/client/contract']])}
${Object.entries(contracts)
  .map(([find, replacement]) => alias([find, replacement]))
  .join('\n')}
    ],
  },
  test: {
    include: ['modules/*/server/tests/**/*.test.ts'],
    // Modules share one database, so their suites must not interleave.
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
`
    );
    return 'generated';
  });
  if (!ready) return results;

  const dbReady = await step('database', async () => {
    if (dialect === 'sqlite') {
      await rm(join(ws, 'data'), { recursive: true, force: true });
      await mkdir(join(ws, 'data'), { recursive: true });
      return 'temporary file';
    }
    await recreateDatabase(dialect, dbName);
    return dbName;
  });
  if (!dbReady) return results;

  const migrated = await step('migrate', () => {
    // drizzle-kit refuses an empty schema list, and a module set with no tables has nothing to
    // migrate.
    const schemaDir = join(dbDir, 'src/schema');
    const hasTables = readdirSync(schemaDir).some(f => f.endsWith('.ts') && f !== 'index.ts');
    if (!hasTables) return 'no tables';
    run(bin('drizzle-kit'), ['generate', '--config', 'drizzle.config.ts'], dbDir, env);
    run(bin('drizzle-kit'), ['migrate', '--config', 'drizzle.config.ts'], dbDir, env);
    return 'drizzle-kit generate + migrate';
  });
  if (!migrated) return results;

  await step('typecheck', () => {
    run(bin('tsc'), ['-p', join(ws, 'tsconfig.json')], root, env);
    return 'tsc --noEmit (strict)';
  });

  // Tests run even when typecheck failed, so one run reports both.
  await step('tests', () => {
    const output = run(
      bin('vitest'),
      ['run', '--config', join(ws, 'vitest.config.ts'), '--reporter', 'dot'],
      ws,
      env
    );
    const line = output.split('\n').find(l => /Tests\s/.test(l));
    return line?.trim() ?? 'passed';
  });

  return results;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function findModule(name: string): Promise<string> {
  for (const group of ['modules', 'providers']) {
    const dir = join(root, 'registry', group, name);
    if (await exists(join(dir, 'module.json'))) return dir;
  }
  throw new Error(`No module "${name}" in registry/modules or registry/providers`);
}

async function main(): Promise<void> {
  const { modules: names, dialects } = parseArgs(process.argv.slice(2));
  for (const name of names) await findModule(name);

  let failed = false;
  for (const dialect of dialects) {
    console.log(`\n=== ${names.join(', ')} on ${dialect} ===`);
    const results = await runDialect(names, dialect);
    for (const r of results) {
      console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.step}${r.ok ? `  (${r.detail})` : ''}`);
      if (!r.ok) {
        failed = true;
        console.log(
          r.detail
            .split('\n')
            .map(l => `      ${l}`)
            .join('\n')
        );
      }
    }
  }
  console.log(`\n${failed ? 'FAILED' : 'All dialects passed'}`);
  process.exit(failed ? 1 : 0);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
