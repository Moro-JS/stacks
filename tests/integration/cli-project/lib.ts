// Helpers for run.ts: databases, child processes, the CLI bin, registries and checks.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@libsql/client';
import mysql from 'mysql2/promise';
import pg from 'pg';
import { trackChild } from '../_lib/temp.js';

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const BIN = join(REPO, 'bin/stacks.js');
export const MORO = '/Users/chrism/My Projects/MoroJS';
export const CLIENT = '/Users/chrism/My Projects/MoroJS Client';

/** The databases that need a server (compose); SQLite needs none. */
export type ServerDialect = 'postgres' | 'mysql';
export type Dialect = ServerDialect | 'sqlite';
export type Pm = 'pnpm' | 'npm';

/**
 * `--dialect` for both runners: one database, `all` (postgres and mysql, which need servers),
 * or `every` (those two and sqlite). SQLite is never part of `all`.
 */
export function dialectArg(): Dialect[] {
  const i = process.argv.indexOf('--dialect');
  const v = i >= 0 ? process.argv[i + 1] : 'all';
  if (v === 'all') return ['postgres', 'mysql'];
  if (v === 'every') return ['postgres', 'mysql', 'sqlite'];
  if (v === 'postgres' || v === 'mysql' || v === 'sqlite') return [v];
  throw new Error('Usage: --dialect postgres|mysql|sqlite|all|every  (all = postgres and mysql)');
}

export const targets: Record<ServerDialect, { admin: string; url: (db: string) => string }> = {
  postgres: {
    admin: 'postgres://stack:stack@127.0.0.1:55432/postgres',
    url: db => `postgres://stack:stack@127.0.0.1:55432/${db}`,
  },
  mysql: {
    admin: 'mysql://root:stack@127.0.0.1:53306/mysql',
    url: db => `mysql://root:stack@127.0.0.1:53306/${db}`,
  },
};

export const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
export const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '');

export class CheckFailure extends Error {}
export function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new CheckFailure(message);
}

// A SQLite "database" is a file. The runner registers where each named database lives (inside
// the project, where the project's own DATABASE_URL points, or in the run's folder).
const sqliteFiles = new Map<string, string>();

export function useSqliteFile(db: string, file: string): void {
  sqliteFiles.set(db, file);
}

function sqliteFile(db: string): string {
  const file = sqliteFiles.get(db);
  check(file, `no SQLite file registered for "${db}"`);
  return file;
}

async function removeSqliteFiles(db: string): Promise<void> {
  const file = sqliteFile(db);
  for (const f of [file, `${file}-wal`, `${file}-shm`, `${file}-journal`]) {
    await rm(f, { force: true });
  }
}

/** The value for DATABASE_URL, or undefined for SQLite: the project's own default is used. */
export function databaseUrl(dialect: Dialect, db: string): string | undefined {
  return dialect === 'sqlite' ? undefined : targets[dialect].url(db);
}

/** `DATABASE_URL` for a `.env`, empty for SQLite so the project's own default is what runs. */
export function databaseEnv(dialect: Dialect, db: string): Record<string, string> {
  const url = databaseUrl(dialect, db);
  return url ? { DATABASE_URL: url } : {};
}

/** Runs one statement against the database, whatever it is; `?` is the placeholder. */
export async function sql(
  dialect: Dialect,
  db: string,
  text: string,
  args: unknown[] = []
): Promise<Record<string, any>[]> {
  if (dialect === 'postgres') {
    const c = new pg.Client({ connectionString: targets.postgres.url(db) });
    await c.connect();
    let n = 0;
    const r = await c.query(
      text.replace(/\?/g, () => `$${++n}`),
      args
    );
    await c.end();
    return r.rows;
  }
  if (dialect === 'mysql') {
    const c = await mysql.createConnection(targets.mysql.url(db));
    const [rows] = await c.query(text, args);
    await c.end();
    return Array.isArray(rows) ? (rows as Record<string, any>[]) : [];
  }
  const c = createClient({ url: `file:${sqliteFile(db)}` });
  try {
    const r = await c.execute({ sql: text, args: args as never });
    return r.rows.map(row => ({ ...row }));
  } finally {
    c.close();
  }
}

export async function resetDatabase(dialect: Dialect, db: string): Promise<void> {
  if (dialect === 'sqlite') return removeSqliteFiles(db);
  if (dialect === 'postgres') {
    const c = new pg.Client({ connectionString: targets.postgres.admin });
    await c.connect();
    await c.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    await c.query(`CREATE DATABASE ${db}`);
    await c.end();
  } else {
    const c = await mysql.createConnection(targets.mysql.admin);
    await c.query(`DROP DATABASE IF EXISTS ${db}`);
    await c.query(`CREATE DATABASE ${db}`);
    await c.end();
  }
}

export async function dropDatabase(dialect: Dialect, db: string): Promise<void> {
  if (dialect === 'sqlite') return sqliteFiles.has(db) ? removeSqliteFiles(db) : undefined;
  if (dialect === 'postgres') {
    const c = new pg.Client({ connectionString: targets.postgres.admin });
    await c.connect();
    await c.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    await c.end();
  } else {
    const c = await mysql.createConnection(targets.mysql.admin);
    await c.query(`DROP DATABASE IF EXISTS ${db}`);
    await c.end();
  }
}

export async function tablesIn(dialect: Dialect, db: string): Promise<string[]> {
  if (dialect === 'sqlite') {
    const rows = await sql(dialect, db, `select name from sqlite_master where type = 'table'`);
    return rows.map(r => r.name as string);
  }
  if (dialect === 'postgres') {
    const c = new pg.Client({ connectionString: targets.postgres.url(db) });
    await c.connect();
    const r = await c.query(
      `select table_name from information_schema.tables where table_schema='public'`
    );
    await c.end();
    return r.rows.map(x => x.table_name as string);
  }
  const c = await mysql.createConnection(targets.mysql.url(db));
  const [rows] = await c.query(
    `select table_name as t from information_schema.tables where table_schema = ?`,
    [db]
  );
  await c.end();
  return (rows as { t: string }[]).map(x => x.t);
}

/** Runs the bin of this checkout; never throws on a non-zero exit. */
export function cli(args: string[], cwd: string, env: NodeJS.ProcessEnv = {}) {
  try {
    const out = execFileSync('node', [BIN, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, ...env },
    });
    return { code: 0, out, err: '' };
  } catch (e) {
    const x = e as { status?: number; stdout?: string; stderr?: string };
    return { code: x.status ?? 1, out: x.stdout ?? '', err: x.stderr ?? '' };
  }
}

export function cliOk(args: string[], cwd: string): string {
  const r = cli(args, cwd);
  check(
    r.code === 0,
    `morojs-stacks ${args.join(' ')} exited ${r.code} in ${cwd}\n${r.out}\n${r.err}`
  );
  return r.out;
}

export function sh(cmd: string, args: string[], cwd: string): string {
  try {
    return execFileSync(cmd, args, {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    throw new CheckFailure(
      `${cmd} ${args.join(' ')} failed in ${cwd}\n${e.stdout ?? ''}\n${e.stderr ?? ''}`
    );
  }
}

export interface Running {
  child: ChildProcess;
  output: () => string;
  exited: () => { code: number | null; signal: NodeJS.Signals | null } | undefined;
}

export function start(
  cmd: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = {}
): Running {
  // Own process group, so a kill reaches the process tsx starts as well as tsx itself.
  const child = trackChild(
    spawn(cmd, args, { cwd, env: { ...process.env, ...env }, detached: true })
  );
  let out = '';
  let exit: ReturnType<Running['exited']>;
  child.stdout?.on('data', d => (out += d));
  child.stderr?.on('data', d => (out += d));
  child.on('exit', (code, signal) => (exit = { code, signal }));
  return { child, output: () => out, exited: () => exit };
}

export async function waitFor(
  url: string,
  proc: Running,
  what: string,
  tries = 300
): Promise<void> {
  for (let i = 0; i < tries; i++) {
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

/** SIGTERM, then require a clean exit within 10 seconds. */
export async function terminate(proc: Running, what: string): Promise<string> {
  if (proc.exited()) return 'already exited';
  const before = proc.output().length;
  const started = Date.now();
  proc.child.kill('SIGTERM');
  while (!proc.exited() && Date.now() - started < 10_000) await sleep(50);
  const e = proc.exited();
  check(e, `${what} still running 10s after SIGTERM. Output:\n${proc.output()}`);
  check(
    e.code === 0 || e.signal !== null,
    `${what} exited with code ${String(e.code)} after SIGTERM. Output:\n${proc.output()}`
  );
  const bad = stripAnsi(proc.output().slice(before))
    .split('\n')
    .filter(l => /\b(ERROR|FATAL)\b|Error:|unhandled/i.test(l));
  check(bad.length === 0, `${what} printed errors on shutdown:\n${bad.join('\n')}`);
  return `${e.signal ?? `code ${String(e.code)}`} in ${Date.now() - started}ms`;
}

/** The registry the proof installs from: the real providers plus the fixture modules. */
export async function buildFixtureRegistry(root: string): Promise<string> {
  const { buildRegistry } = await import('../../../src/cli/registry/build.js');
  const from = join(root, 'src');
  await mkdir(join(from, 'providers'), { recursive: true });
  const skip = (p: string): boolean => !p.split('/').some(s => s === 'node_modules');
  for (const name of await readdir(join(REPO, 'registry/providers'))) {
    await cp(join(REPO, 'registry/providers', name), join(from, 'providers', name), {
      recursive: true,
      filter: skip,
    });
  }
  await cp(
    join(dirname(fileURLToPath(import.meta.url)), 'fixtures/modules'),
    join(from, 'modules'),
    {
      recursive: true,
    }
  );
  const out = join(root, 'registry');
  await buildRegistry({ from, out });
  return out;
}

/** A registry of the real providers only: the proof publishes its own module into it. */
export async function buildProviderRegistry(root: string): Promise<string> {
  const { buildRegistry } = await import('../../../src/cli/registry/build.js');
  const from = join(root, 'src');
  await mkdir(join(from, 'providers'), { recursive: true });
  const skip = (p: string): boolean => !p.split('/').some(s => s === 'node_modules');
  for (const name of await readdir(join(REPO, 'registry/providers'))) {
    await cp(join(REPO, 'registry/providers', name), join(from, 'providers', name), {
      recursive: true,
      filter: skip,
    });
  }
  const out = join(root, 'registry');
  await buildRegistry({ from, out });
  return out;
}

/** Sets or replaces keys in a project's `.env`. */
export async function setEnv(root: string, values: Record<string, string>): Promise<void> {
  const path = join(root, '.env');
  let text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  for (const [k, v] of Object.entries(values)) {
    const re = new RegExp(`^${k}=.*$`, 'm');
    text = re.test(text)
      ? text.replace(re, `${k}=${v}`)
      : `${text.replace(/\n?$/, '\n')}${k}=${v}\n`;
  }
  await writeFile(path, text);
}

export function bin(root: string, app: string, name: string): string {
  const found = [
    join(root, app, 'node_modules/.bin', name),
    join(root, 'node_modules/.bin', name),
  ].find(existsSync);
  check(found, `no ${name} binary for ${app}`);
  return found;
}

export async function removeDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

export async function json(
  url: string,
  init?: RequestInit
): Promise<{ status: number; body: any }> {
  const res = await fetch(url, init);
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* keep the text */
  }
  return { status: res.status, body };
}

export const postJson = (url: string, data: unknown) =>
  json(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(data),
  });

/** Command lines of processes that mention `needle`, excluding this one. */
export function processesMentioning(needle: string): string[] {
  const out = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' });
  return out
    .split('\n')
    .filter(
      l => l.includes(needle) && !/\bps -axo\b/.test(l) && !l.trim().startsWith(`${process.pid} `)
    );
}

/** SIGKILLs a started process and everything it started. */
export function killGroup(proc: Running): void {
  try {
    if (proc.child.pid) process.kill(-proc.child.pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
}

export function childPids(pid: number): number[] {
  try {
    return execFileSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean)
      .map(Number);
  } catch {
    return [];
  }
}

/** Jobs a worker process has claimed and not finished (the queue records `<host>-<pid>-<random>`). */
export async function activeJobsOf(dialect: Dialect, db: string, pids: number[]): Promise<number> {
  if (pids.length === 0) return 0;
  const like = pids.map(p => `locked_by like '%-${p}-%'`).join(' or ');
  const rows = await sql(
    dialect,
    db,
    `select count(*) as n from queue_db_jobs where status = 'active' and (${like})`
  );
  return Number(rows[0].n);
}
