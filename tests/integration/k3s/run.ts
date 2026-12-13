// Run with: npx tsx tests/integration/k3s/run.ts [--keep]
// Needs Docker, kubectl, helm, pnpm, npm, the compose databases (tests/integration/compose.yaml)
// and a current dist/ (npm run build). Ports 37200-37299.
//
// The acceptance test of the deploy design: two projects are created with the CLI, built into
// images, installed with their Helm chart on a disposable k3s cluster (a Docker container with its
// own kubeconfig), and exercised through the ingress with plain HTTP. Nothing here may touch any
// other Kubernetes cluster: see lib.ts.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import mysql from 'mysql2/promise';
import pg from 'pg';
import { resetDatabase, setEnv, targets, type Dialect, type Pm } from '../cli-project/lib.js';
import { createProject } from '../../../src/cli/index.js';
import { beginRun } from '../_lib/temp.js';
import {
  CLIENT,
  CheckFailure,
  Client,
  MORO,
  assertKubeconfig,
  buildProjectRegistry,
  check,
  exec,
  execOk,
  helm,
  helmTry,
  kubectl,
  kubectlJson,
  kubectlTry,
  loadImage,
  podLogs,
  pods,
  diagnose,
  removeCluster,
  sleep,
  startCluster,
  stacks,
  stacksOk,
  stripAnsi,
  until,
  waitClusterReady,
  type Cluster,
  type PodInfo,
  REPO,
} from './lib.js';

const temp = beginRun('k3s');
const keep = temp.keep;
const RUN = randomBytes(3).toString('hex');

interface Outcome {
  id: string;
  name: string;
  ok: boolean;
  ms: number;
  detail: string;
}
const outcomes: Outcome[] = [];
const sec = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

async function step(id: string, name: string, fn: () => Promise<string | void>): Promise<boolean> {
  const t0 = Date.now();
  try {
    const detail = (await fn()) ?? '';
    outcomes.push({ id, name, ok: true, ms: Date.now() - t0, detail });
    console.log(`  ok   ${id} ${name} (${sec(Date.now() - t0)})${detail ? ` - ${detail}` : ''}`);
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    outcomes.push({ id, name, ok: false, ms: Date.now() - t0, detail: msg });
    console.log(`  FAIL ${id} ${name} (${sec(Date.now() - t0)})\n${msg.replace(/^/gm, '       ')}`);
    return false;
  }
}

function skip(id: string, name: string, why: string): void {
  outcomes.push({ id, name, ok: false, ms: 0, detail: `skipped: ${why}` });
  console.log(`  SKIP ${id} ${name}: ${why}`);
}

// ---------------------------------------------------------------------------------------------
// Projects

interface Proj {
  name: string;
  pm: Pm;
  dialect: Dialect;
  root: string;
  ns: string;
  host: string;
  genDb: string;
  /** Values given to helm, as JSON (a YAML subset) on top of deploy/values.yaml. */
  values: Record<string, any>;
  valuesFile: string;
  /** The api pods' logs are scanned for these; see `apiRequests`. */
  tag: string;
}

const secretFor = (): string => randomBytes(32).toString('hex');

async function writeValues(p: Proj): Promise<void> {
  await writeFile(p.valuesFile, JSON.stringify(p.values, null, 2));
}

/** Creates the genDb on the host database server and points the project's .env at it. */
async function prepareGenDb(p: Proj): Promise<void> {
  await resetDatabase(p.dialect, p.genDb);
  await setEnv(p.root, { DATABASE_URL: targets[p.dialect].url(p.genDb) });
}

async function dropGenDb(p: Proj): Promise<void> {
  try {
    if (p.dialect === 'postgres') {
      const c = new pg.Client({ connectionString: targets.postgres.admin });
      await c.connect();
      await c.query(`DROP DATABASE IF EXISTS ${p.genDb} WITH (FORCE)`);
      await c.end();
    } else {
      const c = await mysql.createConnection(targets.mysql.admin);
      await c.query(`DROP DATABASE IF EXISTS ${p.genDb}`);
      await c.end();
    }
  } catch {
    /* the database server is not part of the scenario */
  }
}

/** `deploy images`, through the bin, then every image into the cluster. */
function buildAndLoad(c: Cluster, p: Proj, tag: string): { server: number; web: number } {
  const out = stacksOk(['deploy', 'images', '--tag', tag], p.root);
  for (const unit of ['server', 'web']) {
    check(
      out.includes(`${p.name}-${unit}:${tag}`),
      `deploy images did not report ${p.name}-${unit}:${tag}:\n${out}`
    );
  }
  const size = (unit: string): number =>
    Number(
      execOk('docker', [
        'image',
        'inspect',
        '--format',
        '{{.Size}}',
        `${p.name}-${unit}:${tag}`,
      ]).trim()
    );
  for (const unit of ['server', 'web']) loadImage(c, `${p.name}-${unit}:${tag}`);
  return { server: size('server'), web: size('web') };
}

function helmInstall(c: Cluster, p: Proj, create: boolean): string {
  try {
    return helmInstallRaw(c, p, create);
  } catch (err) {
    diagnose(c, p.ns);
    throw err;
  }
}

function helmInstallRaw(c: Cluster, p: Proj, create: boolean): string {
  return helm(c, [
    'upgrade',
    '--install',
    p.name,
    join(p.root, 'deploy/helm'),
    '--namespace',
    p.ns,
    ...(create ? ['--create-namespace'] : []),
    '-f',
    join(p.root, 'deploy/values.yaml'),
    '-f',
    p.valuesFile,
    '--wait',
    '--timeout',
    '8m',
  ]);
}

// ---------------------------------------------------------------------------------------------
// Cluster observations

const sel = (p: Proj, comp: string): string =>
  `app.kubernetes.io/instance=${p.name},app.kubernetes.io/component=${comp}`;

function deploy(c: Cluster, p: Proj, comp: string): any {
  return kubectlJson(c, ['-n', p.ns, 'get', 'deploy', `${p.name}-${comp}`]);
}

/**
 * Waits until a unit has `replicas` ready pods, all of the newest revision. With `orMore`, the
 * autoscaler may have added pods since (a load test makes it): `replicas` is then the floor.
 */
async function waitDeploy(
  c: Cluster,
  p: Proj,
  comp: string,
  replicas: number,
  options: { orMore?: boolean; ms?: number } = {}
) {
  const fits = (n: number): boolean => (options.orMore ? n >= replicas : n === replicas);
  try {
    await waitDeployRaw(c, p, comp, replicas, options, fits);
  } catch (err) {
    diagnose(c, p.ns);
    throw err;
  }
  return pods(c, p.ns, sel(p, comp)).filter(x => !x.deleting);
}

async function waitDeployRaw(
  c: Cluster,
  p: Proj,
  comp: string,
  replicas: number,
  options: { orMore?: boolean; ms?: number },
  fits: (n: number) => boolean
): Promise<void> {
  await until(
    `${p.name}-${comp} to have ${options.orMore ? 'at least' : 'exactly'} ${replicas} ready pods`,
    options.ms ?? 300_000,
    () => {
      const live = pods(c, p.ns, sel(p, comp)).filter(x => !x.deleting);
      const d = deploy(c, p, comp);
      const ok =
        fits(live.length) &&
        live.every(x => x.ready) &&
        d.status.replicas === live.length &&
        d.status.updatedReplicas === live.length &&
        (d.status.readyReplicas ?? 0) === live.length;
      return ok ? live : undefined;
    },
    2000
  );
}

function migrateJob(
  c: Cluster,
  p: Proj
): { completion: string; succeeded: number; failed: number } {
  const j = kubectlJson<any>(c, ['-n', p.ns, 'get', 'job', `${p.name}-migrate`]);
  return {
    completion: j.status.completionTime as string,
    succeeded: j.status.succeeded ?? 0,
    failed: j.status.failed ?? 0,
  };
}

/** Number of requests an api pod has served, counted from its debug log. */
function apiRequests(c: Cluster, p: Proj, pod: string): number {
  return (stripAnsi(podLogs(c, p.ns, pod)).match(/\[Moro:AuthAdapter\] Request path/g) ?? [])
    .length;
}

function allLogs(c: Cluster, p: Proj, comp: string): string {
  return pods(c, p.ns, sel(p, comp))
    .map(x => stripAnsi(podLogs(c, p.ns, x.name)))
    .join('\n');
}

// ---------------------------------------------------------------------------------------------
// The product flows, over HTTP through the ingress

interface Session {
  client: Client;
  email: string;
}

/** The ingress controller learns a new route a moment after the Ingress object exists. */
async function waitRoute(client: Client): Promise<void> {
  await until('the ingress to route /api/health to the api', 60_000, async () => {
    const r = await client.get('/api/health');
    return r.status === 200 ? true : undefined;
  });
}

async function signUp(c: Cluster, p: Proj, email: string, name: string): Promise<Session> {
  const client = new Client(c.ingressPort, p.host);
  const r = await client.post('/api/auth/sign-up/email', {
    email,
    password: 'correct-horse-12',
    name,
  });
  check(r.status === 200, `sign-up of ${email}: ${r.status} ${r.text.slice(0, 300)}`);
  const s = await client.get('/api/auth/get-session');
  check(
    s.status === 200 && s.json?.user?.email === email,
    `session of ${email}: ${s.status} ${s.text.slice(0, 300)}`
  );
  return { client, email };
}

async function createOrg(s: Session, name: string): Promise<string> {
  const r = await s.client.post('/api/tenancy/orgs', { name });
  check(
    r.status === 200 && r.json?.success === true,
    `create org: ${r.status} ${r.text.slice(0, 300)}`
  );
  return r.json.data.id as string;
}

async function invite(s: Session, orgId: string, email: string): Promise<string> {
  const r = await s.client.post(`/api/tenancy/orgs/${orgId}/invites`, { email, role: 'member' });
  check(
    r.status === 200 && r.json?.success === true,
    `invite ${email}: ${r.status} ${r.text.slice(0, 300)}`
  );
  return r.json.data.id as string;
}

/** The accept link the worker logged for an invite (there is no mailer module). */
async function inviteLink(c: Cluster, p: Proj, email: string): Promise<string> {
  return until(`the worker to log the invite link for ${email}`, 60_000, () => {
    const m = allLogs(c, p, 'worker').match(
      new RegExp(`Invite for ${email.replace(/[.+]/g, '\\$&')} to join [^\\n]*?: (http\\S+)`)
    );
    return m?.[1];
  });
}

async function members(s: Session, orgId: string): Promise<string[]> {
  const r = await s.client.get(`/api/tenancy/orgs/${orgId}/members`);
  check(
    r.status === 200 && r.json?.success === true,
    `members: ${r.status} ${r.text.slice(0, 300)}`
  );
  return (r.json.data as { email: string | null }[]).map(m => m.email ?? '').sort();
}

/** sign up, organisation, invite, worker log, second user, accept, members. */
async function tenancyFlow(c: Cluster, p: Proj, tag: string) {
  const owner = await signUp(c, p, `owner-${tag}@example.test`, 'Owner');
  const orgId = await createOrg(owner, `Org ${tag}`);
  const guestEmail = `guest-${tag}@example.test`;
  await invite(owner, orgId, guestEmail);
  const link = await inviteLink(c, p, guestEmail);
  const url = new URL(link);
  check(url.origin === `http://${p.host}`, `invite link ${link} is not on ${p.host} (APP_URL)`);
  const token = url.searchParams.get('token');
  check(token, `invite link ${link} carries no token`);
  const guest = await signUp(c, p, guestEmail, 'Guest');
  const acc = await guest.client.post('/api/tenancy/invites/accept', { token });
  check(
    acc.status === 200 && acc.json?.success === true,
    `accept: ${acc.status} ${acc.text.slice(0, 300)}`
  );
  const list = await members(owner, orgId);
  check(
    list.includes(owner.email) && list.includes(guestEmail),
    `members of the organisation: ${JSON.stringify(list)}, expected ${owner.email} and ${guestEmail}`
  );
  return { owner, guest, orgId, members: list };
}

async function readFlow(s: Session, orgId: string, expect: string[]): Promise<void> {
  const session = await s.client.get('/api/auth/get-session');
  check(
    session.json?.user?.email === s.email,
    `session: ${session.status} ${session.text.slice(0, 200)}`
  );
  const orgs = await s.client.get('/api/tenancy/orgs');
  check(
    orgs.status === 200 && (orgs.json.data as { id: string }[]).some(o => o.id === orgId),
    `organisations: ${orgs.status} ${orgs.text.slice(0, 200)}`
  );
  const list = await members(s, orgId);
  for (const e of expect) check(list.includes(e), `members ${JSON.stringify(list)} lack ${e}`);
}

// ---------------------------------------------------------------------------------------------
// Load

interface LoadStats {
  total: number;
  failures: { when: string; what: string }[];
}

function startLoad(c: Cluster, p: Proj, session: Session, concurrency: number) {
  const stats: LoadStats = { total: 0, failures: [] };
  let running = true;
  const t0 = Date.now();
  // The auth routes carry a per-client rate limit by design, so the load reads the product's own
  // routes: a session-checked read, the health routes the probes use, and a public read.
  const paths = ['/api/health/ready', '/api/tenancy/orgs', '/api/health', '/api/tenancy/current'];
  const loops = Array.from({ length: concurrency }, async (_, i) => {
    let n = i;
    while (running) {
      const path = paths[n++ % paths.length];
      try {
        const r = await session.client.get(path);
        stats.total++;
        if (r.status !== 200) {
          stats.failures.push({
            when: `+${sec(Date.now() - t0)}`,
            what: `GET ${path} -> ${r.status} ${r.text.slice(0, 120)}`,
          });
        }
      } catch (err) {
        stats.total++;
        stats.failures.push({
          when: `+${sec(Date.now() - t0)}`,
          what: `GET ${path} -> ${(err as Error).message}`,
        });
      }
      await sleep(5);
    }
  });
  return {
    stats,
    async stop(): Promise<LoadStats> {
      running = false;
      await Promise.all(loops);
      return stats;
    },
  };
}

/** An async kubectl, for use while a load runs (the sync one would stop the event loop). */
function kubectlAsync(c: Cluster, args: string[]): Promise<{ code: number; out: string }> {
  assertKubeconfig(c.kubeconfig, c.apiPort);
  return new Promise(resolveRun => {
    const child = temp.track(
      spawn('kubectl', ['--kubeconfig', c.kubeconfig, ...args], {
        env: { ...process.env, KUBECONFIG: c.kubeconfig },
      })
    );
    let out = '';
    child.stdout.on('data', d => (out += d));
    child.stderr.on('data', d => (out += d));
    child.on('close', code => resolveRun({ code: code ?? 1, out }));
  });
}

/** Follows a pod's log into memory until the pod is gone. */
function followLogs(c: Cluster, ns: string, pod: string): { text: () => string; stop: () => void } {
  assertKubeconfig(c.kubeconfig, c.apiPort);
  const child = temp.track(
    spawn('kubectl', ['--kubeconfig', c.kubeconfig, '-n', ns, 'logs', '-f', '--tail=-1', pod], {
      env: { ...process.env, KUBECONFIG: c.kubeconfig },
    })
  );
  let out = '';
  child.stdout.on('data', d => (out += d));
  return { text: () => stripAnsi(out), stop: () => child.kill() };
}

/** Rows of the queue by status for a job name, read in the database pod. */
function queueCounts(c: Cluster, p: Proj, job: string): Record<string, number> {
  const svc = p.dialect === 'postgres' ? 'postgres' : 'mysql';
  const sql = `select status, count(*) from queue_db_jobs where name = '${job}' group by status`;
  const args =
    p.dialect === 'postgres'
      ? ['psql', '-U', 'app', '-d', 'app', '-tA', '-F', ',', '-c', sql]
      : ['mysql', '-uroot', '-papp', 'app', '-N', '-B', '-e', sql];
  const out = kubectl(c, ['-n', p.ns, 'exec', `deploy/${p.name}-${svc}`, '--', ...args]);
  const counts: Record<string, number> = {};
  for (const line of out.split('\n').filter(Boolean)) {
    const [status, n] = line.split(/[,\t]/);
    counts[status] = Number(n);
  }
  return counts;
}

// ---------------------------------------------------------------------------------------------

async function main(): Promise<number> {
  const t0 = Date.now();
  const root = temp.dir('work');
  await mkdir(root, { recursive: true });
  console.log(`Working in ${root}`);
  const notes: string[] = [];
  let cluster: Cluster | undefined;
  const imageRefs: string[] = [];
  const projects: Proj[] = [];
  const sizes: Record<string, { server: number; web: number }> = {};

  // Runs on success, failure and SIGINT/SIGTERM: databases, the cluster container and its images.
  temp.onCleanup(async () => {
    for (const p of projects) await dropGenDb(p);
    if (cluster) removeCluster(cluster);
    for (const ref of imageRefs) exec('docker', ['rmi', ref]);
  });

  const finish = async (): Promise<void> => {
    if (keep && cluster) {
      for (const p of projects) await dropGenDb(p);
      temp.retain();
      console.log('\nCluster kept for inspection:');
      console.log(`  kubectl --kubeconfig ${cluster.kubeconfig} get pods -A`);
      console.log(`  helm --kubeconfig ${cluster.kubeconfig} list -A`);
      console.log(
        `  ingress: http://127.0.0.1:${cluster.ingressPort} (send a Host header: proja.test, projb.test)`
      );
      console.log('To remove it:');
      console.log(`  docker rm -f -v ${cluster.container} && rm -rf ${temp.root}`);
      return;
    }
    await temp.finish(outcomes.some(o => !o.ok));
  };

  try {
    // Cluster -----------------------------------------------------------------------------------
    const upOk = await step('0', 'start a disposable k3s cluster', async () => {
      const start = Date.now();
      cluster = await startCluster(temp.dir('cluster'));
      // The one kubeconfig this run may use must name this machine and the port we published.
      assertKubeconfig(cluster.kubeconfig, cluster.apiPort);
      await waitClusterReady(cluster);
      return `${cluster.container}, api 127.0.0.1:${cluster.apiPort}, ingress 127.0.0.1:${cluster.ingressPort}, ready in ${sec(Date.now() - start)}`;
    });
    if (!upOk || !cluster) return 1;
    const c = cluster;

    const { registry, notes: regNotes } = await buildProjectRegistry(root);
    notes.push(...regNotes);

    // Project A ---------------------------------------------------------------------------------
    const A: Proj = {
      name: 'proja',
      pm: 'pnpm',
      dialect: 'postgres',
      root: join(root, 'proja'),
      ns: 'proja',
      host: 'proja.test',
      genDb: `k3s_gen_a_${RUN}`,
      values: {},
      valuesFile: join(root, 'values-a.json'),
      tag: 'v1',
    };
    projects.push(A);
    A.values = {
      images: { server: { tag: 'v1' }, web: { tag: 'v1' } },
      host: A.host,
      logLevel: 'debug',
      ingress: { className: 'traefik' },
      api: { replicas: 2 },
      web: { replicas: 2 },
      worker: { replicas: 1 },
      // A short lease, so a job claimed by a killed worker is picked up again quickly.
      config: { QUEUE_DB_LEASE_MS: '10000' },
      backingServices: { enabled: true },
      secrets: { AUTH_SECRET: secretFor() },
    };

    let a1 = await step('1', 'project A: create, build both images, helm install', async () => {
      const t = Date.now();
      await createProject({
        name: A.name,
        database: 'postgres',
        packageManager: 'pnpm',
        registry,
        modules: ['auth', 'tenancy'],
        link: true,
        linkMoro: MORO,
        linkClient: CLIENT,
        cwd: root,
      });
      const created = Date.now() - t;
      check(existsSync(join(A.root, 'deploy/values.yaml')), 'create wrote no deploy/values.yaml');
      check(
        existsSync(join(A.root, 'deploy/helm/Chart.yaml')),
        'create wrote no deploy/helm chart'
      );
      // The first migration is generated the way a developer does it, against a scratch database.
      await prepareGenDb(A);
      stacksOk(['migrate'], A.root);
      const g = stacks(['gen', '--check'], A.root);
      check(g.code === 0, `gen --check after create:\n${g.out}${g.err}`);
      const b = Date.now();
      sizes.A = buildAndLoad(c, A, 'v1');
      imageRefs.push('proja-server:v1', 'proja-web:v1');
      loadImage(c, 'postgres:17');
      const built = Date.now() - b;
      await writeValues(A);
      const h = Date.now();
      helmInstall(c, A, true);
      return `create ${sec(created)}, images ${sec(built)} (server ${mb(sizes.A.server)}, web ${mb(sizes.A.web)}), helm install ${sec(Date.now() - h)}`;
    });

    // 2 -----------------------------------------------------------------------------------------
    let a2 = false;
    if (!a1) skip('2', 'migrate before api, pods ready, routing', 'step 1 failed');
    else {
      a2 = await step(
        '2',
        'migrate Job before the api, pods ready, routing, config split',
        async () => {
          const job = migrateJob(c, A);
          check(job.succeeded === 1 && job.failed === 0, `migrate Job: ${JSON.stringify(job)}`);
          const apis = await waitDeploy(c, A, 'api', 2);
          await waitDeploy(c, A, 'web', 2);
          const worker = await waitDeploy(c, A, 'worker', 1);
          check(worker.length === 1, 'expected one worker');
          for (const pod of apis) {
            check(
              pod.readyAt && pod.readyAt >= job.completion,
              `api pod ${pod.name} was ready at ${pod.readyAt}, before the migrate Job completed at ${job.completion}`
            );
          }
          const client = new Client(c.ingressPort, A.host);
          const health = await client.get('/api/health');
          check(
            health.status === 200 && health.json?.status === 'ok',
            `GET /api/health: ${health.status} ${health.text}`
          );
          check(
            !health.headers['x-powered-by'],
            'GET /api/health was answered by Next.js, not the api'
          );
          const root = await client.get('/');
          check(
            root.status >= 300 && root.status < 400,
            `GET / returned ${root.status}, expected a redirect`
          );
          check(
            String(root.headers.location).startsWith('/login'),
            `GET / redirects to ${String(root.headers.location)}, expected /login`
          );
          check(
            /next/i.test(String(root.headers['x-powered-by'])),
            'GET / was not answered by the web app'
          );

          // Secrets reach pods through a Secret, everything else through a ConfigMap.
          const secret = kubectlJson<any>(c, ['-n', A.ns, 'get', 'secret', `${A.name}-secret`]);
          const cm = kubectlJson<any>(c, ['-n', A.ns, 'get', 'configmap', `${A.name}-env`]);
          for (const key of ['AUTH_SECRET', 'DATABASE_URL']) {
            check(key in secret.data, `Secret lacks ${key}`);
            check(!(key in cm.data), `ConfigMap holds the secret key ${key}`);
          }
          check(cm.data.APP_URL === `http://${A.host}`, `APP_URL is ${cm.data.APP_URL}`);
          check(cm.data.TENANCY_INVITE_TTL_HOURS === '72', 'ConfigMap lacks the module default');
          const d = deploy(c, A, 'api');
          const ctr = d.spec.template.spec.containers[0];
          check(ctr.readinessProbe.httpGet.path === '/health/ready', 'api readiness probe path');
          check(ctr.livenessProbe.httpGet.path === '/health', 'api liveness probe path');
          check(
            ctr.env.some((e: any) => e.name === 'TRUST_PROXY' && e.value === '1'),
            'api TRUST_PROXY'
          );
          check(
            d.spec.template.spec.terminationGracePeriodSeconds === 40,
            'grace period is not delay + drain + 5'
          );
          check(ctr.lifecycle.preStop.exec.command[0] === 'sleep', 'api has no preStop delay');
          const w = deploy(c, A, 'worker').spec.template.spec.containers[0];
          check(
            w.readinessProbe.httpGet.port === 'http' && w.ports[0].containerPort === 3001,
            'worker health port'
          );
          return `migrate completed ${job.completion}, api ready after, 2 api + 2 web + 1 worker`;
        }
      );
    }

    // 3 -----------------------------------------------------------------------------------------
    let flowA: Awaited<ReturnType<typeof tenancyFlow>> | undefined;
    if (!a2) skip('3', 'sign up, organisation, invite, accept, members', 'step 2 failed');
    else {
      await step('3', 'sign up, organisation, invite via the worker, accept, members', async () => {
        const before = pods(c, A.ns, sel(A, 'api')).map(x => apiRequests(c, A, x.name));
        flowA = await tenancyFlow(c, A, `a${RUN}`);
        // Spread: plain reads, each on a new connection, so the ingress balances them.
        for (let i = 0; i < 40; i++) await flowA.owner.client.get('/api/tenancy/orgs');
        const after = pods(c, A.ns, sel(A, 'api')).map(x => apiRequests(c, A, x.name));
        const served = after.map((n, i) => n - (before[i] ?? 0));
        check(
          served.length === 2 && served.every(n => n >= 10),
          `requests served per api pod: ${JSON.stringify(served)}; expected both replicas to serve traffic`
        );
        return `members ${flowA.members.join(', ')}; requests per api pod ${served.join('/')}`;
      });
    }

    // 4 -----------------------------------------------------------------------------------------
    if (!flowA) skip('4', 'scale api to 3 and web to 1 independently', 'step 3 failed');
    else {
      const fa = flowA;
      await step('4', 'scale api to 3 and web to 1 independently', async () => {
        const worker0 = pods(c, A.ns, sel(A, 'worker'));
        const api0 = pods(c, A.ns, sel(A, 'api'));
        const web0 = pods(c, A.ns, sel(A, 'web'));
        const pg0 = pods(c, A.ns, sel(A, 'postgres'));
        A.values.api.replicas = 3;
        A.values.web.replicas = 1;
        await writeValues(A);
        helmInstall(c, A, false);
        const api1 = await waitDeploy(c, A, 'api', 3);
        const web1 = await waitDeploy(c, A, 'web', 1);
        const worker1 = await waitDeploy(c, A, 'worker', 1);
        const ids = (l: PodInfo[]): string =>
          l
            .map(x => x.uid)
            .sort()
            .join();
        check(
          ids(worker1) === ids(worker0),
          'the worker pod was replaced by an upgrade that did not touch it'
        );
        check(
          pods(c, A.ns, sel(A, 'postgres'))
            .map(x => x.uid)
            .join() === pg0.map(x => x.uid).join(),
          'the backing database pod was replaced'
        );
        check(
          api0.every(o => api1.some(n => n.uid === o.uid && n.restarts === 0)),
          'an existing api pod was replaced while scaling api'
        );
        check(
          web1.every(n => web0.some(o => o.uid === n.uid)),
          'the remaining web pod is new: scaling web restarted it'
        );
        await readFlow(fa.owner, fa.orgId, fa.members);
        return `api ${api0.length}->${api1.length}, web ${web0.length}->${web1.length}, worker and database untouched`;
      });
    }

    // 5 -----------------------------------------------------------------------------------------
    if (!flowA) skip('5', 'rolling restart of the api under load', 'step 3 failed');
    else {
      const fa = flowA;
      await step('5', 'rolling restart of the api under load: zero failed requests', async () => {
        const before = pods(c, A.ns, sel(A, 'api')).map(x => x.uid);
        const load = startLoad(c, A, fa.owner, 8);
        await sleep(3000);
        const restart = await kubectlAsync(c, [
          '-n',
          A.ns,
          'rollout',
          'restart',
          `deploy/${A.name}-api`,
        ]);
        check(restart.code === 0, `rollout restart: ${restart.out}`);
        const status = await kubectlAsync(c, [
          '-n',
          A.ns,
          'rollout',
          'status',
          `deploy/${A.name}-api`,
          '--timeout=300s',
        ]);
        // The load goes on until the old pods are gone too: they are the ones that drain.
        await until('the old api pods to be gone', 120_000, async () => {
          const r = await kubectlAsync(c, [
            '-n',
            A.ns,
            'get',
            'pods',
            '-l',
            sel(A, 'api'),
            '-o',
            'json',
          ]);
          const uids = (JSON.parse(r.out).items as any[]).map(x => x.metadata.uid as string);
          return uids.some(u => before.includes(u)) ? undefined : true;
        });
        await sleep(3000);
        const stats = await load.stop();
        check(status.code === 0, `rollout status: ${status.out}`);
        check(stats.total >= 500, `only ${stats.total} requests were sent during the restart`);
        check(
          stats.failures.length === 0,
          `${stats.failures.length} of ${stats.total} requests failed during the rolling restart:\n${stats.failures
            .slice(0, 12)
            .map(f => `${f.when} ${f.what}`)
            .join('\n')}`
        );
        await waitDeploy(c, A, 'api', 3, { orMore: true });
        return `${stats.total} requests, 0 failed`;
      });
    }

    // 6 -----------------------------------------------------------------------------------------
    if (!flowA) skip('6', 'kill the worker during an invite burst', 'step 3 failed');
    else {
      const fa = flowA;
      await step(
        '6',
        'kill the worker during an invite burst: each job processed exactly once',
        async () => {
          const N = 40;
          const emails = Array.from({ length: N }, (_, i) => `burst-${RUN}-${i}@example.test`);
          const [w0] = pods(c, A.ns, sel(A, 'worker'));
          const streams = [followLogs(c, A.ns, w0.name)];
          const before = queueCounts(c, A, 'tenancy.send-invite');
          let created = 0;
          let killed: Promise<unknown> | undefined;
          const queue = [...emails];
          const workers = Array.from({ length: 10 }, async () => {
            for (let e = queue.shift(); e; e = queue.shift()) {
              await invite(fa.owner, fa.orgId, e);
              created++;
              // Once a good part of the burst is queued, kill the worker the hard way.
              if (created === 16 && !killed) {
                killed = kubectlAsync(c, [
                  '-n',
                  A.ns,
                  'delete',
                  'pod',
                  w0.name,
                  '--grace-period=0',
                  '--force',
                ]);
              }
            }
          });
          await Promise.all(workers);
          check(killed, 'the burst finished before the worker could be killed');
          await killed;
          // The replacement pod: wait for it, and follow its log too.
          const w1 = await until('the replacement worker pod', 120_000, () => {
            const l = pods(c, A.ns, sel(A, 'worker')).filter(
              x => x.uid !== w0.uid && !x.deleting && x.ready
            );
            return l[0];
          });
          streams.push(followLogs(c, A.ns, w1.name));
          const seen = (): Map<string, number> => {
            const text = streams.map(s => s.text()).join('\n');
            const m = new Map<string, number>();
            for (const e of emails)
              m.set(
                e,
                (
                  text.match(new RegExp(`Invite for ${e.replace(/[.+]/g, '\\$&')} to join`, 'g')) ??
                  []
                ).length
              );
            return m;
          };
          await until(
            'every invite job to be processed',
            180_000,
            () => ([...seen().values()].every(n => n >= 1) ? true : undefined),
            2000
          );
          await sleep(8000); // a duplicate delivery would show within a lease or two
          const counts = seen();
          const missing = emails.filter(e => counts.get(e) === 0);
          const dup = emails.filter(e => (counts.get(e) ?? 0) > 1);
          for (const s of streams) s.stop();
          check(missing.length === 0, `invites never processed: ${missing.join(', ')}`);
          check(
            dup.length === 0,
            `invites processed more than once: ${dup.map(e => `${e} x${counts.get(e)}`).join(', ')}`
          );
          const after = queueCounts(c, A, 'tenancy.send-invite');
          const done =
            (after.done ?? after.completed ?? 0) - (before.done ?? before.completed ?? 0);
          check(
            Object.entries(after).every(
              ([status, n]) =>
                status === 'done' || status === 'completed' || n === (before[status] ?? 0)
            ),
            `queue rows not done after the burst: ${JSON.stringify(after)} (before ${JSON.stringify(before)})`
          );
          check(
            done === N,
            `${done} send-invite jobs finished in the database, expected ${N}: ${JSON.stringify(after)}`
          );
          return `${N} invites, worker killed after ${created >= 16 ? 16 : created} were queued, each logged once, ${done} rows done`;
        }
      );
    }

    // 7 -----------------------------------------------------------------------------------------
    if (!flowA) skip('7', 'new image with a migration', 'step 3 failed');
    else {
      const fa = flowA;
      await step(
        '7',
        'upgrade to a new image tag with a new migration (billing module)',
        async () => {
          const jobBefore = migrateJob(c, A);
          stacksOk(['add', 'billing'], A.root);
          // Generate the new migration the way a developer does, against the scratch database that
          // already holds the first one.
          const m = stacksOk(['migrate'], A.root);
          check(
            /Generated migration/.test(m),
            `migrate generated nothing after adding billing:\n${m}`
          );
          check(existsSync(join(A.root, 'deploy/helm/templates/api.yaml')), 'gen lost the chart');
          const g = stacks(['gen', '--check'], A.root);
          check(g.code === 0, `gen --check after add:\n${g.out}${g.err}`);
          A.tag = 'v2';
          sizes.A2 = buildAndLoad(c, A, 'v2');
          imageRefs.push('proja-server:v2', 'proja-web:v2');
          A.values.images.server.tag = 'v2';
          A.values.images.web.tag = 'v2';
          await writeValues(A);
          const oldApi = pods(c, A.ns, sel(A, 'api')).map(x => x.uid);
          helmInstall(c, A, false);
          // The autoscaler may still hold pods added by the earlier load: 3 is the floor.
          const apis = await waitDeploy(c, A, 'api', 3, { orMore: true });
          await waitDeploy(c, A, 'web', 1, { orMore: true });
          await waitDeploy(c, A, 'worker', 1);
          const job = migrateJob(c, A);
          check(job.succeeded === 1 && job.failed === 0, `migrate Job: ${JSON.stringify(job)}`);
          check(
            job.completion > jobBefore.completion,
            'the migrate Job did not run again for the upgrade'
          );
          for (const pod of apis) {
            check(!oldApi.includes(pod.uid), `api pod ${pod.name} predates the upgrade`);
            check(
              pod.readyAt && pod.readyAt >= job.completion,
              `new api pod ${pod.name} was ready at ${pod.readyAt}, before the migrate Job completed at ${job.completion}`
            );
          }
          // A pod of the old image keeps answering for a few seconds while it shuts down, and it
          // has no billing routes. A route only the new image has is asked for once they are gone.
          await until('the api pods of the old image to be gone', 120_000, () =>
            pods(c, A.ns, sel(A, 'api')).some(x => x.deleting) ? undefined : true
          );
          const client = new Client(c.ingressPort, A.host);
          const plans = await client.get('/api/billing/plans');
          check(
            plans.status === 200 && plans.json?.success === true,
            `GET /api/billing/plans: ${plans.status} ${plans.text.slice(0, 200)}`
          );
          const tables = kubectl(c, [
            '-n',
            A.ns,
            'exec',
            `deploy/${A.name}-postgres`,
            '--',
            'psql',
            '-U',
            'app',
            '-d',
            'app',
            '-tA',
            '-c',
            "select count(*) from information_schema.tables where table_name like 'billing%'",
          ]).trim();
          check(Number(tables) > 0, 'no billing tables in the cluster database after the upgrade');
          // The data from before survives, and the flows still pass.
          await readFlow(fa.owner, fa.orgId, fa.members);
          const again = await tenancyFlow(c, A, `a2${RUN}`);
          return `v2 images ${mb(sizes.A2.server)}/${mb(sizes.A2.web)}, migrate completed ${job.completion} before the new pods, ${tables} billing tables, flows pass (${again.members.length} members)`;
        }
      );
    }

    // Project B ---------------------------------------------------------------------------------
    const B: Proj = {
      name: 'projb',
      pm: 'npm',
      dialect: 'mysql',
      root: join(root, 'projb'),
      ns: 'projb',
      host: 'projb.test',
      genDb: `k3s_gen_b_${RUN}`,
      values: {},
      valuesFile: join(root, 'values-b.json'),
      tag: 'v1',
    };
    projects.push(B);
    B.values = {
      images: { server: { tag: 'v1' }, web: { tag: 'v1' } },
      host: B.host,
      logLevel: 'debug',
      ingress: { className: 'traefik' },
      api: { replicas: 1 },
      web: { replicas: 1 },
      worker: { replicas: 1 },
      backingServices: { enabled: true },
      secrets: { AUTH_SECRET: secretFor() },
    };
    const b8 = await step(
      '8',
      'project B: npm + MySQL, add tenancy by path, build, install, flow',
      async () => {
        const t = Date.now();
        await createProject({
          name: B.name,
          database: 'mysql',
          packageManager: 'npm',
          registry,
          modules: ['auth'],
          link: true,
          linkMoro: MORO,
          linkClient: CLIENT,
          cwd: root,
        });
        // Tenancy comes from project A's folder, not from the registry.
        const tenancyDir = join(A.root, 'modules/tenancy');
        check(existsSync(join(tenancyDir, 'module.json')), `${tenancyDir} does not exist`);
        const added = stacksOk(['add', tenancyDir], B.root);
        check(/tenancy/.test(added), `add by path:\n${added}`);
        const lock = JSON.parse(readFileSync(join(B.root, 'moro.lock.json'), 'utf8'));
        check(
          lock.modules.tenancy?.source?.type === 'path',
          `tenancy source: ${JSON.stringify(lock.modules.tenancy?.source)}`
        );
        await prepareGenDb(B);
        stacksOk(['migrate'], B.root);
        const g = stacks(['gen', '--check'], B.root);
        check(g.code === 0, `gen --check:\n${g.out}${g.err}`);
        sizes.B = buildAndLoad(c, B, 'v1');
        imageRefs.push('projb-server:v1', 'projb-web:v1');
        loadImage(c, 'mysql:8.4');
        await writeValues(B);
        helmInstall(c, B, true);
        let flow: Awaited<ReturnType<typeof tenancyFlow>>;
        try {
          await waitDeploy(c, B, 'api', 1);
          await waitDeploy(c, B, 'web', 1);
          await waitDeploy(c, B, 'worker', 1);
          const job = migrateJob(c, B);
          check(job.succeeded === 1, `migrate Job: ${JSON.stringify(job)}`);
          const client = new Client(c.ingressPort, B.host);
          // The ingress controller learns the route a moment after the Ingress object exists.
          await waitRoute(client);
          const health = await client.get('/api/health');
          check(
            health.status === 200,
            `GET /api/health: ${health.status} ${health.text.slice(0, 500)}`
          );
          flow = await tenancyFlow(c, B, `b${RUN}`);
        } catch (err) {
          diagnose(c, B.ns);
          for (const comp of ['api', 'worker', 'web']) {
            for (const x of pods(c, B.ns, sel(B, comp))) {
              console.log(
                `--- ${comp} logs ${x.name} ---\n${stripAnsi(podLogs(c, B.ns, x.name, ['--tail=150']))}`
              );
            }
          }
          throw err;
        }
        return `${sec(Date.now() - t)} (images server ${mb(sizes.B.server)}, web ${mb(sizes.B.web)}); members ${flow.members.join(', ')}`;
      }
    );

    // 9 -----------------------------------------------------------------------------------------
    await step(
      '9',
      'uninstall both releases, nothing left running, remove the cluster',
      async () => {
        const out: string[] = [];
        for (const p of projects) {
          const r = helmTry(c, [
            'uninstall',
            p.name,
            '--namespace',
            p.ns,
            '--wait',
            '--timeout',
            '5m',
          ]);
          if (r.code !== 0) {
            // A release that never installed has nothing to uninstall.
            if (p === B && !b8 && /not found/.test(r.err)) continue;
            throw new CheckFailure(`helm uninstall ${p.name}: ${r.out}${r.err}`);
          }
          // Finished hook pods (the migrate Job's) stay for their logs; nothing may still run, and
          // the pods that were serving get their grace period to leave.
          await until(
            `the pods of ${p.name} to be gone after uninstall`,
            180_000,
            () => {
              const left = pods(c, p.ns, `app.kubernetes.io/instance=${p.name}`).filter(
                x => !/-(postgres|mysql)-/.test(x.name) && x.phase !== 'Succeeded'
              );
              return left.length === 0 ? true : undefined;
            },
            2000
          );
          // The backing services are pre-install hooks (the migrate hook needs them first), which
          // Helm does not delete on uninstall. They go with the namespace.
          const hooks = kubectl(c, ['-n', p.ns, 'get', 'pods', '--no-headers']).trim();
          kubectl(c, ['delete', 'namespace', p.ns, '--wait=true', '--timeout=180s']);
          out.push(`${p.name}${hooks ? ' (backing pod removed with its namespace)' : ''}`);
        }
        const remaining = kubectl(c, ['get', 'pods', '-A', '--no-headers'])
          .split('\n')
          .filter(l => l && !/^kube-system\s/.test(l));
        check(
          remaining.length === 0,
          `pods outside kube-system after uninstall:\n${remaining.join('\n')}`
        );
        // k3s's own add-ons (traefik, traefik-crd) are Helm releases in kube-system.
        const rel = (
          JSON.parse(helm(c, ['list', '-A', '-o', 'json'])) as { name: string; namespace: string }[]
        )
          .filter(r => r.namespace !== 'kube-system')
          .map(r => `${r.namespace}/${r.name}`)
          .join(', ');
        check(rel === '', `releases remain: ${rel}`);
        return `released ${out.join(', ')}`;
      }
    );
  } finally {
    const failed = outcomes.some(o => !o.ok);
    console.log('\nSummary');
    for (const o of outcomes) {
      console.log(
        `  ${o.ok ? 'ok  ' : o.detail.startsWith('skipped') ? 'skip' : 'FAIL'} ${o.id.padEnd(2)} ${o.name.padEnd(86)} ${sec(o.ms).padStart(8)}`
      );
    }
    for (const n of notes) console.log(`  note: ${n}`);
    console.log(`Total ${sec(Date.now() - t0)}`);
    if (failed && cluster && !keep) {
      console.log('A step failed. Run with --keep to leave the cluster up for inspection.');
    }
    await finish();
  }
  return outcomes.every(o => o.ok) ? 0 : 1;
}

function mb(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

main().then(
  code => process.exit(code),
  err => {
    console.error(err);
    process.exit(1);
  }
);

void cp;
void mkdir;
void REPO;
void kubectlTry;
