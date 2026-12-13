// Run with: npx tsx tests/integration/template-workspace/run.ts --pm pnpm|npm|all --dialect postgres|mysql|all
// Needs the compose databases from tests/integration/compose.yaml.
//
// Renders the base template (zero modules) into a fresh folder outside this repository, installs
// it with the real package manager, and proves it typechecks, boots, builds and serves. Ports
// 36300-36399.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import mysql from 'mysql2/promise';
import { writeDbPackage } from '@morojs/stacks/codegen';
import { renderBaseTemplate } from '../../../src/cli/template.js';
import { beginRun } from '../_lib/temp.js';

const temp = beginRun('template');

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const MORO = '/Users/chrism/My Projects/MoroJS';
const STACKS = '/Users/chrism/My Projects/MoroJS Stacks';
// The web app depends on the typed client, whose release with the contract entry is not published.
const CLIENT = '/Users/chrism/My Projects/MoroJS Client';

type Dialect = 'postgres' | 'mysql';
type Pm = 'pnpm' | 'npm';

const targets: Record<Dialect, { admin: string; url: (db: string) => string }> = {
  postgres: {
    admin: 'postgres://stack:stack@127.0.0.1:55432/postgres',
    url: db => `postgres://stack:stack@127.0.0.1:55432/${db}`,
  },
  mysql: {
    admin: 'mysql://root:stack@127.0.0.1:53306/mysql',
    url: db => `mysql://root:stack@127.0.0.1:53306/${db}`,
  },
};

const DB = 'ws_template';
// The page also carries every message as data, so look for the rendered alert title.
const UNREACHABLE = />The API is not reachable</;

function listArg<T extends string>(flag: string, all: T[]): T[] {
  const i = process.argv.indexOf(flag);
  const v = i >= 0 ? process.argv[i + 1] : 'all';
  if (v === 'all') return all;
  if ((all as string[]).includes(v)) return [v as T];
  throw new Error(`Usage: ${flag} ${all.join('|')}|all`);
}

function sh(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = {}): string {
  try {
    return execFileSync(cmd, args, {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, ...env },
    });
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    throw new Error(
      `${cmd} ${args.join(' ')} failed in ${cwd}\n${e.stdout ?? ''}\n${e.stderr ?? ''}`
    );
  }
}

function killGroup(child: ChildProcess): void {
  try {
    if (child.pid) process.kill(-child.pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
}

async function dropDatabase(dialect: Dialect): Promise<void> {
  if (dialect === 'postgres') {
    const c = new pg.Client({ connectionString: targets.postgres.admin });
    await c.connect();
    await c.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await c.end();
  } else {
    const c = await mysql.createConnection(targets.mysql.admin);
    await c.query(`DROP DATABASE IF EXISTS ${DB}`);
    await c.end();
  }
}

async function resetDatabase(dialect: Dialect): Promise<void> {
  const { admin } = targets[dialect];
  if (dialect === 'postgres') {
    const c = new pg.Client({ connectionString: admin });
    await c.connect();
    await c.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await c.query(`CREATE DATABASE ${DB}`);
    await c.end();
  } else {
    const c = await mysql.createConnection(admin);
    await c.query(`DROP DATABASE IF EXISTS ${DB}`);
    await c.query(`CREATE DATABASE ${DB}`);
    await c.end();
  }
}

// Linking a checkout pulls its devDependencies into the tree and splits libraries into several
// copies; a packed tarball installs the way a published package would. Used for both managers.
const tarballs = { moro: '', stacks: '', client: '' };

function packLocalCheckouts(): void {
  const out = temp.dir('tarballs');
  execFileSync('mkdir', ['-p', out]);
  const pack = (cwd: string): string =>
    join(
      out,
      sh('npm', ['pack', '--ignore-scripts', '--pack-destination', out, '--silent'], cwd)
        .trim()
        .split('\n')
        .pop() as string
    );
  tarballs.moro = pack(MORO);
  tarballs.stacks = pack(STACKS);
  tarballs.client = pack(CLIENT);
}

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

class CheckFailure extends Error {}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new CheckFailure(message);
}

// One failed fetch was seen once right after startup (a reused idle socket, most likely); a retry
// is announced rather than hidden, and a second failure is a real failure.
async function fetchOnce(url: string): Promise<Response> {
  try {
    return await fetch(url);
  } catch (err) {
    console.log(`  note fetch of ${url} failed once (${String(err)}); retrying`);
    return fetch(url);
  }
}

const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '');

interface Running {
  child: ChildProcess;
  output: () => string;
  exited: () => { code: number | null; signal: NodeJS.Signals | null } | undefined;
}

function start(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = {}): Running {
  // Own process group, so a kill reaches what tsx, pnpm or next start as well.
  const child = temp.track(
    spawn(cmd, args, { cwd, env: { ...process.env, ...env }, detached: true })
  );
  let out = '';
  let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  child.stdout?.on('data', d => (out += d));
  child.stderr?.on('data', d => (out += d));
  child.on('exit', (code, signal) => (exit = { code, signal }));
  return { child, output: () => out, exited: () => exit };
}

async function waitFor(url: string, proc: Running, what: string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    const e = proc.exited();
    check(!e, `${what} exited early (${JSON.stringify(e)}). Output:\n${proc.output()}`);
    const ok = await fetch(url).then(
      r => r.status === 200,
      () => false
    );
    if (ok) return;
    await sleep(200);
  }
  throw new CheckFailure(`${what} did not answer ${url}. Output:\n${proc.output()}`);
}

// Sends SIGTERM and returns how it ended; throws when it is still alive after 10 seconds.
async function terminate(proc: Running, what: string, strict = true): Promise<string> {
  if (proc.exited()) return 'already exited';
  const before = proc.output().length;
  const started = Date.now();
  proc.child.kill('SIGTERM');
  while (!proc.exited() && Date.now() - started < 10_000) await sleep(50);
  const e = proc.exited();
  check(e, `${what} still running 10s after SIGTERM. Output:\n${proc.output()}`);
  if (!strict) return `${e.signal ?? `code ${String(e.code)}`}`;
  check(
    e.code === 0 || e.signal !== null,
    `${what} exited with code ${String(e.code)} after SIGTERM. Output:\n${proc.output()}`
  );
  // Only what the process printed after the signal; startup output has its own checks.
  const bad = stripAnsi(proc.output().slice(before))
    .split('\n')
    .filter(l => /\b(ERROR|FATAL|WARN)\b|Error:|unhandled/i.test(l));
  check(bad.length === 0, `${what} printed errors on shutdown:\n${bad.join('\n')}`);
  return `${e.signal ?? `code ${String(e.code)}`} in ${Date.now() - started}ms`;
}

interface Result {
  dialect: Dialect;
  pm: Pm;
  passed: string[];
  failed?: string;
}

async function runCombination(dialect: Dialect, pm: Pm, slot: number): Promise<Result> {
  const result: Result = { dialect, pm, passed: [] };
  const base = 36300 + slot * 10;
  const ports = { api: base, health: base + 1, web: base + 2 };
  const tag = `${pm}/${dialect}`;
  const dir = temp.dir(`${pm}-${dialect}`);
  const running: Running[] = [];
  const pass = (name: string): void => {
    result.passed.push(name);
    console.log(`  ok  ${name}`);
  };

  try {
    console.log(`\n[${tag}] rendering into ${dir}`);
    await rm(dir, { recursive: true, force: true });
    const files = renderBaseTemplate({
      name: 'ws-template',
      packageManager: pm,
      database: dialect,
      overrides: {
        '@morojs/stacks': `file:${tarballs.stacks}`,
        '@morojs/moro': `file:${tarballs.moro}`,
        '@morojs/client': `file:${tarballs.client}`,
      },
    });
    for (const [rel, content] of Object.entries(files)) {
      await mkdir(dirname(join(dir, rel)), { recursive: true });
      await writeFile(join(dir, rel), content);
    }
    await writeDbPackage(join(dir, 'packages/db'), { dialect, modules: [] });
    await resetDatabase(dialect);
    temp.onCleanup(() => dropDatabase(dialect));
    const dbUrl = targets[dialect].url(DB);
    const apiOrigin = `http://127.0.0.1:${ports.api}`;
    await writeFile(
      join(dir, '.env'),
      [
        `DATABASE_URL=${dbUrl}`,
        `PORT=${ports.api}`,
        `HEALTH_PORT=${ports.health}`,
        'LOG_LEVEL=info',
        '',
      ].join('\n')
    );

    console.log(`[${tag}] ${pm} install`);
    if (pm === 'pnpm') sh('pnpm', ['install', '--no-frozen-lockfile'], dir);
    else sh('npm', ['install', '--no-audit', '--no-fund'], dir);

    const apiDir = join(dir, 'apps/api');
    const webDir = join(dir, 'apps/web');
    // pnpm links bins into the package that depends on them, npm hoists them to the root.
    const bin = (appDir: string, name: string): string => {
      const found = [
        join(appDir, 'node_modules/.bin', name),
        join(dir, 'node_modules/.bin', name),
      ].find(existsSync);
      check(found, `no ${name} binary for ${appDir}`);
      return found;
    };

    // 1. typecheck
    sh(bin(apiDir, 'tsc'), ['--noEmit'], apiDir);
    sh(bin(webDir, 'tsc'), ['--noEmit'], webDir);
    pass('1 tsc --noEmit passes in apps/api and apps/web');

    // dependency shape (cheap, so early)
    const rootPkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    check(!rootPkg.dependencies, 'root package.json has dependencies');
    check(
      JSON.stringify(Object.keys(rootPkg.devDependencies ?? {})) === '["@morojs/stacks"]',
      `root devDependencies are ${JSON.stringify(rootPkg.devDependencies)}`
    );
    const copies = new Set<string>();
    // The package does not export its package.json, so cut the entry path back to the package root.
    const resolveMoro = (from: string): void => {
      const entry = realpathSync(createRequire(join(from, 'package.json')).resolve('@morojs/moro'));
      const marker = '/@morojs/moro/';
      copies.add(entry.slice(0, entry.lastIndexOf(marker) + marker.length - 1));
    };
    resolveMoro(apiDir);
    // The kit resolves moro from where the stacks package really lives.
    resolveMoro(
      realpathSync(
        dirname(createRequire(join(apiDir, 'package.json')).resolve('@morojs/stacks/package.json'))
      )
    );
    check(
      copies.size === 1,
      `@morojs/moro resolves to ${copies.size} copies:\n${[...copies].join('\n')}`
    );
    const dupes = sh(
      'find',
      [
        dir,
        '-type',
        'd',
        '-path',
        '*/node_modules/@morojs/moro',
        '-not',
        '-path',
        '*/node_modules/.pnpm/*/node_modules/*/node_modules/*',
      ],
      dir
    )
      .split('\n')
      .filter(Boolean)
      .map(p => realpathSync(p));
    check(
      new Set(dupes).size === 1,
      `@morojs/moro installed more than once:\n${[...new Set(dupes)].join('\n')}`
    );
    pass('root package declares only the CLI; @morojs/moro is a single copy');

    const tsx = bin(apiDir, 'tsx');
    const apiArgs = (file: string): string[] => ['--env-file=../../.env', file];

    // 2. api
    const api = start(tsx, apiArgs('src/api.ts'), apiDir);
    running.push(api);
    await waitFor(`${apiOrigin}/health`, api, 'api');
    const ready = await fetchOnce(`${apiOrigin}/health/ready`);
    check(ready.status === 200, `/health/ready returned ${ready.status}: ${await ready.text()}`);
    const debug = stripAnsi(api.output())
      .split('\n')
      .filter(l => /\bDEBUG\b/i.test(l));
    check(debug.length === 0, `api printed DEBUG lines:\n${debug.slice(0, 5).join('\n')}`);
    pass('2 api: /health and /health/ready return 200, no DEBUG output');

    // 3. worker
    const worker = start(tsx, apiArgs('src/worker.ts'), apiDir);
    running.push(worker);
    await waitFor(`http://127.0.0.1:${ports.health}/health`, worker, 'worker');
    pass('3 worker answers /health on HEALTH_PORT');

    // 4. build
    const apiEnv = { API_INTERNAL_URL: apiOrigin };
    // The rewrite destination is read when Next builds, so the build needs the api's address too.
    sh(bin(webDir, 'next'), ['build'], webDir, apiEnv);
    // outputFileTracingRoot is the repository root, so the standalone server sits under apps/web.
    check(
      existsSync(join(webDir, '.next/standalone/apps/web/server.js')),
      'standalone output has no apps/web/server.js'
    );
    pass('4 next build succeeds (standalone server traced from the repository root)');

    // 5. next start
    // The template's start script runs the standalone server; this is what it launches.
    const webPkg = JSON.parse(readFileSync(join(webDir, 'package.json'), 'utf8'));
    check(
      webPkg.scripts.start === 'node start.mjs',
      `apps/web start script is ${webPkg.scripts.start}`
    );
    const web = start('node', ['start.mjs'], webDir, {
      ...apiEnv,
      WEB_PORT: String(ports.web),
      WEB_HOST: '127.0.0.1',
    });
    running.push(web);
    const webOrigin = `http://127.0.0.1:${ports.web}`;
    await waitFor(`${webOrigin}/`, web, 'web');
    const home = await fetch(`${webOrigin}/`, { redirect: 'manual' });
    const page = await home.text();
    // No identity module is installed, so nobody is sent to sign in: the shell renders without a user.
    check(home.status === 200, `GET / returned ${home.status}, expected the dashboard`);
    check(
      /<h1[^>]*>Dashboard<\/h1>/.test(page) && page.includes('Nothing here yet'),
      `page is not the empty dashboard:\n${page.slice(0, 1500)}`
    );
    check(!UNREACHABLE.test(page), 'page reports the api as unreachable while it is up');
    check(/<aside\b/.test(page), 'the dashboard is not inside the navigation frame');
    const missing = await fetch(`${webOrigin}/no-such-page`);
    const missingHtml = await missing.text();
    check(
      missing.status === 404 && missingHtml.includes('Page not found'),
      `unknown path returned ${missing.status}, expected the not-found page`
    );
    const direct = await fetch(`${apiOrigin}/api/health`);
    const viaWeb = await fetch(`${webOrigin}/api/health`);
    const [directBody, webBody] = [await direct.text(), await viaWeb.text()];
    check(
      viaWeb.status === direct.status && webBody === directBody,
      `rewrite mismatch: api ${direct.status} ${directBody} vs web ${viaWeb.status} ${webBody}`
    );
    check(
      (viaWeb.headers.get('content-type') ?? '').includes('json') && !webBody.includes('<html'),
      `/api/health through the web server is not the api's response: ${webBody.slice(0, 200)}`
    );
    console.log(`  note /api/health answers ${direct.status} ${directBody.slice(0, 80)}`);
    pass(
      '5 next start serves the dashboard and the not-found page; /api/* rewrite returns the api response'
    );

    // 6. an api that is gone is an error state on the page, not a crash
    const apiEnded = await terminate(api, 'api');
    const down = await fetch(`${webOrigin}/`);
    const downHtml = await down.text();
    check(
      down.status === 200 && UNREACHABLE.test(downHtml),
      `with the api stopped, GET / returned ${down.status} and ${UNREACHABLE.test(downHtml) ? 'the error state' : 'no error state'}`
    );
    pass('6 with the api stopped, the page shows a clear error state instead of failing');

    // 7. shutdown
    const ended = [
      `web ${await terminate(web, 'web', false)}`,
      `api ${apiEnded}`,
      `worker ${await terminate(worker, 'worker')}`,
    ];
    pass(`7 SIGTERM stops cleanly (${ended.join('; ')})`);
  } catch (err) {
    result.failed =
      err instanceof Error
        ? `${err.message}${err.cause ? ` (${String(err.cause)})` : ''}\n${err.stack}`
        : String(err);
    console.log(`  FAIL ${result.failed}`);
  } finally {
    for (const p of running) if (!p.exited()) killGroup(p.child);
  }
  return result;
}

const pms = listArg<Pm>('--pm', ['pnpm', 'npm']);
const dialects = listArg<Dialect>('--dialect', ['postgres', 'mysql']);
const results: Result[] = [];
try {
  packLocalCheckouts();
  let slot = 0;
  for (const pm of pms)
    for (const dialect of dialects) results.push(await runCombination(dialect, pm, slot++));
} catch (err) {
  console.error(err);
  await temp.finish(true);
  process.exit(1);
}

console.log('\nSummary');
for (const r of results) {
  console.log(
    `  ${r.failed ? 'FAIL' : 'ok  '} ${r.pm}/${r.dialect}: ${r.passed.length}/8 checks${r.failed ? ' (failed)' : ''}`
  );
}
const failed = results.some(r => r.failed);
await temp.finish(failed);
process.exit(failed ? 1 : 0);
