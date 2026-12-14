// What the single-project browser proofs (web-uploads, web-api-docs) share: create a project from
// the bundled registry with the real `auth` module on SQLite, build and start it, drive Chromium.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { createProject } from '../../../src/cli/index.js';
import {
  CLIENT,
  MORO,
  bin,
  check,
  cliOk,
  databaseEnv,
  killGroup,
  resetDatabase,
  setEnv,
  sleep,
  start,
  useSqliteFile,
  waitFor,
  type Pm,
  type Running,
} from '../cli-project/lib.js';

export interface Proof {
  root: string;
  apiDir: string;
  webDir: string;
  api: string;
  web: string;
  browser: Browser;
  running: Running[];
  /** Console errors, page errors and failing responses seen by every page made with `newPage`. */
  problems: string[];
  newPage(label: string, expected?: (status: number, url: string) => boolean): Promise<Page>;
  stop(): Promise<void>;
}

export const norm = (s: string): string => s.replace(/[\s  ]+/g, ' ').trim();

/** Creates, migrates, builds and starts a project with `modules` (plus its providers). */
export async function startProject(options: {
  name: string;
  modules: string[];
  pm: Pm;
  parent: string;
  basePort: number;
  env?: Record<string, string>;
  log: (line: string) => void;
}): Promise<Proof> {
  const { name, modules, pm, parent, basePort } = options;
  const ports = { api: basePort, health: basePort + 1, worker: basePort + 2, web: basePort + 3 };
  const api = `http://127.0.0.1:${ports.api}`;
  const web = `http://127.0.0.1:${ports.web}`;
  const result = await createProject({
    name,
    database: 'sqlite',
    packageManager: pm,
    registry: 'bundled',
    modules,
    link: true,
    linkMoro: MORO,
    linkClient: CLIENT,
    cwd: parent,
  });
  const root = result.root;
  const apiDir = join(root, 'apps/api');
  const webDir = join(root, 'apps/web');
  options.log(`created ${root}`);
  const db = `ws_${name}`;
  useSqliteFile(db, join(root, 'data/app.db'));
  await resetDatabase('sqlite', db);
  await setEnv(root, {
    ...databaseEnv('sqlite', db),
    PORT: String(ports.api),
    HEALTH_PORT: String(ports.health),
    API_INTERNAL_URL: api,
    APP_URL: web,
    AUTH_REQUIRE_EMAIL_VERIFICATION: 'false',
    AUTH_RATE_LIMIT_MAX: '1000',
    AUTH_SENSITIVE_RATE_LIMIT_MAX: '1000',
    ...options.env,
  });
  cliOk(['migrate'], root);
  options.log('migrated');
  try {
    execFileSync(bin(root, 'apps/web', 'next'), ['build'], {
      cwd: webDir,
      encoding: 'utf8',
      stdio: 'pipe',
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, API_INTERNAL_URL: api, NEXT_TELEMETRY_DISABLED: '1' },
    });
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    throw new Error(`next build failed\n${e.stdout ?? ''}\n${e.stderr ?? ''}`);
  }
  options.log('built');
  const running: Running[] = [];
  const tsx = bin(root, 'apps/api', 'tsx');
  const apiProc = start(tsx, ['--env-file=../../.env', 'src/api.ts'], apiDir, {
    PORT: String(ports.api),
    HEALTH_PORT: String(ports.health),
  });
  running.push(apiProc);
  const worker = start(tsx, ['--env-file=../../.env', 'src/worker.ts'], apiDir, {
    PORT: String(ports.api),
    HEALTH_PORT: String(ports.worker),
  });
  running.push(worker);
  await waitFor(`${api}/health/ready`, apiProc, 'api');
  await waitFor(`http://127.0.0.1:${ports.worker}/health`, worker, 'worker');
  const webProc = start(pm, ['run', 'start'], webDir, {
    API_INTERNAL_URL: api,
    NEXT_TELEMETRY_DISABLED: '1',
    WEB_PORT: String(ports.web),
    WEB_HOST: '127.0.0.1',
  });
  running.push(webProc);
  await waitFor(`${web}/health`, webProc, 'web');
  const browser = await chromium.launch({ headless: true });
  options.log('started');

  const problems: string[] = [];
  const proof: Proof = {
    root,
    apiDir,
    webDir,
    api,
    web,
    browser,
    running,
    problems,
    async newPage(label, expected = () => false) {
      const ctx = await browser.newContext({
        baseURL: web,
        viewport: { width: 1200, height: 900 },
        acceptDownloads: true,
      });
      const page = await ctx.newPage();
      page.on('pageerror', e => problems.push(`[${label}] uncaught: ${e.message}`));
      page.on('response', res => {
        if (res.status() >= 400 && !expected(res.status(), res.url())) {
          problems.push(`[${label}] http ${res.status()} ${res.request().method()} ${res.url()}`);
        }
      });
      page.on('console', msg => {
        if (msg.type() !== 'error' && msg.type() !== 'warning') return;
        const url = msg.location().url;
        // The browser reports every refused request as "Failed to load resource": the response
        // handler above already judged it.
        if (/Failed to load resource/.test(msg.text())) return;
        problems.push(`[${label}] console.${msg.type()}: ${msg.text()} (${url || 'no url'})`);
      });
      return page;
    },
    async stop() {
      await browser.close().catch(() => undefined);
      for (const p of running) killGroup(p);
    },
  };
  return proof;
}

/** Fills the registration form of the auth module and waits for the signed-in frame. */
export async function register(page: Page, name: string, email: string): Promise<void> {
  await page.goto('/register', { waitUntil: 'networkidle' });
  await page.getByLabel('Name').fill(name);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('correct horse battery staple');
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.waitForURL(u => u.pathname === '/', { timeout: 20_000 });
}

export async function waitUntil(
  what: string,
  fn: () => Promise<boolean>,
  ms = 15_000
): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return;
    await sleep(100);
  }
  throw new Error(`timed out after ${ms}ms waiting for ${what}`);
}

export { check };
