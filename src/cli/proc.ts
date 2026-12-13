// Child processes, binaries inside a project, and `.env` files.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CommandFailedError } from './errors.js';
import type { PackageManager } from './types.js';

export interface RunOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Kill the process after this long and report a timeout. */
  timeoutMs?: number;
  /** Receives output as it arrives. */
  onOutput?: (chunk: string) => void;
}

export interface RunResult {
  code: number | null;
  /** stdout and stderr interleaved in arrival order. */
  output: string;
  timedOut: boolean;
}

const isWindows = process.platform === 'win32';

/** Runs a command to completion. Never rejects on a non-zero exit; stdin is closed. */
export function run(cmd: string, args: string[], options: RunOptions): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: isWindows,
    });
    let output = '';
    let timedOut = false;
    const take = (d: Buffer): void => {
      const s = d.toString();
      output += s;
      options.onOutput?.(s);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill('SIGKILL');
        }, options.timeoutMs)
      : undefined;
    child.on('error', err => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on('close', code => {
      if (timer) clearTimeout(timer);
      resolve({ code, output, timedOut });
    });
  });
}

/** Like `run`, but a non-zero exit throws with the output attached. */
export async function runChecked(
  cmd: string,
  args: string[],
  options: RunOptions & { what?: string }
): Promise<RunResult> {
  const label = options.what ?? `${cmd} ${args.join(' ')}`;
  let result: RunResult;
  try {
    result = await run(cmd, args, options);
  } catch (err) {
    throw new CommandFailedError(`Could not start ${cmd}: ${(err as Error).message}`, '');
  }
  if (result.timedOut) throw new CommandFailedError(`${label} timed out`, result.output);
  if (result.code !== 0) {
    const tail = result.output.trim().split('\n').slice(-25).join('\n');
    throw new CommandFailedError(
      `${label} failed (exit ${String(result.code)})${tail ? `:\n${tail}` : ''}`,
      result.output
    );
  }
  return result;
}

/** A tool's executable: the app's own `.bin` first (pnpm), then the root's (npm hoists). */
export function findBin(root: string, name: string, appDirs: string[]): string | null {
  const dirs = [...appDirs.map(d => join(root, d)), root];
  for (const dir of dirs) {
    const p = join(dir, 'node_modules', '.bin', name);
    if (existsSync(p)) return p;
  }
  return null;
}

/** Parses `KEY=value` lines; double-quoted values are JSON strings. */
export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    let value = m[2];
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      try {
        value = JSON.parse(value) as string;
      } catch {
        value = value.slice(1, -1);
      }
    } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1);
    }
    out[m[1]] = value;
  }
  return out;
}

export function readEnvFile(root: string): Record<string, string> | null {
  const path = join(root, '.env');
  return existsSync(path) ? parseEnv(readFileSync(path, 'utf8')) : null;
}

/** The package manager that launched the CLI, else npm. */
export function detectPackageManager(env: NodeJS.ProcessEnv = process.env): PackageManager {
  return (env.npm_config_user_agent ?? '').startsWith('pnpm') ? 'pnpm' : 'npm';
}

/** Installs the project's dependencies and reports how long it took. */
export async function installDependencies(
  root: string,
  pm: PackageManager,
  onOutput?: (chunk: string) => void
): Promise<{ command: string; ms: number }> {
  const args =
    pm === 'pnpm' ? ['install', '--no-frozen-lockfile'] : ['install', '--no-audit', '--no-fund'];
  const started = Date.now();
  await runChecked(pm, args, { cwd: root, onOutput, what: `${pm} install` });
  return { command: `${pm} ${args.join(' ')}`, ms: Date.now() - started };
}

export async function dockerAvailable(): Promise<boolean> {
  try {
    const r = await run('docker', ['info'], { cwd: process.cwd(), timeoutMs: 15_000 });
    return r.code === 0;
  } catch {
    return false;
  }
}
