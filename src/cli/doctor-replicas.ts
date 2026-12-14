// The scale checks of `doctor --replicas`; see docs/spec/deploy-units.md.
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DoctorCheck } from './doctor.js';
import { SQLITE_KUBERNETES_FIX, SQLITE_NO_KUBERNETES } from './sqlite.js';
import type { Project } from './types.js';

const SKIP = new Set(['node_modules', 'dist', '.next', 'tests']);

async function sourceFiles(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await sourceFiles(full)));
    else if (/\.[cm]?tsx?$/.test(e.name)) out.push(full);
  }
  return out;
}

export async function replicaChecks(project: Project): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const check = (id: string, title: string, problems: string[], fix: string): void => {
    checks.push({
      id,
      title,
      ok: problems.length === 0,
      problems,
      fix: problems.length ? fix : undefined,
    });
  };

  const memoryCaches = project.modules
    .filter(m => m.manifest.kind === 'provider' && m.manifest.slot === 'cache')
    .filter(m => /memory/i.test(m.name) || /in-?memory/i.test(m.manifest.description))
    .map(m => `"${m.name}" keeps its cache in each process, so every replica has its own`);
  check(
    'replicas-cache',
    'Cache is shared between replicas',
    memoryCaches,
    'Select the Redis cache provider.'
  );

  // Listed only when it applies: a project without local storage has nothing to say here.
  if (project.modules.some(m => m.name === 'storage-local' && m.manifest.slot === 'storage')) {
    check(
      'replicas-storage',
      'Storage is shared between replicas',
      [
        "storage-local keeps files on each pod's own disk, so with more than one replica a file written by one pod is missing on the others and its signed links answer 404. Install storage-s3, or run one replica.",
      ],
      'Select the S3 storage provider (storage-s3), or run one replica.'
    );
  }

  // Providers list `realtime` in `server.runs` too, so only a module that provides it counts.
  const realtime = project.modules.filter(m => m.manifest.provides.includes('realtime'));
  const backplane = project.modules.some(m => /redis|backplane/i.test(m.name));
  check(
    'replicas-realtime',
    'Realtime has a backplane',
    realtime.length > 0 && !backplane
      ? [
          `${realtime.map(m => `"${m.name}"`).join(', ')} publishes in one process, and no installed module carries messages to sockets in the others`,
        ]
      : [],
    'Select the Redis backplane provider.'
  );

  // rate-limit counts in the cache, and counts callers by address: two things a replica set
  // can get wrong, and both silently.
  if (project.modules.some(m => m.name === 'rate-limit')) {
    const memoryCache = project.modules.find(
      m =>
        m.manifest.kind === 'provider' &&
        m.manifest.slot === 'cache' &&
        (/memory/i.test(m.name) || /in-?memory/i.test(m.manifest.description))
    );
    const replicas = await configuredReplicas(project);
    check(
      'replicas-rate-limit-store',
      'rate-limit counts in a cache shared by every replica',
      memoryCache
        ? [
            `rate-limit counts requests in ${memoryCache.name}, which is private to each process: with ${
              replicas === undefined ? 'several replicas' : `${replicas} replicas`
            } a caller can make ${
              replicas === undefined ? 'several' : replicas
            } times the configured number of requests.`,
          ]
        : [],
      'Install cache-redis (morojs-stacks add cache-redis --replace) so every replica counts into the same limit.'
    );
    if (project.stack.database !== 'sqlite') {
      check(
        'replicas-rate-limit-proxy',
        "rate-limit sees each caller's own address",
        (await trustProxyUnset(project))
          ? [
              'rate-limit counts callers by address, and TRUST_PROXY is not set for the api: behind the ingress every caller shares the ingress address, so one caller can use up the limit of everyone.',
            ]
          : [],
        'Set trustProxy: 1 (the number of proxies in front of the api) in deploy/values.yaml, or TRUST_PROXY=1 in the api environment.'
      );
    }
  }

  const limited: string[] = [];
  const dirs = [
    join(project.root, 'apps/api/src'),
    ...project.modules.map(m => join(m.dir, 'server')),
  ];
  for (const dir of dirs) {
    for (const file of await sourceFiles(dir)) {
      if (usesFrameworkRateLimit(await readFile(file, 'utf8'))) {
        limited.push(
          `${file.slice(project.root.length + 1)} uses route-level rate limits, whose counters are per process`
        );
      }
    }
  }
  check(
    'replicas-rate-limit',
    'No per-process rate limits',
    limited,
    'Accept per-pod limits, or use a shared limiter.'
  );

  check(
    'replicas-database',
    'Database allows several writers',
    project.stack.database === 'sqlite'
      ? [`SQLite has one writer and one file: ${SQLITE_NO_KUBERNETES}`]
      : [],
    SQLITE_KUBERNETES_FIX
  );
  return checks;
}

const UNSET = new Set(['', '""', "''", '0', 'false', 'null', '~']);

async function readOptional(path: string): Promise<string | null> {
  return existsSync(path) ? readFile(path, 'utf8') : null;
}

/** `api.replicas` from the project's deploy/values.yaml, else the chart default (2); undefined with no chart. */
async function configuredReplicas(project: Project): Promise<number | undefined> {
  if (project.stack.database === 'sqlite') return undefined;
  const values = await readOptional(join(project.root, 'deploy/values.yaml'));
  const block = values && /^api:\s*\n((?:[ \t]+.*\n?|\s*\n)*)/m.exec(values);
  const set = block && /^[ \t]+replicas:\s*(\d+)/m.exec(block[1]);
  return set ? Number(set[1]) : 2;
}

/**
 * Whether the api would run without TRUST_PROXY: the chart sets it from `trustProxy` (default 1),
 * so it is unset only when the project's values blank it out.
 */
async function trustProxyUnset(project: Project): Promise<boolean> {
  const values = await readOptional(join(project.root, 'deploy/values.yaml'));
  const line = values && /^trustProxy:[ \t]*(.*?)[ \t]*(?:#.*)?$/m.exec(values);
  return line ? UNSET.has(line[1].trim().toLowerCase()) : false;
}

/**
 * True when source uses MoroJS's own rate limiter, whose counters live in the process: the
 * `middleware.rateLimit(...)` built-in, a `rateLimit(...)` imported from `@morojs/moro`, a route
 * builder's `.rateLimit(...)`, or a `rateLimit: { requests, window }` option on a route. Any other
 * property or function named `rateLimit` (Better Auth's `rateLimit: { window, max }`, which keeps
 * its counters in the database) is not the framework's.
 */
export function usesFrameworkRateLimit(source: string): boolean {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
  if (/\bmiddleware\s*\.\s*rateLimit\s*\(/.test(code)) return true;
  if (/\.\s*rateLimit\s*\(/.test(code)) return true;
  if (/\brateLimit\s*:\s*\{[^{}]*\brequests\b/.test(code)) return true;
  const imported = /import\s*\{[^}]*\brateLimit\b[^}]*\}\s*from\s*['"]@morojs\/moro['"]/.test(code);
  return imported && /\brateLimit\s*\(/.test(code);
}
