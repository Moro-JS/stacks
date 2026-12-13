// `test`: runs the project's tests, the api's own and the server tests of every installed module
// (`modules/*/server/tests/**/*.test.ts`), with Vitest from `apps/api` against the project's test
// database. `apps/api`'s `test` script calls this, so `<pm> test` at the project root runs it.
// Module packages carry no tooling: the host app owns the test runner (see vitest.config.ts).
//
// The test database is never the project's own: tests clear tables. SQLite gets a fresh file
// (`data/test.db`) for every run; PostgreSQL and MySQL need `TEST_DATABASE_URL` naming a
// throwaway database, which the existing migrations are applied to before the tests start.
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { InputError, NotInProjectError } from './errors.js';
import { hasTests } from './gen/index.js';
import { findBin, parseEnv, run } from './proc.js';
import { findProjectRoot, loadProject } from './project.js';
import { sqliteFilePath } from './sqlite.js';

export interface TestOptions {
  cwd?: string;
  /** Only this module's tests. */
  module?: string;
  env?: NodeJS.ProcessEnv;
  onOutput?: (chunk: string) => void;
}

export interface TestResult {
  ok: boolean;
  database: string;
  /** Modules whose tests were selected. */
  modules: string[];
  output: string;
}

export async function testModules(options: TestOptions = {}): Promise<TestResult> {
  const from = options.cwd ?? process.cwd();
  const root = findProjectRoot(from);
  if (!root) throw new NotInProjectError(from);
  const project = await loadProject(root);
  const dotenv = existsSync(join(root, '.env'))
    ? parseEnv(await readFile(join(root, '.env'), 'utf8'))
    : {};
  const env = options.env ?? process.env;

  if (options.module && !project.modules.some(m => m.name === options.module)) {
    throw new InputError(`"${options.module}" is not installed.`);
  }
  const selected = project.modules.filter(
    m => (!options.module || m.name === options.module) && hasTests(join(m.dir, 'server'))
  );

  let url = env.TEST_DATABASE_URL ?? dotenv.TEST_DATABASE_URL;
  if (!url) {
    if (project.stack.database !== 'sqlite') {
      throw new InputError(
        'TEST_DATABASE_URL is not set.',
        `Tests clear tables, so they never run against the project database. Set TEST_DATABASE_URL to a throwaway ${project.stack.database} database.`
      );
    }
    url = `file:${join(root, 'data/test.db')}`;
  }
  const projectUrl = dotenv.DATABASE_URL;
  const fileOf = (u: string): string | undefined => sqliteFilePath(u, join(root, 'apps/api'));
  if (
    projectUrl &&
    (projectUrl === url || (fileOf(projectUrl) && fileOf(projectUrl) === fileOf(url)))
  ) {
    throw new InputError(
      'TEST_DATABASE_URL is the project database.',
      'Tests clear tables; point TEST_DATABASE_URL at a separate database.'
    );
  }
  const names = selected.map(m => m.name);
  if (selected.length === 0 && options.module) {
    return { ok: true, database: url, modules: [], output: `${options.module} has no tests.\n` };
  }

  const tsx = findBin(root, 'tsx', ['apps/api']);
  const vitest = findBin(root, 'vitest', ['apps/api']);
  if (!tsx || !vitest) {
    throw new InputError(
      'tsx or vitest is not installed in this project.',
      "Run the package manager's install first."
    );
  }
  const testFile = fileOf(url);
  if (testFile) {
    for (const f of [testFile, `${testFile}-wal`, `${testFile}-shm`, `${testFile}-journal`]) {
      await rm(f, { force: true });
    }
    await mkdir(dirname(testFile), { recursive: true });
  }
  const testEnv = {
    ...dotenv,
    ...env,
    DATABASE_URL: url,
    TEST_DATABASE_URL: url,
    NODE_ENV: 'test',
  } as NodeJS.ProcessEnv;
  const apiDir = join(root, 'apps/api');
  const migrated = await run(tsx, ['--env-file=../../.env', 'src/migrate.ts'], {
    cwd: apiDir,
    env: testEnv,
    timeoutMs: 120_000,
  });
  if (migrated.code !== 0) {
    return {
      ok: false,
      database: url,
      modules: names,
      output: `applying the migrations to the test database failed:\n${migrated.output}`,
    };
  }
  const filters = options.module ? [`modules/${options.module}/server/`] : [];
  const r = await run(vitest, ['run', ...filters], {
    cwd: apiDir,
    env: testEnv,
    timeoutMs: 15 * 60_000,
    onOutput: options.onOutput,
  });
  return { ok: r.code === 0 && !r.timedOut, database: url, modules: names, output: r.output };
}
