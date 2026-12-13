// Helpers for run.ts: a disposable k3s cluster, kubectl and helm pinned to its kubeconfig, an
// HTTP client that talks to the ingress, and the project registry.
//
// Safety rule: nothing here may reach any cluster but the one it started. Every kubectl and helm
// call goes through `kubectl()` / `helm()`, which pass --kubeconfig explicitly, and a Cluster only
// exists after its kubeconfig has been checked to point at 127.0.0.1 and the port that was published.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CheckFailure, check, sleep } from '../cli-project/lib.js';

export { CheckFailure, check, sleep };
export { CLIENT, MORO } from '../cli-project/lib.js';

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const BIN = join(REPO, 'bin/stacks.js');
export const K3S_IMAGE = 'rancher/k3s:v1.31.4-k3s1';
export const PORT_RANGE = [37200, 37299] as const;

// ---------------------------------------------------------------------------------------------
// Processes

export interface Exec {
  code: number;
  out: string;
  err: string;
}

/** Runs a command and returns its result; never throws on a non-zero exit. */
export function exec(
  cmd: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number } = {}
): Exec {
  const r = spawnSync(cmd, args, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    encoding: 'utf8',
    input: options.input,
    maxBuffer: 256 * 1024 * 1024,
    timeout: options.timeoutMs,
    // A hung helm or docker call must die at the timeout, not linger as an orphan.
    killSignal: 'SIGKILL',
  });
  return { code: r.status ?? 1, out: r.stdout ?? '', err: r.stderr ?? r.error?.message ?? '' };
}

export function execOk(
  cmd: string,
  args: string[],
  options: Parameters<typeof exec>[2] = {}
): string {
  const r = exec(cmd, args, options);
  check(
    r.code === 0,
    `${cmd} ${args.join(' ').slice(0, 300)} exited ${r.code}\n${r.out.slice(-3000)}\n${r.err.slice(-3000)}`
  );
  return r.out;
}

/** The CLI of this checkout. Never throws. */
export function stacks(args: string[], cwd: string): Exec {
  return exec('node', [BIN, ...args], { cwd });
}

export function stacksOk(args: string[], cwd: string): string {
  const r = stacks(args, cwd);
  check(
    r.code === 0,
    `morojs-stacks ${args.join(' ')} exited ${r.code} in ${cwd}\n${r.out}\n${r.err}`
  );
  return r.out;
}

// ---------------------------------------------------------------------------------------------
// The cluster

export interface Cluster {
  container: string;
  apiPort: number;
  ingressPort: number;
  kubeconfig: string;
  dir: string;
}

function portFree(port: number): Promise<boolean> {
  return new Promise(resolvePort => {
    const server = net.createServer();
    server.once('error', () => resolvePort(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolvePort(true)));
  });
}

/** Two unused ports in 37200-37299, also not published by any container. */
async function pickPorts(): Promise<[number, number]> {
  const published = execOk('docker', ['ps', '--format', '{{.Ports}}']);
  const taken = new Set([...published.matchAll(/:(\d+)->/g)].map(m => Number(m[1])));
  const found: number[] = [];
  const start = PORT_RANGE[0] + Math.floor(Math.random() * 40);
  for (let i = 0; i < 100 && found.length < 2; i++) {
    const port = PORT_RANGE[0] + ((start - PORT_RANGE[0] + i) % 100);
    if (!taken.has(port) && (await portFree(port))) found.push(port);
  }
  check(found.length === 2, 'no two free ports in 37200-37299');
  return [found[0], found[1]];
}

/**
 * Refuses a kubeconfig that is not the disposable cluster's: exactly one cluster, its server is
 * https://127.0.0.1:<the published port>, and it has exactly one context.
 */
export function assertKubeconfig(path: string, apiPort: number): void {
  const text = readFileSync(path, 'utf8');
  const servers = [...text.matchAll(/^\s*server:\s*(\S+)\s*$/gm)].map(m => m[1]);
  check(
    servers.length === 1 && servers[0] === `https://127.0.0.1:${apiPort}`,
    `refusing to use ${path}: its server addresses are ${JSON.stringify(servers)}, expected exactly https://127.0.0.1:${apiPort}`
  );
  const contexts = [...text.matchAll(/^- context:/gm)].length;
  check(contexts === 1, `refusing to use ${path}: it has ${contexts} contexts, expected 1`);
}

function assertCluster(c: Cluster): void {
  assertKubeconfig(c.kubeconfig, c.apiPort);
}

/** kubectl against the disposable cluster only. */
export function kubectl(c: Cluster, args: string[], options: { input?: string } = {}): string {
  assertCluster(c);
  return execOk('kubectl', ['--kubeconfig', c.kubeconfig, '--request-timeout=60s', ...args], {
    env: { KUBECONFIG: c.kubeconfig },
    input: options.input,
  });
}

export function kubectlTry(c: Cluster, args: string[], input?: string): Exec {
  assertCluster(c);
  return exec('kubectl', ['--kubeconfig', c.kubeconfig, '--request-timeout=60s', ...args], {
    env: { KUBECONFIG: c.kubeconfig },
    input,
  });
}

export function kubectlJson<T = any>(c: Cluster, args: string[]): T {
  return JSON.parse(kubectl(c, [...args, '-o', 'json'])) as T;
}

/** helm against the disposable cluster only. */
export function helm(c: Cluster, args: string[], timeoutMs = 600_000): string {
  assertCluster(c);
  return execOk('helm', ['--kubeconfig', c.kubeconfig, ...args], {
    env: { KUBECONFIG: c.kubeconfig },
    timeoutMs,
  });
}

export function helmTry(c: Cluster, args: string[], timeoutMs = 600_000): Exec {
  assertCluster(c);
  return exec('helm', ['--kubeconfig', c.kubeconfig, ...args], {
    env: { KUBECONFIG: c.kubeconfig },
    timeoutMs,
  });
}

/** `dir` is the run's own scratch folder (it holds the kubeconfig) and goes with the run. */
export async function startCluster(dir: string): Promise<Cluster> {
  execOk('docker', ['image', 'inspect', K3S_IMAGE]);
  const [apiPort, ingressPort] = await pickPorts();
  await mkdir(dir, { recursive: true });
  const container = `morojs-stacks-k3s-${apiPort}`;
  execOk('docker', [
    'run',
    '-d',
    '--name',
    container,
    '--privileged',
    '--tmpfs',
    '/run',
    '--tmpfs',
    '/var/run',
    '-p',
    `127.0.0.1:${apiPort}:6443`,
    '-p',
    `127.0.0.1:${ingressPort}:80`,
    K3S_IMAGE,
    'server',
    '--tls-san',
    '127.0.0.1',
    '--disable-network-policy',
    '--kubelet-arg=eviction-hard=imagefs.available<1%,nodefs.available<1%',
    '--kubelet-arg=eviction-minimum-reclaim=imagefs.available=1%,nodefs.available=1%',
  ]);
  // The kubeconfig k3s writes names https://127.0.0.1:6443, the port inside the container.
  let raw = '';
  for (let i = 0; i < 120 && !raw.includes('server:'); i++) {
    const r = exec('docker', ['exec', container, 'cat', '/etc/rancher/k3s/k3s.yaml']);
    if (r.code === 0) raw = r.out;
    else await sleep(1000);
  }
  check(raw.includes('server:'), `k3s did not write a kubeconfig. Logs:\n${dockerLogs(container)}`);
  const kubeconfig = join(dir, 'kubeconfig');
  writeFileSync(kubeconfig, raw.replace('https://127.0.0.1:6443', `https://127.0.0.1:${apiPort}`), {
    mode: 0o600,
  });
  const cluster: Cluster = { container, apiPort, ingressPort, kubeconfig, dir };
  assertCluster(cluster);
  return cluster;
}

export function dockerLogs(container: string): string {
  const r = exec('docker', ['logs', '--tail', '40', container]);
  return `${r.out}${r.err}`;
}

/** Waits until the node is ready and the add-ons the scenario needs are rolled out. */
export async function waitClusterReady(c: Cluster): Promise<void> {
  const until = Date.now() + 240_000;
  let last = '';
  while (Date.now() < until) {
    const r = kubectlTry(c, ['get', 'nodes', '--no-headers']);
    last = r.out + r.err;
    if (r.code === 0 && /\sReady\s/.test(r.out)) break;
    await sleep(2000);
  }
  check(
    /\sReady\s/.test(last),
    `the node did not become ready: ${last}\n${dockerLogs(c.container)}`
  );
  for (const dep of ['coredns', 'local-path-provisioner', 'metrics-server', 'traefik']) {
    // The deployments appear a little after the node does.
    let found = false;
    for (let i = 0; i < 90 && !found; i++) {
      found = kubectlTry(c, ['-n', 'kube-system', 'get', 'deploy', dep]).code === 0;
      if (!found) await sleep(2000);
    }
    check(found, `deployment kube-system/${dep} never appeared`);
    kubectl(c, ['-n', 'kube-system', 'rollout', 'status', `deploy/${dep}`, '--timeout=240s']);
  }
}

/** `docker save | ctr images import`, into the namespace the kubelet reads. */
export function loadImage(c: Cluster, ref: string): void {
  const save = spawnSync('docker', ['save', ref], { maxBuffer: 2 * 1024 * 1024 * 1024 });
  check(save.status === 0, `docker save ${ref} failed: ${String(save.stderr)}`);
  const r = spawnSync(
    'docker',
    [
      'exec',
      '-i',
      c.container,
      'ctr',
      '--address',
      '/run/k3s/containerd/containerd.sock',
      '-n',
      'k8s.io',
      'images',
      'import',
      '-',
    ],
    { input: save.stdout, maxBuffer: 64 * 1024 * 1024 }
  );
  check(r.status === 0, `ctr images import ${ref} failed: ${String(r.stdout)}${String(r.stderr)}`);
}

export function removeCluster(c: Cluster): void {
  exec('docker', ['rm', '-f', '-v', c.container]);
}

// ---------------------------------------------------------------------------------------------
// Waiting

export async function until<T>(
  what: string,
  ms: number,
  fn: () => T | undefined | Promise<T | undefined>,
  everyMs = 1000
): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v !== undefined) return v;
    } catch (err) {
      last = err;
    }
    await sleep(everyMs);
  }
  throw new CheckFailure(
    `timed out after ${Math.round(ms / 1000)}s waiting for ${what}${last ? ` (last error: ${String(last)})` : ''}`
  );
}

// ---------------------------------------------------------------------------------------------
// HTTP through the ingress, with a Host header (fetch does not allow setting one) and cookies.

export interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json: any;
}

export class Client {
  private cookies = new Map<string, string>();
  constructor(
    private port: number,
    readonly host: string
  ) {}

  get origin(): string {
    return `http://${this.host}`;
  }

  clearCookies(): void {
    this.cookies.clear();
  }

  request(
    method: string,
    path: string,
    body?: unknown,
    options: { timeoutMs?: number } = {}
  ): Promise<Reply> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers: Record<string, string> = {
      host: this.host,
      // Better Auth checks the origin of state-changing requests against the configured one.
      origin: this.origin,
      accept: 'application/json, text/html',
    };
    if (payload !== undefined) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(Buffer.byteLength(payload));
    }
    if (this.cookies.size > 0) {
      headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    return new Promise((resolveReply, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: this.port, method, path, headers, agent: false },
        res => {
          const chunks: Buffer[] = [];
          res.on('data', d => chunks.push(d as Buffer));
          res.on('end', () => {
            for (const line of res.headers['set-cookie'] ?? []) {
              const [pair, ...attrs] = line.split(';');
              const eq = pair.indexOf('=');
              const name = pair.slice(0, eq).trim();
              const value = pair.slice(eq + 1).trim();
              const expired = attrs.some(a => /^\s*max-age=0/i.test(a)) || value === '';
              if (expired) this.cookies.delete(name);
              else this.cookies.set(name, value);
            }
            const text = Buffer.concat(chunks).toString('utf8');
            let parsed: unknown;
            try {
              parsed = JSON.parse(text);
            } catch {
              parsed = undefined;
            }
            resolveReply({ status: res.statusCode ?? 0, headers: res.headers, text, json: parsed });
          });
        }
      );
      req.setTimeout(options.timeoutMs ?? 20_000, () =>
        req.destroy(new Error('request timed out'))
      );
      req.on('error', reject);
      req.end(payload);
    });
  }

  get = (path: string): Promise<Reply> => this.request('GET', path);
  post = (path: string, body: unknown = {}): Promise<Reply> => this.request('POST', path, body);
}

// ---------------------------------------------------------------------------------------------
// Pods and logs

export interface PodInfo {
  name: string;
  phase: string;
  ready: boolean;
  readyAt?: string;
  startedAt?: string;
  restarts: number;
  uid: string;
  deleting: boolean;
}

export function pods(c: Cluster, ns: string, selector: string): PodInfo[] {
  const list = kubectlJson<{ items: any[] }>(c, ['-n', ns, 'get', 'pods', '-l', selector]);
  return list.items.map(p => {
    const ready = (p.status?.conditions ?? []).find((x: any) => x.type === 'Ready');
    return {
      name: p.metadata.name as string,
      phase: p.status?.phase as string,
      ready: ready?.status === 'True',
      readyAt: ready?.status === 'True' ? (ready.lastTransitionTime as string) : undefined,
      startedAt: p.status?.startTime as string | undefined,
      restarts: (p.status?.containerStatuses ?? []).reduce(
        (n: number, s: any) => n + (s.restartCount as number),
        0
      ),
      uid: p.metadata.uid as string,
      deleting: Boolean(p.metadata.deletionTimestamp),
    };
  });
}

export function podLogs(c: Cluster, ns: string, pod: string, args: string[] = []): string {
  const r = kubectlTry(c, ['-n', ns, 'logs', pod, ...args]);
  return r.out;
}

/**
 * Prints what a failed install or readiness wait needs: Jobs, Pods, recent events, and the logs of
 * the Jobs' pods and of every pod that is not ready. Never throws.
 */
export function diagnose(c: Cluster, ns: string): void {
  const run = (title: string, args: string[]): void => {
    const r = kubectlTry(c, ['-n', ns, ...args]);
    console.log(`--- ${title} (${ns}) ---\n${(r.out + r.err).trimEnd()}`);
  };
  console.log(`\n===== diagnostics for namespace ${ns} =====`);
  run('jobs', ['get', 'jobs', '-o', 'wide']);
  run('pods', ['get', 'pods', '-o', 'wide']);
  run('events', ['get', 'events', '--sort-by=.lastTimestamp']);
  const list = kubectlTry(c, ['-n', ns, 'get', 'pods', '-o', 'json']);
  let items: any[] = [];
  try {
    items = JSON.parse(list.out).items ?? [];
  } catch {
    /* nothing to show */
  }
  for (const p of items) {
    const ready = (p.status?.conditions ?? []).some(
      (x: any) => x.type === 'Ready' && x.status === 'True'
    );
    if (ready || p.status?.phase === 'Succeeded') continue;
    const name = p.metadata.name as string;
    run(`describe ${name}`, ['describe', 'pod', name]);
    run(`logs ${name}`, ['logs', name, '--all-containers', '--tail=80']);
    run(`previous logs ${name}`, ['logs', name, '--all-containers', '--previous', '--tail=80']);
  }
  for (const p of items) {
    if (!/migrate/.test(p.metadata.name)) continue;
    run(`migrate logs ${p.metadata.name}`, [
      'logs',
      p.metadata.name,
      '--all-containers',
      '--tail=200',
    ]);
  }
  console.log(`===== end diagnostics for ${ns} =====\n`);
}

export const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '');

// ---------------------------------------------------------------------------------------------
// The registry: the real providers and modules, from a copy

/**
 * A static registry built from a copy of the repository's registry/, so the scenario installs what
 * is really shipped. `extraModules` adds folders (name -> path) to its modules.
 */
export async function buildProjectRegistry(
  root: string,
  extraModules: Record<string, string> = {}
): Promise<{ registry: string; notes: string[] }> {
  const { buildRegistry } = await import('../../../src/cli/registry/build.js');
  const notes: string[] = [];
  const from = join(root, 'registry-src');
  const skip = (p: string): boolean => !p.split('/').some(s => s === 'node_modules');
  for (const part of ['modules', 'providers', 'stacks']) {
    if (existsSync(join(REPO, 'registry', part))) {
      await cp(join(REPO, 'registry', part), join(from, part), { recursive: true, filter: skip });
    }
  }
  for (const [name, dir] of Object.entries(extraModules)) {
    await rm(join(from, 'modules', name), { recursive: true, force: true });
    await cp(dir, join(from, 'modules', name), { recursive: true, filter: skip });
  }
  // A web package that imports a library it does not declare cannot be built in the image, where
  // only declared dependencies are installed. Declare it in the copy, and say so.
  for (const kind of ['modules', 'providers']) {
    for (const name of await readdir(join(from, kind))) {
      const manifestPath = join(from, kind, name, 'module.json');
      if (!existsSync(manifestPath)) continue;
      const webDir = join(from, kind, name, 'web');
      if (!existsSync(webDir)) continue;
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      const declared = Object.keys(manifest.dependencies?.web ?? {});
      const used = await importedPackages(webDir);
      const missing = ['zod'].filter(p => used.has(p) && !declared.includes(p));
      if (missing.length === 0) continue;
      manifest.dependencies ??= {};
      manifest.dependencies.web ??= {};
      for (const p of missing) manifest.dependencies.web[p] = '*';
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
      notes.push(
        `${name}: web code imports ${missing.join(', ')} but module.json dependencies.web does not declare it (declared in the test's copy only)`
      );
    }
  }
  const out = join(root, 'registry');
  await buildRegistry({ from, out });
  return { registry: out, notes };
}

async function importedPackages(dir: string): Promise<Set<string>> {
  const found = new Set<string>();
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      for (const p of await importedPackages(full)) found.add(p);
    } else if (/\.[cm]?tsx?$/.test(entry.name)) {
      const text = await readFile(full, 'utf8');
      for (const m of text.matchAll(/from\s+['"]([^'"./][^'"]*)['"]/g)) {
        const name = m[1].startsWith('@')
          ? m[1].split('/').slice(0, 2).join('/')
          : m[1].split('/')[0];
        found.add(name);
      }
    }
  }
  return found;
}

export { cp, mkdir, rm, readFile, writeFile, readdir, spawn, execFileSync };
