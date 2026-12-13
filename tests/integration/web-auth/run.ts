// Run with: npx tsx tests/integration/web-auth/run.ts --pm pnpm|npm|all --dialect postgres|mysql|sqlite|all|every
// `all` is postgres and mysql, which need the compose databases from tests/integration/compose.yaml;
// `sqlite` needs no server; `every` is all three. Needs a current dist/ (npm run build).
//
// Creates a real project through the CLI with the auth module from this repository (and the real
// providers), installs it, migrates a fresh database, builds the Next.js app, starts api, worker
// and web, then drives a headless Chromium through the pages the module ships: sign-up, sign-in,
// sign-out (each by client-side navigation, with no full document load), the `next` redirect rules,
// password reset from the link in the worker's log, email verification, the account settings, and
// what the platform role `operator` is shown. A small `fleet` fixture module declares the
// platform permission that role holds. Ports 37000-37049.
//
// `--reuse <project root>` (one combination only) skips create, install and build and reuses the
// project a previous failed run kept with --keep; for working on the scenarios.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { cp, mkdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { createProject } from '../../../src/cli/index.js';
import { beginRun } from '../_lib/temp.js';
import {
  CLIENT,
  MORO,
  REPO,
  bin,
  check,
  cliOk,
  databaseEnv,
  dialectArg,
  dropDatabase,
  killGroup,
  resetDatabase,
  setEnv,
  sh,
  sleep,
  sql,
  start,
  stripAnsi,
  useSqliteFile,
  waitFor,
  type Dialect,
  type Pm,
  type Running,
} from '../cli-project/lib.js';

const HERE = dirname(fileURLToPath(import.meta.url));

const temp = beginRun('webauth');

function listArg<T extends string>(flag: string, all: T[]): T[] {
  const i = process.argv.indexOf(flag);
  const v = i >= 0 ? process.argv[i + 1] : 'all';
  if (v === 'all') return all;
  if ((all as string[]).includes(v)) return [v as T];
  throw new Error(`Usage: ${flag} ${all.join('|')}|all`);
}

/** The registry the proof installs from: the real providers plus the auth module in this repo. */
async function buildAuthRegistry(): Promise<string> {
  const { buildRegistry } = await import('../../../src/cli/registry/build.js');
  const root = temp.dir('registry');
  const from = join(root, 'src');
  await mkdir(join(from, 'providers'), { recursive: true });
  await mkdir(join(from, 'modules'), { recursive: true });
  const skip = (p: string): boolean => !p.split('/').some(s => s === 'node_modules');
  for (const name of await readdir(join(REPO, 'registry/providers'))) {
    await cp(join(REPO, 'registry/providers', name), join(from, 'providers', name), {
      recursive: true,
      filter: skip,
    });
  }
  await cp(join(REPO, 'registry/modules/auth'), join(from, 'modules/auth'), {
    recursive: true,
    filter: skip,
  });
  await cp(join(HERE, 'fixtures/modules/fleet'), join(from, 'modules/fleet'), { recursive: true });
  const out = join(root, 'registry');
  await buildRegistry({ from, out });
  return out;
}

interface Outcome {
  step: string;
  ok: boolean;
  ms: number;
  detail: string;
}

const origin = (port: number): string => `http://127.0.0.1:${port}`;
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const PASSWORD = 'correct horse battery';
const NEW_PASSWORD = 'staple battery horse';
/** What the fleet fixture's nav item is called; only the platform role `operator` is shown it. */
const OPERATOR_NAV = 'Fleet console';

async function runCombination(
  dialect: Dialect,
  pm: Pm,
  slot: number,
  registry: string,
  browser: Browser,
  reuse: string | undefined
) {
  const outcomes: Outcome[] = [];
  const base = 37000 + slot * 10;
  const ports = { api: base, health: base + 1, worker: base + 2, web: base + 3 };
  const api = origin(ports.api);
  const web = origin(ports.web);
  const tag = `${pm}/${dialect}`;
  const parent = temp.dir(`${pm}-${dialect}`);
  await mkdir(parent, { recursive: true });
  // Copied into the repository's failures folder when the run fails; see temp.finish.
  const failures = temp.dir('failures', `${pm}-${dialect}`);
  const db = `ws_webauth_${pm}_${dialect}`;
  temp.onCleanup(() => dropDatabase(dialect, db));
  const running: Running[] = [];
  let root = reuse ?? '';
  let webDir = '';
  let apiDir = '';
  let created = false;
  let apiProc: Running | undefined;
  let workerProc: Running | undefined;
  let webProc: Running | undefined;
  const apiEnv = { API_INTERNAL_URL: api, NEXT_TELEMETRY_DISABLED: '1' };

  // Browser state shared by the scenarios.
  const pages: Page[] = [];
  const consoleProblems: string[] = [];
  const offsite: string[] = [];
  const unique = (prefix: string): string =>
    `${prefix}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}@example.test`;
  const operator = { name: 'Olive Operator', email: unique('ops') };

  const step = async (
    id: string,
    name: string,
    fn: () => Promise<string | void>
  ): Promise<boolean> => {
    const t0 = Date.now();
    pages.length = 0;
    try {
      const detail = (await fn()) ?? '';
      outcomes.push({ step: `${id} ${name}`, ok: true, ms: Date.now() - t0, detail });
      console.log(
        `  ok   ${id} ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)${detail ? ` - ${detail}` : ''}`
      );
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      let saved = '';
      if (pages.length > 0) {
        await mkdir(failures, { recursive: true });
        for (const [i, p] of pages.entries()) {
          const stem = join(failures, `${id.replace(/\W+/g, '_')}-${i}`);
          try {
            await p.screenshot({ path: `${stem}.png`, fullPage: true });
            await writeFile(`${stem}.html`, await p.content());
            saved += `\n       saved ${stem}.png and .html (${p.url()})`;
          } catch {
            /* the page is gone */
          }
        }
      }
      // What the servers complained about while the step ran often explains the page.
      for (const [who, proc] of [
        ['web', webProc],
        ['api', apiProc],
        ['worker', workerProc],
      ] as const) {
        const bad = stripAnsi(proc?.output() ?? '')
          .split('\n')
          .filter(l => /\bERROR\b|⨯|Error:/.test(l))
          .slice(-4);
        if (bad.length)
          saved += `\n       ${who} log: ${bad.map(l => l.trim().slice(0, 240)).join('\n       ')}`;
      }
      outcomes.push({ step: `${id} ${name}`, ok: false, ms: Date.now() - t0, detail: msg });
      console.log(
        `  FAIL ${id} ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)\n${msg.replace(/^/gm, '       ')}${saved}`
      );
      return false;
    }
  };
  const skip = (id: string, name: string, why: string): void => {
    outcomes.push({ step: `${id} ${name}`, ok: false, ms: 0, detail: `skipped: ${why}` });
    console.log(`  SKIP ${id} ${name}: ${why}`);
  };

  /** A browser context of its own: its own cookies and storage. */
  const newSession = async (label: string): Promise<Page> => {
    const ctx: BrowserContext = await browser.newContext({
      baseURL: web,
      viewport: { width: 1280, height: 800 },
    });
    // Nothing may leave this origin: a bad `next` that did would show up here.
    await ctx.route(
      url => !['127.0.0.1', 'localhost'].includes(url.hostname),
      route => {
        offsite.push(route.request().url());
        return route.abort();
      }
    );
    const page = await ctx.newPage();
    page.setDefaultTimeout(20_000);
    pages.push(page);
    page.on('pageerror', e => consoleProblems.push(`[${label}] uncaught: ${e.message}`));
    page.on('console', msg => {
      const type = msg.type();
      if (type !== 'error' && type !== 'warning') return;
      const text = msg.text();
      // The browser itself logs every 4xx response; the scenarios provoke some on purpose (a wrong
      // password, a duplicate address, a spent link) and the page shows the outcome. What counts
      // is anything else.
      const where = msg.location().url;
      if (
        /Failed to load resource: the server responded with a status of (400|401|403|422|429)\b/.test(
          text
        ) &&
        where.includes('/api/auth/')
      ) {
        return;
      }
      consoleProblems.push(`[${label}] ${type}: ${text} (${where})`);
    });
    return page;
  };

  const nextBuild = (): string => {
    try {
      return execFileSync(bin(root, 'apps/web', 'next'), ['build'], {
        cwd: webDir,
        encoding: 'utf8',
        stdio: 'pipe',
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, ...apiEnv },
      });
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string };
      throw new Error(`next build failed in ${webDir}\n${e.stdout ?? ''}\n${e.stderr ?? ''}`);
    }
  };

  const tsx = (): string => bin(root, 'apps/api', 'tsx');
  const startApi = async (): Promise<void> => {
    apiProc = start(tsx(), ['--env-file=../../.env', 'src/api.ts'], apiDir, {
      PORT: String(ports.api),
    });
    running.push(apiProc);
    await waitFor(`${api}/health/ready`, apiProc, 'api');
  };
  const startWorker = async (): Promise<void> => {
    workerProc = start(tsx(), ['--env-file=../../.env', 'src/worker.ts'], apiDir, {
      HEALTH_PORT: String(ports.worker),
    });
    running.push(workerProc);
    await waitFor(`${origin(ports.worker)}/health/ready`, workerProc, 'worker');
  };
  const startWeb = async (): Promise<void> => {
    webProc = start(pm, ['run', 'start'], webDir, {
      ...apiEnv,
      WEB_PORT: String(ports.web),
      WEB_HOST: '127.0.0.1',
    });
    running.push(webProc);
    await waitFor(`${web}/login`, webProc, 'web');
  };
  const stopBackend = async (): Promise<void> => {
    for (const p of [apiProc, workerProc]) if (p) killGroup(p);
    apiProc = workerProc = undefined;
    for (let i = 0; i < 50; i++) {
      const up = await fetch(`${api}/health/ready`).then(
        () => true,
        () => false
      );
      if (!up) return;
      await sleep(100);
    }
    throw new Error(`api still answering on ${api} after being killed`);
  };

  /** The links the worker has logged so far for mail of `kind` to `email` (no mailer module). */
  const linksInLog = (kind: 'reset-password' | 'verify-email', email: string): string[] => {
    const re = new RegExp(`${kind} for ${escapeRe(email)}: (http\\S+)`, 'g');
    return [...stripAnsi(workerProc?.output() ?? '').matchAll(re)].map(m =>
      m[1].replace(/["',]+$/, '')
    );
  };
  /** The newest such link, once at least `count` have been logged. */
  const linkFromLog = async (
    kind: 'reset-password' | 'verify-email',
    email: string,
    count = 1
  ): Promise<string> => {
    for (let i = 0; i < 150; i++) {
      const found = linksInLog(kind, email);
      if (found.length >= count) return found[found.length - 1];
      await sleep(200);
    }
    throw new Error(
      `the worker never logged a ${kind} link for ${email}. Worker output:\n${stripAnsi(workerProc?.output() ?? '').slice(-1500)}`
    );
  };

  // Small page helpers: roles and labels only, as a person would find things.
  const field = (page: Page, label: string | RegExp) => page.getByLabel(label);
  const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
  const bodyText = async (page: Page): Promise<string> =>
    (await page.locator('body').innerText()).trim();
  const expectUrl = async (page: Page, path: string): Promise<void> => {
    try {
      await page.waitForURL(`${web}${path}`, { timeout: 20_000 });
    } catch {
      throw new Error(
        `expected to be at ${path}, but at ${page.url()}\n${(await bodyText(page)).slice(0, 400)}`
      );
    }
  };
  const expectText = async (page: Page, text: string | RegExp, within = 'body'): Promise<void> => {
    try {
      await page
        .locator(within)
        .getByText(text)
        .first()
        .waitFor({ state: 'visible', timeout: 15_000 });
    } catch {
      throw new Error(
        `expected to see ${String(text)} on ${page.url()}; page says:\n${(await bodyText(page)).slice(0, 500)}`
      );
    }
  };
  // A value on `window` lives as long as the document: if it is still there after an action, the
  // action was a client-side navigation, not a full page load.
  const mark = (page: Page): Promise<string> =>
    page.evaluate(() => {
      const value = `m${Math.random()}`;
      (window as unknown as { __authProof?: string }).__authProof = value;
      return value;
    });
  const sameDocument = async (page: Page, marker: string, what: string): Promise<void> => {
    const now = await page.evaluate(
      () => (window as unknown as { __authProof?: string }).__authProof ?? null
    );
    check(now === marker, `${what} loaded a new document (the marker on window is gone)`);
  };
  const chromeShown = (page: Page): Promise<boolean> =>
    page
      .getByRole('button', { name: 'Account menu' })
      .waitFor({ state: 'visible', timeout: 15_000 })
      .then(
        () => true,
        () => false
      );
  const activeRole = (page: Page): Promise<string> =>
    page.evaluate(() => {
      const a = document.activeElement;
      return `${a?.tagName.toLowerCase()}|${a?.getAttribute('role') ?? ''}|${a?.getAttribute('name') ?? ''}`;
    });

  const login = async (page: Page, email: string, password: string): Promise<void> => {
    await field(page, 'Email').fill(email);
    await field(page, 'Password').fill(password);
    await button(page, 'Sign in').click();
  };
  const register = async (
    page: Page,
    name: string,
    email: string,
    password: string
  ): Promise<void> => {
    await field(page, 'Name').fill(name);
    await field(page, 'Email').fill(email);
    await field(page, 'Password').fill(password);
    await button(page, 'Create account').click();
  };
  const openMenu = async (page: Page): Promise<void> => {
    await page.getByRole('button', { name: 'Account menu' }).click();
    await page.getByRole('menuitem', { name: 'Sign out' }).waitFor({ state: 'visible' });
  };
  const signOut = async (page: Page): Promise<void> => {
    await openMenu(page);
    await page.getByRole('menuitem', { name: 'Sign out' }).click();
    await expectUrl(page, '/login');
  };
  /** Registers a person in a fresh session and leaves it signed in on the dashboard. */
  const newUser = async (label: string, name: string): Promise<{ page: Page; email: string }> => {
    const page = await newSession(label);
    const email = unique(label);
    await page.goto('/register');
    await register(page, name, email, PASSWORD);
    await expectUrl(page, '/');
    return { page, email };
  };

  console.log(`\n[${tag}] working in ${parent}`);
  try {
    const stepOneOk = await step(
      '1',
      'create (auth module, --link), install, gen --check, tsc in apps/api and apps/web',
      async () => {
        const t0 = Date.now();
        if (!reuse) {
          const r = await createProject({
            name: 'authproj',
            database: dialect,
            packageManager: pm,
            registry,
            modules: ['auth', 'fleet'],
            link: true,
            linkMoro: MORO,
            linkClient: CLIENT,
            cwd: parent,
          });
          root = r.root;
          check(r.install, 'create did not run the package manager');
        }
        webDir = join(root, 'apps/web');
        apiDir = join(root, 'apps/api');
        created = true;
        const problems: string[] = [];
        const soft = (what: string, fn: () => void): void => {
          try {
            fn();
          } catch (err) {
            problems.push(`${what}: ${(err as Error).message}`);
          }
        };
        soft('gen --check', () => {
          const g = cliOk(['gen', '--check'], root);
          check(/nothing to do/i.test(g), `gen --check reported work:\n${g}`);
        });
        soft('tsc apps/api', () => sh(bin(root, 'apps/api', 'tsc'), ['--noEmit'], apiDir));
        soft('tsc apps/web', () => sh(bin(root, 'apps/web', 'tsc'), ['--noEmit'], webDir));
        check(problems.length === 0, problems.join('\n---\n'));
        return `${((Date.now() - t0) / 1000).toFixed(1)}s`;
      }
    );
    if (!stepOneOk && !created) {
      skip('2-19', 'everything after create', 'step 1 failed');
      return { tag, outcomes };
    }

    await step(
      '1b',
      'better-auth and drizzle-orm are each installed once, whoever imports them; doctor agrees',
      async () => {
        // Two copies of either library in one process fail in ways that are hard to trace. Doctor
        // checks the api and the module packages; this also asks from the db package and from
        // better-auth's own drizzle adapter, the importers doctor does not look from.
        // Every package that can resolve the library must get the same physical copy; one that does
        // not depend on it is simply not part of the comparison.
        const places = [
          'apps/api',
          'packages/db',
          ...readdirSync(join(root, 'modules'), { withFileTypes: true })
            .filter(e => e.isDirectory() && existsSync(join(root, 'modules', e.name, 'server')))
            .map(e => `modules/${e.name}/server`),
        ];
        const copies = (pkg: string): string[] => {
          const found: string[] = [];
          for (const rel of places) {
            const dir = join(root, rel);
            const probe = join(dir, '.probe.mjs');
            writeFileSync(probe, `console.log(import.meta.resolve(${JSON.stringify(pkg)}));\n`);
            try {
              let url: string;
              try {
                url = execFileSync('node', [probe], {
                  cwd: dir,
                  encoding: 'utf8',
                  stdio: 'pipe',
                }).trim();
              } catch (err) {
                if (/ERR_MODULE_NOT_FOUND/.test(String((err as { stderr?: unknown }).stderr)))
                  continue;
                throw err;
              }
              const real = realpathSync(fileURLToPath(url));
              const m = real.match(new RegExp(`^(.*node_modules/${escapeRe(pkg)})/`));
              check(m, `${pkg} from ${rel} resolved outside node_modules: ${real}`);
              found.push(m[1]);
            } finally {
              rmSync(probe, { force: true });
            }
          }
          return found;
        };
        const betterAuth = copies('better-auth');
        check(betterAuth.length >= 2, `only ${betterAuth.length} package(s) resolve better-auth`);
        check(
          new Set(betterAuth).size === 1,
          `better-auth resolves to several copies:\n${betterAuth.join('\n')}`
        );
        // The adapter inside better-auth is one more resolver of drizzle-orm.
        const drizzle = copies('drizzle-orm');
        const fromBetterAuth = realpathSync(
          createRequire(join(betterAuth[0], 'package.json')).resolve('drizzle-orm')
        );
        drizzle.push(fromBetterAuth.replace(/^(.*node_modules\/drizzle-orm)\/.*$/, '$1'));
        check(drizzle.length >= 2, `only ${drizzle.length} resolver(s) of drizzle-orm`);
        check(
          new Set(drizzle).size === 1,
          `drizzle-orm resolves to several copies:\n${drizzle.join('\n')}`
        );
        const d = cliOk(['doctor'], root);
        check(/All checks passed/.test(d), `doctor output:\n${d}`);
      }
    );

    // SQLite runs on the project's own default file, <project>/data/app.db.
    if (dialect === 'sqlite') useSqliteFile(db, join(root, 'data/app.db'));
    await resetDatabase(dialect, db);
    await setEnv(root, {
      ...databaseEnv(dialect, db),
      // The flows that are not about rate limiting must not wait on the limiter; step 17 turns it
      // down and checks that it works.
      AUTH_RATE_LIMIT_MAX: '1000',
      AUTH_SENSITIVE_RATE_LIMIT_MAX: '1000',
      PORT: String(ports.api),
      HEALTH_PORT: String(ports.health),
      API_INTERNAL_URL: api,
      // The links in mail and the origin Better Auth trusts are the web app's address.
      APP_URL: web,
      AUTH_REQUIRE_EMAIL_VERIFICATION: 'false',
      // Upper case and spaced on purpose: the list is trimmed and compared without case.
      AUTH_OPERATOR_EMAILS: ` ${operator.email.toUpperCase()} , nobody.listed@example.test`,
      // Not real keys: enough to make the buttons appear and to see where the browser is sent.
      AUTH_GITHUB_CLIENT_ID: 'fake-client-id',
      AUTH_GITHUB_CLIENT_SECRET: 'fake-client-secret',
    });
    const migrated = await step('2a', 'migrate a fresh database', async () => {
      cliOk(['migrate'], root);
    });
    const built = migrated
      ? await step('2b', 'next build', async () => {
          if (!reuse) nextBuild();
          check(
            existsSync(join(webDir, '.next/standalone/apps/web/server.js')),
            'no standalone server'
          );
        })
      : false;
    if (!migrated || !built) {
      skip('3-18', 'running the app', 'migrate or build failed');
      return { tag, outcomes };
    }

    const up = await step('3', 'api, worker and web start', async () => {
      await startApi();
      await startWorker();
      await startWeb();
      // Better Auth prints its own complaints about a schema it cannot map; none may appear.
      const bad = [apiProc, workerProc]
        .flatMap(p => stripAnsi(p?.output() ?? '').split('\n'))
        .filter(l => /\b(WARN|ERROR)\b|\[Better Auth\]|BetterAuthError/i.test(l));
      check(bad.length === 0, `api or worker output has errors or warnings:\n${bad.join('\n')}`);
    });
    if (!up) {
      skip('4-18', 'browser scenarios', 'start failed');
      return { tag, outcomes };
    }

    const alice = { name: 'Ada Lovelace', email: unique('ada') };

    await step('4', 'signed out, / goes to /login?next=%2F', async () => {
      const page = await newSession('s1');
      await page.goto('/');
      await expectUrl(page, '/login?next=%2F');
      await expectText(page, 'Sign in', 'h1');
      const aside = await page.locator('aside').count();
      check(aside === 0, 'the sign-in page is rendered inside the app frame');
    });

    await step(
      '5',
      'register through the form with no full page load; lands on / in the frame; user menu shows name and email',
      async () => {
        const page = await newSession('s2');
        await page.goto('/login?next=%2F');
        const marker = await mark(page);
        await page.getByRole('link', { name: 'Create one' }).click();
        await expectUrl(page, '/register');
        await sameDocument(page, marker, 'the link to the register page');
        check(
          (await page.locator('aside').count()) === 0 &&
            (await page.getByRole('button', { name: 'Account menu' }).count()) === 0,
          'the app frame is shown before registering'
        );
        await register(page, alice.name, alice.email, PASSWORD);
        await expectUrl(page, '/');
        await page.locator('aside').first().waitFor({ state: 'attached' });
        check(await chromeShown(page), 'the user menu did not appear after registering');
        await sameDocument(page, marker, 'registering');
        await openMenu(page);
        await expectText(page, alice.name, '[role="menu"]');
        await expectText(page, alice.email, '[role="menu"]');
        await page
          .getByRole('menuitem', { name: 'Account settings' })
          .waitFor({ state: 'visible' });
      }
    );

    await step(
      '6',
      'sign in and sign out with no full page load; the chrome follows the session; / redirects again',
      async () => {
        const page = await newSession('s3');
        await page.goto('/login');
        const marker = await mark(page);
        await login(page, alice.email, PASSWORD);
        await expectUrl(page, '/');
        check(await chromeShown(page), 'the user menu did not appear after signing in');
        await page.locator('aside').first().waitFor({ state: 'attached' });
        await sameDocument(page, marker, 'signing in');
        await openMenu(page);
        await expectText(page, alice.name, '[role="menu"]');
        await page.keyboard.press('Escape');

        await signOut(page);
        await sameDocument(page, marker, 'signing out');
        // The frame and the menu of the signed-in session are gone without a reload.
        check(
          (await page.getByRole('button', { name: 'Account menu' }).count()) === 0 &&
            (await page.locator('aside').count()) === 0,
          'the app frame or the user menu is still shown after signing out'
        );
        await page.goto('/');
        await expectUrl(page, '/login?next=%2F');
      }
    );

    await step(
      '6b',
      'the auth pages and the user menu link to each other by client-side navigation',
      async () => {
        const page = await newSession('s3b');
        await page.goto('/login');
        const marker = await mark(page);
        const hop = async (link: string, path: string, heading: string): Promise<void> => {
          await page.getByRole('link', { name: link, exact: true }).first().click();
          await expectUrl(page, path);
          await expectText(page, heading, 'h1');
          await sameDocument(page, marker, `the "${link}" link`);
        };
        await hop('Forgot your password?', '/forgot-password', 'Reset your password');
        await hop('Back to sign in', '/login', 'Sign in');
        await hop('Create one', '/register', 'Create your account');
        await hop('Sign in', '/login', 'Sign in');
        await login(page, alice.email, PASSWORD);
        await expectUrl(page, '/');
        await sameDocument(page, marker, 'signing in');
        await openMenu(page);
        await page.getByRole('menuitem', { name: 'Account settings' }).click();
        await expectUrl(page, '/settings/account');
        await expectText(page, 'Account', 'h1');
        await sameDocument(page, marker, 'the user menu link to the account settings');
        // And the way back out, still in the same document.
        await signOut(page);
        await sameDocument(page, marker, 'signing out from the account settings');
      }
    );

    await step(
      '7',
      'wrong password shows an error and stays; the right one (keyboard only) signs in',
      async () => {
        const page = await newSession('s4');
        await page.goto('/login');
        await login(page, alice.email, 'not the password');
        await expectText(page, 'The email or password is not right.', '[role="alert"]');
        await expectUrl(page, '/login');
        const focus = await activeRole(page);
        check(
          focus.includes('|alert|'),
          `focus after a failed sign-in is on "${focus}", expected the error alert`
        );
        // Keyboard only: type the password, press Enter in the field.
        await field(page, 'Password').focus();
        await page.keyboard.press('ControlOrMeta+A');
        await page.keyboard.type(PASSWORD);
        await page.keyboard.press('Enter');
        await expectUrl(page, '/');
        await page.getByRole('button', { name: 'Account menu' }).waitFor({ state: 'visible' });
      }
    );

    await step(
      '8',
      'signed out, /settings/account goes to login and returns there afterwards',
      async () => {
        const page = await newSession('s5');
        await page.goto('/settings/account');
        await expectUrl(page, '/login?next=%2Fsettings%2Faccount');
        await login(page, alice.email, PASSWORD);
        await expectUrl(page, '/settings/account');
        await expectText(page, 'Account', 'h1');
      }
    );

    await step(
      '9',
      'next=https://evil.example/, //evil.example and /\\evil.example all end at /',
      async () => {
        const hostile = ['https://evil.example/', '//evil.example', '/\\evil.example'];
        for (const value of hostile) {
          const page = await newSession('s6');
          await page.goto(`/login?next=${encodeURIComponent(value)}`);
          await login(page, alice.email, PASSWORD);
          await expectUrl(page, '/');
          // Already signed in, the same address is turned back by the server.
          await page.goto(`/login?next=${encodeURIComponent(value)}`);
          await expectUrl(page, '/');
          const reg = await newSession('s6');
          await reg.goto(`/register?next=${encodeURIComponent(value)}`);
          await register(reg, 'Hostile Next', unique('next'), PASSWORD);
          await expectUrl(reg, '/');
        }
        check(offsite.length === 0, `the browser tried to leave the site: ${offsite.join(', ')}`);
        // A same-origin path with a query is honoured.
        const page = await newSession('s6');
        await page.goto(`/login?next=${encodeURIComponent('/settings/account?tab=password')}`);
        await login(page, alice.email, PASSWORD);
        await expectUrl(page, '/settings/account?tab=password');
      }
    );

    await step(
      '10',
      'forgot password: reset link from the worker log, new password works, old one does not',
      async () => {
        const page = await newSession('s7');
        await page.goto('/forgot-password');
        await field(page, 'Email').fill(alice.email);
        await button(page, 'Send reset link').click();
        await expectText(page, 'Check your email', '[role="status"]');
        const known = await page.locator('[role="status"]').innerText();

        const stranger = await newSession('s7b');
        await stranger.goto('/forgot-password');
        await field(stranger, 'Email').fill(unique('nobody'));
        await button(stranger, 'Send reset link').click();
        await expectText(stranger, 'Check your email', '[role="status"]');
        const unknown = await stranger.locator('[role="status"]').innerText();
        check(
          known === unknown,
          `the confirmation differs for an unknown address:\n${known}\n---\n${unknown}`
        );

        const link = await linkFromLog('reset-password', alice.email);
        check(
          link.startsWith(`${web}/reset-password?token=`),
          `the reset link is ${link}, expected ${web}/reset-password?token=…`
        );
        const reset = await newSession('s7c');
        await reset.goto(link);
        await expectText(reset, 'Choose a new password', 'h1');
        await field(reset, 'New password').fill(NEW_PASSWORD);
        await field(reset, 'Confirm password').fill(NEW_PASSWORD);
        await button(reset, 'Set new password').click();
        await expectText(reset, 'Password changed', '[role="status"]');

        // The same link cannot be used twice.
        await reset.goto(link);
        await field(reset, 'New password').fill(NEW_PASSWORD);
        await field(reset, 'Confirm password').fill(NEW_PASSWORD);
        await button(reset, 'Set new password').click();
        await expectText(reset, 'This link cannot be used');

        const old = await newSession('s7d');
        await old.goto('/login');
        await login(old, alice.email, PASSWORD);
        await expectText(old, 'The email or password is not right.', '[role="alert"]');
        await field(old, 'Password').fill(NEW_PASSWORD);
        await button(old, 'Sign in').click();
        await expectUrl(old, '/');
      }
    );

    {
      await step(
        '11',
        'account settings: new display name shows in the menu; password change needs the current one',
        async () => {
          const { page, email } = await newUser('bob', 'Bob Builder');
          await page.goto('/settings');
          await page.getByRole('link', { name: 'Account' }).first().waitFor({ state: 'visible' });
          await page.goto('/settings/account');
          await expectText(page, 'Account', 'h1');

          await field(page, 'Name').fill('Robert Builder');
          await button(page, 'Save name').click();
          await expectText(page, 'Your name was updated.', '[role="status"]');
          await page.goto('/');
          await openMenu(page);
          await expectText(page, 'Robert Builder', '[role="menu"]');
          await page.keyboard.press('Escape');

          await page.goto('/settings/account');
          await field(page, 'Current password').fill('wrong password here');
          await field(page, 'New password').fill(NEW_PASSWORD);
          await field(page, 'Confirm password').fill(NEW_PASSWORD);
          await button(page, 'Change password').click();
          await expectText(page, 'That is not your current password.', '[role="alert"]');
          check(
            (await field(page, 'Current password').getAttribute('aria-invalid')) === 'true',
            'the wrong current password is not marked invalid on its field'
          );
          await field(page, 'Current password').fill(PASSWORD);
          await button(page, 'Change password').click();
          await expectText(page, 'Your password was changed.', '[role="status"]');

          await signOut(page);
          await login(page, email, PASSWORD);
          await expectText(page, 'The email or password is not right.', '[role="alert"]');
          await field(page, 'Password').fill(NEW_PASSWORD);
          await button(page, 'Sign in').click();
          await expectUrl(page, '/');
        }
      );
    }

    await step(
      '12',
      'duplicate registration and field validation errors appear beside their fields',
      async () => {
        const page = await newSession('s8');
        await page.goto('/register');
        await register(page, 'Ada Again', alice.email, PASSWORD);
        await expectText(page, 'An account with this email already exists.', '[role="alert"]');
        await expectUrl(page, '/register');
        check(
          (await field(page, 'Email').getAttribute('aria-invalid')) === 'true',
          'the duplicate email is not marked invalid on the Email field'
        );
        const focus = await activeRole(page);
        check(
          focus.startsWith('input'),
          `focus after the duplicate error is on "${focus}", expected the Email input`
        );

        const fresh = await newSession('s8b');
        await fresh.goto('/register');
        await button(fresh, 'Create account').click();
        await expectText(fresh, 'Enter your name.', '[role="alert"]');
        await expectText(fresh, 'Enter a valid email address.', '[role="alert"]');
        await expectText(fresh, 'Use at least 8 characters.', '[role="alert"]');
        check(
          (await activeRole(fresh)).startsWith('input'),
          'focus did not move to the first invalid field'
        );
        for (const label of ['Name', 'Email', 'Password']) {
          const input = field(fresh, label);
          check(
            (await input.getAttribute('aria-invalid')) === 'true',
            `${label} is not marked invalid`
          );
          const described = await input.getAttribute('aria-describedby');
          check(described !== null, `${label} has no aria-describedby pointing at its error`);
          const text = await fresh.locator(`[id="${described!.split(' ').pop()}"]`).innerText();
          check(text.length > 0, `${label}'s error element is empty`);
        }
        await field(fresh, 'Email').fill('not-an-email');
        await field(fresh, 'Name').fill('N');
        await field(fresh, 'Password').fill('short');
        await button(fresh, 'Create account').click();
        await expectText(fresh, 'Enter a valid email address.', '[role="alert"]');
        await expectText(fresh, 'Use at least 8 characters.', '[role="alert"]');
        check(
          (await fresh.locator('aside').count()) === 0,
          'an invalid form navigated into the app'
        );

        const empty = await newSession('s8c');
        await empty.goto('/login');
        await button(empty, 'Sign in').click();
        await expectText(empty, 'Enter a valid email address.', '[role="alert"]');
        await expectText(empty, 'Enter your password.', '[role="alert"]');

        const mismatch = await newSession('s8d');
        await mismatch.goto('/reset-password?token=anything');
        await field(mismatch, 'New password').fill(NEW_PASSWORD);
        await field(mismatch, 'Confirm password').fill('something else');
        await button(mismatch, 'Set new password').click();
        await expectText(mismatch, 'The passwords do not match.', '[role="alert"]');
      }
    );

    await step(
      '12b',
      'rows and timestamps: users, sessions and accounts exist, created_at is UTC now, email case does not matter',
      async () => {
        const page = await newSession('s8e');
        await page.goto('/login');
        await login(page, alice.email.toUpperCase(), NEW_PASSWORD);
        await expectUrl(page, '/');
        const n = async (table: string): Promise<number> =>
          Number((await sql(dialect, db, `select count(*) as n from ${table}`))[0].n);
        const users = await n('auth_users');
        check(users > 0, 'auth_users is empty');
        check((await n('auth_sessions')) > 0, 'auth_sessions is empty');
        check((await n('auth_accounts')) === users, 'every email user should have one account');
        const created =
          dialect === 'postgres'
            ? `to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`
            : dialect === 'mysql'
              ? `date_format(created_at, '%Y-%m-%dT%H:%i:%s.%fZ')`
              : 'created_at'; // epoch milliseconds, set by the app
        const [row] = await sql(
          dialect,
          db,
          `select ${created} as v, email from auth_users where email = ?`,
          [alice.email]
        );
        check(row, 'the account is not stored under its lower-case address');
        const at =
          dialect === 'sqlite'
            ? Number(row.v)
            : new Date(String(row.v).replace(/(\.\d{3})\d*Z$/, '$1Z')).getTime();
        const skew = Math.abs(Date.now() - at);
        check(skew < 600_000, `stored created_at ${String(row.v)} is ${skew} ms from now`);
        return `created_at is ${(skew / 1000).toFixed(0)}s from now`;
      }
    );

    await step(
      '13',
      'social button for a configured provider starts the provider flow',
      async () => {
        const page = await newSession('s9');
        let provider: string | undefined;
        await page.context().route(/github\.com/, route => {
          provider = route.request().url();
          return route.abort();
        });
        await page.goto('/login');
        const github = page.getByRole('button', { name: 'Continue with GitHub' });
        await github.waitFor({ state: 'visible' });
        check(
          (await page.getByRole('button', { name: 'Continue with Google' }).count()) === 0,
          'Google is offered without keys'
        );
        await github.click();
        for (let i = 0; i < 50 && !provider; i++) await sleep(100);
        check(provider, 'clicking "Continue with GitHub" sent the browser nowhere');
        const u = new URL(provider);
        check(
          u.hostname === 'github.com' && u.searchParams.get('client_id') === 'fake-client-id',
          `unexpected provider URL ${provider}`
        );
        check(
          u.searchParams.get('redirect_uri') === `${web}/api/auth/callback/github`,
          `redirect_uri is ${u.searchParams.get('redirect_uri')}, expected ${web}/api/auth/callback/github`
        );
      }
    );

    await step(
      '14',
      'every page: one h1, every control labelled; verify page reports a bad link',
      async () => {
        const signedOut = [
          '/login',
          '/register',
          '/forgot-password',
          '/reset-password?token=x',
          '/verify-email',
          '/verify-email?token=garbage',
        ];
        const problems: string[] = [];
        const audit = async (page: Page, path: string): Promise<void> => {
          await page.goto(path);
          await page.locator('h1').first().waitFor({ state: 'visible' });
          const result = await page.evaluate(() => {
            const h1 = document.querySelectorAll('h1').length;
            const unlabelled = [
              ...document.querySelectorAll('input:not([type=hidden]), select, textarea'),
            ]
              .filter(el => {
                const labelled = (el as HTMLInputElement).labels?.length;
                return (
                  !labelled && !el.getAttribute('aria-label') && !el.getAttribute('aria-labelledby')
                );
              })
              .map(el => el.outerHTML.slice(0, 80));
            const buttons = [...document.querySelectorAll('button')]
              .filter(b => !b.textContent?.trim() && !b.getAttribute('aria-label'))
              .map(b => b.outerHTML.slice(0, 80));
            return { h1, unlabelled, buttons, lang: document.documentElement.lang };
          });
          if (result.h1 !== 1) problems.push(`${path}: ${result.h1} h1 elements`);
          if (result.unlabelled.length)
            problems.push(`${path}: unlabelled controls ${result.unlabelled.join(' ')}`);
          if (result.buttons.length)
            problems.push(`${path}: buttons with no name ${result.buttons.join(' ')}`);
        };
        const out = await newSession('s10');
        for (const path of signedOut) await audit(out, path);
        await out.goto('/verify-email?token=garbage');
        await expectText(out, 'This link has expired or was already used.', '[role="alert"]');
        await out.goto('/verify-email');
        await expectText(
          out,
          'This page needs the link from your verification email.',
          '[role="alert"]'
        );
        const inn = await newSession('s10b');
        await inn.goto('/register');
        await register(inn, 'Audit User', unique('audit'), PASSWORD);
        await expectUrl(inn, '/');
        await audit(inn, '/settings/account');
        check(problems.length === 0, problems.join('\n'));
      }
    );

    await step(
      '15',
      'platform role: a listed account is an operator only once its email is verified',
      async () => {
        const regular = await newUser('plain', 'Plain Person');
        await regular.page.locator('aside').first().waitFor({ state: 'attached' });
        check(
          (await regular.page.getByRole('link', { name: OPERATOR_NAV }).count()) === 0,
          'an account that is not listed is shown the operator navigation'
        );
        // Through the page's request context (same cookies), so the browser does not log the 403.
        const denied = (await regular.page.request.get('/api/fleet/status')).status();
        check(denied === 403, `the fleet route answered ${denied} to a regular user, expected 403`);

        // Listed, but the address is not verified yet (sign-in does not require it here).
        const page = await newSession('op');
        await page.goto('/register');
        await register(page, operator.name, operator.email, PASSWORD);
        await expectUrl(page, '/');
        await page.locator('aside').first().waitFor({ state: 'attached' });
        check(
          (await page.getByRole('link', { name: OPERATOR_NAV }).count()) === 0,
          'an unverified account listed in AUTH_OPERATOR_EMAILS is shown the operator navigation'
        );
        const early = (await page.request.get('/api/fleet/status')).status();
        check(early === 403, `the fleet route answered ${early} before verification, expected 403`);

        // The account page says so and offers a new link; the person asks for it there.
        await page.goto('/settings/account');
        await expectText(page, 'Your email address is not verified.');
        await button(page, 'Send verification email again').click();
        await expectText(page, 'a new link is on its way', '[role="status"]');
        const link = await linkFromLog('verify-email', operator.email);
        const verify = await newSession('op2');
        await verify.goto(link);
        await expectText(verify, 'Email verified', '[role="status"]');
        await page.goto('/settings/account');
        await expectText(page, 'Your email address is verified.');
        check(
          (await button(page, 'Send verification email again').count()) === 0,
          'a verified account is still offered a new verification mail'
        );

        // The next page the operator opens shows it, and the link goes by client-side navigation.
        await page.goto('/');
        const marker = await mark(page);
        const nav = page.getByRole('link', { name: OPERATOR_NAV }).first();
        await nav.waitFor({ state: 'visible' });
        await nav.click();
        await expectUrl(page, '/fleet');
        await expectText(page, OPERATOR_NAV, 'h1');
        await sameDocument(page, marker, 'the operator navigation link');
        const allowed = (await page.request.get('/api/fleet/status')).status();
        check(allowed === 200, `the fleet route answered ${allowed} to the operator, expected 200`);
      }
    );

    await step(
      '16',
      'email verification required: register asks for it, sign-in refuses, the mailed link verifies',
      async () => {
        await stopBackend();
        await setEnv(root, { AUTH_REQUIRE_EMAIL_VERIFICATION: 'true' });
        await startApi();
        await startWorker();
        const page = await newSession('s11');
        const email = unique('vera');
        await page.goto('/register');
        await register(page, 'Vera Verify', email, PASSWORD);
        await expectText(page, 'Check your email', '[role="status"]');
        check(
          !page.url().endsWith('/'),
          'registration with verification required went into the app'
        );

        const refused = await newSession('s11b');
        await refused.goto('/login');
        await login(refused, email, PASSWORD);
        await expectText(refused, 'Confirm your email address first.', '[role="alert"]');
        // The refusal carries the way out: ask for a new link right there.
        const before = linksInLog('verify-email', email).length;
        await refused.getByRole('button', { name: 'Send the verification email again' }).click();
        await expectText(refused, 'a new link is on its way', '[role="status"]');
        const link = await linkFromLog('verify-email', email, before + 1);
        check(
          link.startsWith(`${web}/verify-email?token=`),
          `the verification link is ${link}, expected ${web}/verify-email?token=…`
        );
        const verify = await newSession('s11c');
        await verify.goto(link);
        await expectText(verify, 'Email verified', '[role="status"]');
        await verify.getByRole('link', { name: 'Go to sign in' }).click();
        await expectUrl(verify, '/login');
        await login(verify, email, PASSWORD);
        await expectUrl(verify, '/');
        await setEnv(root, { AUTH_REQUIRE_EMAIL_VERIFICATION: 'false' });
      }
    );

    await step(
      '16b',
      'account lock: repeated wrong passwords lock one account; a password reset ends the lock',
      async () => {
        // Step 16 left the servers running with verification required; the .env says otherwise.
        await stopBackend();
        await startApi();
        await startWorker();
        const { page, email } = await newUser('locked', 'Lock Target');
        await signOut(page);
        // Ten wrong passwords for one account (the module's default). They share one client
        // address here; the server tests spread them over many.
        for (let i = 0; i < 10; i++) {
          const res = await page.request.post('/api/auth/sign-in/email', {
            data: { email, password: `not the password ${i}` },
          });
          check(res.status() === 401, `wrong password ${i + 1} answered ${res.status()}`);
        }
        await page.goto('/login');
        await login(page, email, PASSWORD);
        await expectText(page, 'Too many attempts. Wait a moment and try again.', '[role="alert"]');
        await expectUrl(page, '/login');
        // An address that has no account is refused with the same message.
        const ghost = unique('ghost');
        for (let i = 0; i < 10; i++) {
          await page.request.post('/api/auth/sign-in/email', {
            data: { email: ghost, password: 'not the password' },
          });
        }
        await login(page, ghost, PASSWORD);
        await expectText(page, 'Too many attempts. Wait a moment and try again.', '[role="alert"]');

        // Resetting the password proves the owner is there and ends the lock.
        const reset = await newSession('locked2');
        await reset.goto('/forgot-password');
        await field(reset, 'Email').fill(email);
        await button(reset, 'Send reset link').click();
        await expectText(reset, 'Check your email', '[role="status"]');
        const link = await linkFromLog('reset-password', email);
        await reset.goto(link);
        await field(reset, 'New password').fill(NEW_PASSWORD);
        await field(reset, 'Confirm password').fill(NEW_PASSWORD);
        await button(reset, 'Set new password').click();
        await expectText(reset, 'Password changed', '[role="status"]');
        const again = await newSession('locked3');
        await again.goto('/login');
        await login(again, email, NEW_PASSWORD);
        await expectUrl(again, '/');
      }
    );

    await step(
      '17',
      'rate limit: with a tight limit, too many sign-in attempts are refused with a message on the page',
      async () => {
        const LIMIT = 5;
        await stopBackend();
        // The account lock is off here so that only the per-address limiter can refuse.
        await setEnv(root, {
          AUTH_SENSITIVE_RATE_LIMIT_MAX: String(LIMIT),
          AUTH_ACCOUNT_LOCK_MAX_FAILURES: '0',
        });
        await startApi();
        await startWorker();
        const counted = await sql(dialect, db, 'select count(*) as n from auth_rate_limits');
        check(Number(counted[0].n) > 0, 'auth_rate_limits is empty: the limiter did not count');
        // Counts left by the earlier flows must not eat into this budget.
        await sql(dialect, db, 'delete from auth_rate_limits');
        const page = await newSession('limit');
        await page.goto('/login');
        const seen = { refused: 0 };
        page.on('response', res => {
          if (res.url().endsWith('/api/auth/sign-in/email') && res.status() === 429) {
            seen.refused++;
          }
        });
        for (let i = 1; i <= LIMIT; i++) {
          await login(page, alice.email, `not the password ${i}`);
          await expectText(page, 'The email or password is not right.', '[role="alert"]');
          check(seen.refused === 0, `attempt ${i} of ${LIMIT} was refused`);
        }
        await login(page, alice.email, `not the password ${LIMIT + 1}`);
        await expectText(page, 'Too many attempts. Wait a moment and try again.', '[role="alert"]');
        check(seen.refused === 1, 'the first attempt over the limit was not refused with a 429');
        // A message on the form, not an error page: still the sign-in page, still usable.
        await expectUrl(page, '/login');
        await expectText(page, 'Sign in', 'h1');
        check(
          await button(page, 'Sign in').isEnabled(),
          'the form stayed disabled after the refusal'
        );
        // The limit is about the number of requests; the right password is refused too.
        await login(page, alice.email, NEW_PASSWORD);
        await expectText(page, 'Too many attempts. Wait a moment and try again.', '[role="alert"]');
      }
    );

    await step(
      '18',
      'no uncaught errors, console errors or hydration warnings in any page of the run',
      async () => {
        check(
          consoleProblems.length === 0,
          `${consoleProblems.length} browser console problem(s):\n${consoleProblems.join('\n')}`
        );
      }
    );
  } finally {
    for (const p of running) killGroup(p);
  }
  return { tag, outcomes };
}

const pms = listArg<Pm>('--pm', ['pnpm', 'npm']);
const dialects = dialectArg();
const reuseAt = process.argv.indexOf('--reuse');
const reuse = reuseAt >= 0 ? process.argv[reuseAt + 1] : undefined;
const registry = reuse ? '' : await buildAuthRegistry();
const browser = await chromium.launch({ headless: true });
temp.onCleanup(() => browser.close());
const results: Awaited<ReturnType<typeof runCombination>>[] = [];
let slot = 0;
try {
  for (const pm of pms) {
    for (const dialect of dialects) {
      const t0 = Date.now();
      try {
        results.push(await runCombination(dialect, pm, slot++, registry, browser, reuse));
      } catch (err) {
        console.log(`  FAIL unexpected error: ${(err as Error).stack}`);
        results.push({
          tag: `${pm}/${dialect}`,
          outcomes: [{ step: 'run', ok: false, ms: Date.now() - t0, detail: String(err) }],
        });
      }
    }
  }
} finally {
  await browser.close().catch(() => undefined);
}

console.log('\nSummary');
for (const r of results) {
  const failed = r.outcomes.filter(o => !o.ok);
  const total = r.outcomes.reduce((n, o) => n + o.ms, 0);
  console.log(
    `  ${failed.length ? 'FAIL' : 'ok  '} ${r.tag}: ${r.outcomes.length - failed.length}/${r.outcomes.length} steps, ${(total / 1000).toFixed(0)}s`
  );
  for (const o of r.outcomes) {
    console.log(`       ${o.ok ? 'ok  ' : 'FAIL'} ${o.step} ${(o.ms / 1000).toFixed(1)}s`);
  }
}
const failedRun = results.some(r => r.outcomes.some(o => !o.ok));
await temp.finish(failedRun, [temp.dir('failures')]);
process.exit(failedRun ? 1 : 0);
