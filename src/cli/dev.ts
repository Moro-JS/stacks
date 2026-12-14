// `dev`: services, migrate, then api, worker and web as labelled local processes.
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { InputError, NotInProjectError } from './errors.js';
import { gen } from './gen/index.js';
import { migrate } from './migrate.js';
import { dockerAvailable, findBin, readEnvFile, runChecked } from './proc.js';
import { findProjectRoot, loadProject } from './project.js';

export type DevUnit = 'api' | 'worker' | 'web' | 'dev';

export interface DevOptions {
  cwd?: string;
  /** Do not start backing services even when compose.yaml declares some. */
  noServices?: boolean;
  /** Stop the backing services and return. */
  down?: boolean;
  /** One line of output from a unit; `dev` is the command itself (steps and notes). */
  onOutput?: (unit: DevUnit, line: string) => void;
  /** Show the framework's start-up log lines instead of hiding them. */
  verbose?: boolean;
  /** Aborting stops the three processes and resolves with exit code 0. */

  signal?: AbortSignal;
}

export interface DevResult {
  /** 0 after a requested stop; 1 when a process exited on its own. */
  exitCode: number;
  /** The unit that ended the session, when one did. */
  failed?: DevUnit;
}

const STOP_GRACE_MS = 10_000;
const READY_TIMEOUT_MS = 60_000;

function pick(from: NodeJS.ProcessEnv, keys: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of keys) if (from[k] !== undefined) out[k] = from[k];
  return out;
}

function servicesDeclared(root: string): boolean {
  try {
    const text = readFileSync(join(root, 'deploy/compose.yaml'), 'utf8');
    return /^services:\s*$/m.test(text);
  } catch {
    return false;
  }
}

function portOf(url: string | undefined, fallback: number): number {
  try {
    const port = new URL(url ?? '').port;
    return port ? Number(port) : fallback;
  } catch {
    return fallback;
  }
}

/** Replaces the port of a URL, leaving the rest as written. */
function withPort(url: string, port: number): string {
  const u = new URL(url);
  u.port = String(port);
  const text = u.toString();
  return u.pathname === '/' && !/\/(?:[?#]|$)/.test(url) ? text.replace(/\/(?=[?#]|$)/, '') : text;
}

function isLocalHost(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === 'localhost' || host === '127.0.0.1';
  } catch {
    return false;
  }
}

export type PortUnit = 'api' | 'worker' | 'web';
export type Ports = Record<PortUnit, number>;

const PORT_UNITS: PortUnit[] = ['api', 'worker', 'web'];

function listenOnce(port: number, host?: string): Promise<boolean> {
  return new Promise(resolve => {
    const server = createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.listen(port, host, () => server.close(() => resolve(true)));
  });
}

/** True when nothing listens on the port, on the wildcard address or on loopback. */
export async function isPortFree(port: number): Promise<boolean> {
  return (await listenOnce(port)) && (await listenOnce(port, '127.0.0.1'));
}

/**
 * Gives each unit its wanted port when it is free, else the next free port above it. Ports that
 * another unit asked for are never handed out, so no two units share a port.
 */
export async function pickPorts(
  wanted: Ports,
  isFree: (port: number) => Promise<boolean>
): Promise<Ports> {
  const taken = new Set<number>(PORT_UNITS.map(u => wanted[u]));
  const used = new Set<number>();
  const picked = { ...wanted };
  for (const unit of PORT_UNITS) {
    const want = wanted[unit];
    if (!used.has(want) && (await isFree(want))) {
      picked[unit] = want;
    } else {
      let port = want + 1;
      while (port < 65536 && (taken.has(port) || used.has(port) || !(await isFree(port)))) port++;
      if (port >= 65536) throw new InputError(`No free port was found above ${want}.`);
      picked[unit] = port;
    }
    used.add(picked[unit]);
  }
  return picked;
}

export interface PortPlan {
  /** Environment overrides for the child processes; empty when no port moved. */
  env: Record<string, string>;
  /** Lines telling the developer what moved and why. */
  notes: string[];
}

/** The environment overrides and notes that follow from ports having moved. */
export function planPorts(
  env: Record<string, string | undefined>,
  wanted: Ports,
  picked: Ports
): PortPlan {
  const out: Record<string, string> = {};
  const notes: string[] = [];
  if (picked.api !== wanted.api) {
    out.PORT = String(picked.api);
    const internal = env.API_INTERNAL_URL;
    if (internal === undefined) {
      out.API_INTERNAL_URL = `http://localhost:${picked.api}`;
    } else if (isLocalHost(internal) && portOf(internal, 80) === wanted.api) {
      out.API_INTERNAL_URL = withPort(internal, picked.api);
    }
    notes.push(
      `Port ${wanted.api} is in use, so the api runs on :${picked.api} for this run. Set PORT in .env to choose a port.`
    );
  }
  if (picked.worker !== wanted.worker) {
    out.HEALTH_PORT = String(picked.worker);
    notes.push(
      `Port ${wanted.worker} is in use, so the worker health endpoint runs on :${picked.worker} for this run. Set HEALTH_PORT in .env to choose a port.`
    );
  }
  if (picked.web !== wanted.web) {
    const appUrl = env.APP_URL;
    if (appUrl !== undefined && isLocalHost(appUrl)) {
      out.APP_URL = withPort(appUrl, picked.web);
      notes.push(
        `Port ${wanted.web} is in use, so the web app runs on :${picked.web} for this run. Set the port in APP_URL in .env to choose a port.`
      );
    } else if (appUrl === undefined) {
      out.APP_URL = `http://localhost:${picked.web}`;
      notes.push(
        `Port ${wanted.web} is in use, so the web app runs on :${picked.web} for this run. Set the port in APP_URL in .env to choose a port.`
      );
    } else {
      notes.push(
        `Port ${wanted.web} is in use, so the web app listens on :${picked.web} for this run. APP_URL (${appUrl}) is not changed.`
      );
    }
  }
  return { env: out, notes };
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g;
const FRAMEWORK_LOG = /^(?:\d{4}-\d\d-\d\d[ T][\d:.]+Z?\s+)?(INFO|DEBUG)\s+\[([^\]]+)\]\s?(.*)$/;
const REQUEST_LOG = /^[A-Z]+ \S+ - \d{3} - \d+ms\b/;
const READINESS_PATHS = /^[A-Z]+ \/health\/ready /;

/**
 * True for the framework's start-up chatter: INFO and DEBUG lines from the `Moro` logger and its
 * own `Moro:*` children. Request lines (logged by `Moro` at INFO) stay, except for the readiness
 * probe that `dev` itself sends.
 *
 * A module's logger and the kit's print through the same framework logger, as `Moro:<module>`
 * and `Moro:Stack`. Those are the project's own output (the console mailer prints each message
 * there, sign-in links included), so every name in `keep` is shown.
 */
export function shouldHideLine(line: string, keep: ReadonlySet<string> = new Set()): boolean {
  const m = FRAMEWORK_LOG.exec(line.replace(ANSI, '').trim());
  if (!m) return false;
  const [, , context, message] = m;
  if (context !== 'Moro' && !context?.startsWith('Moro:')) return false;
  if (context.startsWith('Moro:') && keep.has(context.slice('Moro:'.length))) return false;
  if (message !== undefined && REQUEST_LOG.test(message)) return READINESS_PATHS.test(message);
  return true;
}

/** The logger names that belong to the project: every installed module, and the kit. */
export function projectLogNames(modules: readonly string[]): Set<string> {
  return new Set([...modules, 'Stack']);
}

const WEB_PROBE_LOG = /^\s*GET \/health \d{3} in /;

/** True for Next's own log line about the readiness probe `dev` sends to the web app. */
export function shouldHideWebLine(line: string): boolean {
  return WEB_PROBE_LOG.test(line.replace(ANSI, ''));
}

export type ReadyOutcome = 'ready' | 'timeout' | 'aborted';

/** Polls a URL until it answers with a 2xx status, the timeout passes or the signal aborts. */
export async function waitForReady(
  url: string,
  options: {
    timeoutMs: number;
    intervalMs?: number;

    signal: AbortSignal;
  }
): Promise<ReadyOutcome> {
  const { signal } = options;
  const interval = options.intervalMs ?? 250;
  const deadline = Date.now() + options.timeoutMs;
  while (!signal.aborted) {
    const attempt = new AbortController();
    const cut = setTimeout(() => attempt.abort(), 3000);
    const onAbort = (): void => attempt.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const res = await fetch(url, { signal: attempt.signal });
      if (res.ok) return 'ready';
    } catch {
      /* not listening yet */
    } finally {
      clearTimeout(cut);
      signal.removeEventListener('abort', onAbort);
    }
    if (signal.aborted) break;
    if (Date.now() >= deadline) return 'timeout';
    await new Promise<void>(resolve => {
      const timer = setTimeout(done, interval);
      function done(): void {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      }
      signal.addEventListener('abort', done, { once: true });
    });
  }
  return 'aborted';
}

function lines(
  unit: DevUnit,
  emit: DevOptions['onOutput'],
  hide?: (line: string) => boolean
): (chunk: Buffer) => void {
  let pending = '';
  return chunk => {
    pending += chunk.toString();
    const parts = pending.split(/\r?\n/);
    pending = parts.pop() ?? '';
    for (const l of parts) if (!hide?.(l)) emit?.(unit, l);
  };
}

export async function dev(options: DevOptions = {}): Promise<DevResult> {
  const from = options.cwd ?? process.cwd();
  const root = findProjectRoot(from);
  if (!root) throw new NotInProjectError(from);
  const say = (line: string): void => options.onOutput?.('dev', line);
  const compose = ['compose', '-f', 'deploy/compose.yaml'];

  if (options.down) {
    await runChecked('docker', [...compose, 'down'], { cwd: root, what: 'docker compose down' });
    say('Backing services stopped.');
    return { exitCode: 0 };
  }

  say('Generating derived files');
  const project = await loadProject(root);
  await gen(project);
  const ownLogs = projectLogNames(project.modules.map(module => module.name));

  if (options.noServices) {
    say('Skipping backing services (--no-services).');
  } else if (!servicesDeclared(root)) {
    say('No backing services are declared; DATABASE_URL is used as it is.');
  } else if (!(await dockerAvailable())) {
    say(
      'Docker is not available, so backing services are not started. Continuing on the assumption that DATABASE_URL points somewhere reachable.'
    );
  } else {
    say('Starting backing services');
    await runChecked('docker', [...compose, 'up', '-d', '--wait'], {
      cwd: root,
      what: 'docker compose up',
    });
  }

  say('Migrating');
  await migrate({ cwd: root });

  const env = readEnvFile(root);
  if (!env) throw new InputError('There is no .env in the project.');
  const tsx = findBin(root, 'tsx', ['apps/api']);
  const next = findBin(root, 'next', ['apps/web']);
  if (!tsx || !next) {
    throw new InputError(
      `${!tsx ? 'tsx' : 'next'} is not installed in this project.`,
      "Run the package manager's install first."
    );
  }
  // A variable already in the environment wins over the file, so it decides the wanted port.
  const effective = { ...env, ...pick(process.env, ['PORT', 'HEALTH_PORT', 'APP_URL']) };
  const wanted: Ports = {
    api: Number(effective.PORT ?? 3000),
    worker: Number(effective.HEALTH_PORT ?? 3001),
    web: portOf(effective.APP_URL, 3100),
  };
  const ports = await pickPorts(wanted, isPortFree);
  const plan = planPorts(effective, wanted, ports);
  for (const note of plan.notes) say(note);
  const webPort = ports.web;
  // The web app never touches the database, so it gets only what it needs to find the api.
  const webEnv: NodeJS.ProcessEnv = {
    APP_URL: effective.APP_URL,
    API_INTERNAL_URL: effective.API_INTERNAL_URL ?? `http://localhost:${wanted.api}`,
    ...plan.env,
  };
  const shared: NodeJS.ProcessEnv = plan.env;
  const hide = options.verbose ? undefined : (line: string) => shouldHideLine(line, ownLogs);
  const specs: {
    unit: DevUnit;
    cmd: string;
    args: string[];
    cwd: string;
    env?: NodeJS.ProcessEnv;
  }[] = [
    {
      unit: 'api',
      cmd: tsx,
      args: ['watch', '--env-file=../../.env', 'src/api.ts'],
      cwd: join(root, 'apps/api'),
      env: shared,
    },
    {
      unit: 'worker',
      cmd: tsx,
      args: ['watch', '--env-file=../../.env', 'src/worker.ts'],
      cwd: join(root, 'apps/api'),
      env: shared,
    },
    {
      unit: 'web',
      cmd: next,
      args: ['dev', '--port', String(webPort)],
      cwd: join(root, 'apps/web'),
      env: webEnv,
    },
  ];

  const children = new Map<DevUnit, ChildProcess>();
  const exited = new Set<DevUnit>();
  let stopping = false;
  let result: DevResult = { exitCode: 0 };

  const polling = new AbortController();

  const signalAll = (sig: NodeJS.Signals): void => {
    for (const [unit, child] of children) {
      if (exited.has(unit) || child.pid === undefined) continue;
      try {
        // Each unit leads its own process group, so tsx's and next's children stop with it.
        process.kill(process.platform === 'win32' ? child.pid : -child.pid, sig);
      } catch {
        /* already gone */
      }
    }
  };

  await new Promise<void>(resolveAll => {
    const stop = (): void => {
      if (stopping) return;
      stopping = true;
      polling.abort();
      signalAll('SIGTERM');
      const force = setTimeout(() => signalAll('SIGKILL'), STOP_GRACE_MS);
      force.unref();
      const done = setInterval(() => {
        if (exited.size === children.size) {
          clearInterval(done);
          clearTimeout(force);
          resolveAll();
        }
      }, 50);
    };

    for (const spec of specs) {
      const child = spawn(spec.cmd, spec.args, {
        cwd: spec.cwd,
        env: { ...process.env, ...spec.env },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
      children.set(spec.unit, child);
      const filter = options.verbose ? undefined : spec.unit === 'web' ? shouldHideWebLine : hide;
      child.stdout?.on('data', lines(spec.unit, options.onOutput, filter));
      child.stderr?.on('data', lines(spec.unit, options.onOutput, filter));
      child.on('error', err => say(`${spec.unit} could not start: ${err.message}`));
      child.on('exit', (code, signal) => {
        exited.add(spec.unit);
        if (!stopping) {
          say(
            `${spec.unit} exited unexpectedly (${signal ?? `code ${String(code)}`}); stopping the others.`
          );
          result = { exitCode: 1, failed: spec.unit };
          stop();
        } else if (exited.size === children.size) {
          resolveAll();
        }
      });
    }
    say('Starting api, worker and web');
    const startedAt = Date.now();
    const targets: { unit: PortUnit; url: string; shown: string }[] = [
      {
        unit: 'web',
        url: `http://localhost:${ports.web}/health`,
        shown: `http://localhost:${ports.web}`,
      },
      {
        unit: 'api',
        url: `http://localhost:${ports.api}/health/ready`,
        shown: `http://localhost:${ports.api}`,
      },
      {
        unit: 'worker',
        url: `http://localhost:${ports.worker}/health/ready`,
        shown: `http://localhost:${ports.worker}/health`,
      },
    ];
    void Promise.all(
      targets.map(async t => {
        const outcome = await waitForReady(t.url, {
          timeoutMs: READY_TIMEOUT_MS,
          signal: polling.signal,
        });
        if (outcome === 'timeout') {
          say(
            `The ${t.unit} did not become ready in ${READY_TIMEOUT_MS / 1000}s; its output above shows why.`
          );
        }
        return outcome === 'ready';
      })
    ).then(ok => {
      if (stopping || !ok.every(Boolean)) return;
      say(`Ready in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
      for (const t of targets) say(`  ${t.unit.padEnd(6)}  ${t.shown}`);
    });
    if (options.signal?.aborted) stop();
    else options.signal?.addEventListener('abort', stop, { once: true });
  });
  return result;
}
