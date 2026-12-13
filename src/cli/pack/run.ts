// Step 5 of `pack`: the module in a real project. A blank project is created in a temporary
// folder, the module is installed into it from its folder, and the project is generated, installed,
// typechecked, migrated and booted. Then the module's own tests run through the same `test`
// command an ordinary project uses. Everything created here is removed on every exit path.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Manifest } from '../../kit/manifest.js';
import { createProject } from '../create.js';
import { doctor } from '../doctor.js';
import { gen, hasTests } from '../gen/index.js';
import { addModules, removeModules } from '../install.js';
import { generateFirstMigration, migrate } from '../migrate.js';
import { detectPackageManager, findBin, installDependencies, run } from '../proc.js';
import { withProject } from '../registries.js';
import { testModules } from '../test.js';
import type { PackageManager, ProjectDialect } from '../types.js';
import type { PackOptions, PackStep } from './types.js';

// ---- scratch folders and child processes, cleaned on every exit path --------------------------

const scratchDirs = new Set<string>();
const children = new Set<ChildProcess>();
let hooked = false;

function killTree(child: ChildProcess, signal: NodeJS.Signals = 'SIGKILL'): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  for (const target of [-child.pid, child.pid]) {
    try {
      process.kill(target, signal);
    } catch {
      /* not a group leader, or already gone */
    }
  }
}

function sweep(): void {
  for (const c of children) killTree(c);
  for (const d of scratchDirs)
    rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  scratchDirs.clear();
}

function hook(): void {
  if (hooked) return;
  hooked = true;
  process.once('exit', sweep);
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    const fn = (): void => {
      sweep();
      // A listener suppresses the default death; restore it unless someone else handles the signal.
      if (process.listenerCount(sig) === 1) {
        process.off(sig, fn);
        process.kill(process.pid, sig);
      }
    };
    process.on(sig, fn);
  }
}

export async function makeScratch(prefix: string, parent?: string): Promise<string> {
  hook();
  if (parent) await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(join(parent ?? tmpdir(), `morojs-stacks-${prefix}-`));
  scratchDirs.add(dir);
  return dir;
}

export async function removeScratch(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  scratchDirs.delete(dir);
}

/** Keeps a scratch folder past the end of the process (`--keep`). */
export function keepScratch(dir: string): void {
  scratchDirs.delete(dir);
}

// ---- helpers ----------------------------------------------------------------------------------

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const server = createServer();
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      server.close(() => ok(port));
    });
  });
}

async function setEnvKeys(root: string, values: Record<string, string>): Promise<void> {
  const path = join(root, '.env');
  let text = existsSync(path) ? await readFile(path, 'utf8') : '';
  for (const [k, v] of Object.entries(values)) {
    const re = new RegExp(`^${k}=.*$`, 'm');
    text = re.test(text)
      ? text.replace(re, `${k}=${v}`)
      : `${text.replace(/\n?$/, '\n')}${k}=${v}\n`;
  }
  await writeFile(path, text);
}

interface Started {
  child: ChildProcess;
  output: () => string;
  exited: () => boolean;
}

function start(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Started {
  const child = spawn(cmd, args, {
    cwd,
    env: { ...process.env, ...env },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  let out = '';
  child.stdout?.on('data', d => (out += d));
  child.stderr?.on('data', d => (out += d));
  return {
    child,
    output: () => out,
    exited: () => child.exitCode !== null || child.signalCode !== null,
  };
}

async function waitReady(url: string, proc: Started, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (proc.exited()) throw new Error(`${what} exited early:\n${tail(proc.output())}`);
    const ok = await fetch(url).then(
      r => r.status === 200,
      () => false
    );
    if (ok) return;
    await sleep(250);
  }
  throw new Error(`${what} did not answer ${url} in 100 s:\n${tail(proc.output())}`);
}

async function stop(proc: Started): Promise<void> {
  killTree(proc.child, 'SIGTERM');
  for (let i = 0; i < 100 && !proc.exited(); i++) await sleep(100);
  if (!proc.exited()) killTree(proc.child);
  children.delete(proc.child);
}

const tail = (text: string, lines = 30): string => text.trim().split('\n').slice(-lines).join('\n');

// ---- the run ----------------------------------------------------------------------------------

export interface RunContext {
  dir: string;
  manifest: Manifest;
  dialect: ProjectDialect;
  /** Registry the project resolves providers from (a folder, a URL or `bundled`). */
  registry: string;
  options: PackOptions;
  /** Database URL for a PostgreSQL or MySQL run. */
  databaseUrl?: string;
  testDatabaseUrl?: string;
}

export async function runInProject(ctx: RunContext): Promise<PackStep[]> {
  const { manifest, dialect, options } = ctx;
  const steps: PackStep[] = [];
  const say = options.onProgress ?? (() => undefined);
  const env = options.env ?? process.env;
  const pm: PackageManager = options.packageManager ?? detectPackageManager(env);
  const scratch = await makeScratch(`pack-${manifest.name}-${dialect}`, options.scratchDir);
  let root = '';
  let failed = false;

  const step = async (name: string, fn: () => Promise<string | void>): Promise<boolean> => {
    if (failed) {
      steps.push({ name, status: 'skipped', detail: 'an earlier step failed', ms: 0 });
      return false;
    }
    const t0 = Date.now();
    say(`  ${dialect}: ${name}`);
    try {
      const detail = (await fn()) ?? undefined;
      steps.push({ name, status: 'pass', detail: detail || undefined, ms: Date.now() - t0 });
      return true;
    } catch (err) {
      failed = true;
      steps.push({
        name,
        status: 'fail',
        detail: (err as Error).message,
        ms: Date.now() - t0,
      });
      return false;
    }
  };
  try {
    await step('create a blank project and install the module', async () => {
      const created = await createProject({
        name: 'pack-check',
        database: dialect,
        packageManager: pm,
        registry: ctx.registry,
        install: false,
        link: options.link,
        linkMoro: options.linkMoro,
        linkClient: options.linkClient,
        cwd: scratch,
        env,
      });
      root = created.root;
      await withProject(root, async project => {
        let current = project;
        // A module that provides what a default provider provides replaces it.
        for (const existing of project.modules) {
          if (existing.name === manifest.name) continue;
          const overlap = existing.manifest.provides.filter(c => manifest.provides.includes(c));
          if (overlap.length > 0) {
            current = (await removeModules(current, [existing.name], { replacing: overlap }))
              .project;
          }
        }
        const added = await addModules(current, [ctx.dir], {
          cwd: process.cwd(),
          registry: 'default',
          force: true,
        });
        await gen(added.project);
        return added;
      });
      if (ctx.databaseUrl) await setEnvKeys(root, { DATABASE_URL: ctx.databaseUrl });
      if (ctx.testDatabaseUrl) await setEnvKeys(root, { TEST_DATABASE_URL: ctx.testDatabaseUrl });
    });
    await step(`${pm} install`, async () => {
      const r = await installDependencies(root, pm);
      return `${(r.ms / 1000).toFixed(0)}s`;
    });
    await step('doctor', async () => {
      const r = await doctor({ cwd: root });
      const bad = r.checks.filter(c => !c.ok);
      if (bad.length > 0) {
        throw new Error(
          bad.map(c => `${c.title}\n${c.problems.map(p => `  - ${p}`).join('\n')}`).join('\n')
        );
      }
    });
    await step('first migration', async () => {
      await generateFirstMigration(root);
    });
    await step('typecheck apps/api and apps/web', async () => {
      const problems: string[] = [];
      for (const app of ['apps/api', 'apps/web']) {
        const tsc = findBin(root, 'tsc', [app]);
        if (!tsc) {
          problems.push(`${app}: tsc is not installed`);
          continue;
        }
        const r = await run(tsc, ['--noEmit'], { cwd: join(root, app), timeoutMs: 300_000 });
        if (r.code !== 0) problems.push(`${app}:\n${tail(r.output, 40)}`);
      }
      if (problems.length > 0) throw new Error(problems.join('\n'));
    });
    await step('generate and apply migrations', async () => {
      const r = await migrate({ cwd: root });
      return r.generated ? `generated ${r.generated}` : 'applied';
    });
    await step('boot the api and the worker', async () => {
      const tsx = findBin(root, 'tsx', ['apps/api']);
      if (!tsx) throw new Error('tsx is not installed');
      const [apiPort, healthPort] = [await freePort(), await freePort()];
      const apiDir = join(root, 'apps/api');
      const api = start(tsx, ['--env-file=../../.env', 'src/api.ts'], apiDir, {
        PORT: String(apiPort),
      });
      const worker = start(tsx, ['--env-file=../../.env', 'src/worker.ts'], apiDir, {
        HEALTH_PORT: String(healthPort),
      });
      try {
        await waitReady(`http://127.0.0.1:${apiPort}/health/ready`, api, 'the api');
        await waitReady(`http://127.0.0.1:${healthPort}/health`, worker, 'the worker');
      } finally {
        await stop(api);
        await stop(worker);
      }
    });
    if (!hasTests(join(ctx.dir, 'server'))) {
      steps.push({
        name: 'module tests',
        status: 'skipped',
        detail: 'the module has no tests',
        ms: 0,
      });
    } else {
      await step('module tests', async () => {
        const r = await testModules({ cwd: root, module: manifest.name, env });
        if (!r.ok) throw new Error(tail(r.output, 60));
        const summary = r.output.split('\n').find(l => /Tests\s+\d/.test(l));
        return summary?.replace(/\s+/g, ' ').trim();
      });
    }
  } finally {
    if (options.keep) {
      keepScratch(scratch);
      steps.push({ name: 'kept', status: 'pass', detail: scratch, ms: 0 });
    } else {
      await removeScratch(scratch);
    }
  }
  return steps;
}
