// Run with: npx tsx tests/integration/saas-e2e/run.ts --pm pnpm|npm|all --dialect postgres|mysql|sqlite|all|every [--keep]
// `all` is postgres and mysql, which need the compose databases from tests/integration/compose.yaml;
// `sqlite` needs no server; `every` is all three. Needs a current dist/.
//
// The first end-to-end run of the whole product: the registry is the real `registry/` folder with
// no fixture module in it. `create acme-app --stack saas` goes through the CLI, the project is
// installed, migrated and built, and api, worker and web start. Two browser contexts (Alice and
// Bob) then use it the way two people would, following the product's own links, while the
// project's files stay as generated. The only edits are the ones a step names (an environment
// variable, a text override, a line in a module page).
//
// Where the product breaks, the step fails and the failure is recorded as it happened. A named
// KNOWN_DEFECT_* helper may then do by other means what the product should have done, so later
// steps still run; the step is reported as WORKED AROUND and the exit code stays non-zero.
// Optional: `--reuse <project root>` (kept with --keep) skips create, install and build for
// development of steps 1 to 11; `--until <n>` stops after step n.
// Ports 37400-37449, database ws_saase2e_*.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { cp, mkdir, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from 'playwright';
import WebSocket from 'ws';
import { beginRun } from '../_lib/temp.js';
import {
  CLIENT,
  MORO,
  REPO,
  bin,
  check,
  cli,
  cliOk,
  databaseEnv,
  dialectArg,
  dropDatabase,
  json,
  killGroup,
  resetDatabase,
  setEnv,
  sh,
  sleep,
  start,
  stripAnsi,
  tablesIn,
  useSqliteFile,
  waitFor,
  type Dialect,
  type Pm,
  type Running,
} from '../cli-project/lib.js';

const temp = beginRun('saase2e');

function listArg<T extends string>(flag: string, all: T[]): T[] {
  const i = process.argv.indexOf(flag);
  const v = i >= 0 ? process.argv[i + 1] : 'all';
  if (v === 'all') return all;
  if ((all as string[]).includes(v)) return [v as T];
  throw new Error(`Usage: ${flag} ${all.join('|')}|all`);
}
const optArg = (flag: string): string | undefined => {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const UNTIL = Number(optArg('--until') ?? '99');
const REUSE = optArg('--reuse');

// Screenshots and log copies outlive the run's temp folder.
const SHOTS = join(tmpdir(), 'saas-e2e-shots');
rmSync(SHOTS, { recursive: true, force: true });
mkdirSync(SHOTS, { recursive: true });

/** The registry the proof installs from: the real `registry/` folder, nothing added. */
async function buildRealRegistry(): Promise<string> {
  const { buildRegistry } = await import('../../../src/cli/registry/build.js');
  const root = temp.dir('registry');
  const from = join(root, 'src');
  await mkdir(from, { recursive: true });
  const skip = (p: string): boolean => !p.split('/').some(s => s === 'node_modules');
  for (const dir of ['modules', 'providers', 'stacks']) {
    await cp(join(REPO, 'registry', dir), join(from, dir), { recursive: true, filter: skip });
  }
  const out = join(root, 'registry');
  await buildRegistry({ from, out });
  return out;
}

type Status = 'ok' | 'FAIL' | 'WORKED AROUND' | 'SKIP';
interface Outcome {
  step: string;
  status: Status;
  ms: number;
  detail: string;
}

const origin = (port: number): string => `http://127.0.0.1:${port}`;

async function until<T>(
  what: string,
  fn: () => Promise<T | undefined | false | null> | T | undefined | false | null,
  timeoutMs = 20_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const found = await fn();
      if (found) return found;
    } catch (err) {
      last = err;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out waiting for ${what}${last ? ` (last error: ${(last as Error).message})` : ''}`
      );
    }
    await sleep(100);
  }
}

interface User {
  name: string;
  email: string;
  password: string;
  id: string;
  context: BrowserContext;
  page: Page;
}

const PASSWORD = 'Correct-Horse-Battery-9';
const NEW_PASSWORD = 'Another-Staple-Battery-7';
const ACME = 'Acme';
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const norm = (s: string): string => s.replace(/[\s  ]+/g, ' ').trim();

async function runCombination(dialect: Dialect, pm: Pm, slot: number, registry: string) {
  const outcomes: Outcome[] = [];
  const base = 37400 + slot * 10;
  const ports = { api: base, health: base + 1, web: base + 2, worker: base + 3 };
  const api = origin(ports.api);
  const web = origin(ports.web);
  const tag = `${pm}/${dialect}`;
  const parent = temp.dir(`${pm}-${dialect}`);
  await mkdir(parent, { recursive: true });
  const db = `ws_saase2e_${pm}_${dialect}`;
  temp.onCleanup(() => dropDatabase(dialect, db));
  const running: Running[] = [];
  const apiLogs: Running[] = [];
  const workerLogs: Running[] = [];
  const webLogs: Running[] = [];
  let apiProc: Running | undefined;
  let workerProc: Running | undefined;
  let webProc: Running | undefined;
  let root = REUSE ?? '';
  let webDir = '';
  let apiDir = '';
  let browser: Browser | undefined;
  const users: User[] = [];
  const consoleProblems: string[] = [];
  const apiEnv = { API_INTERNAL_URL: api, NEXT_TELEMETRY_DISABLED: '1' };
  const shotDir = join(SHOTS, tag.replace('/', '-'));
  mkdirSync(shotDir, { recursive: true });

  // ---- step bookkeeping ----------------------------------------------------------------------

  let currentStep = '';
  const notes: string[] = [];
  const marks: { id: string; api: number; worker: number; web: number }[] = [];
  let knownNotes: string[] = [];
  /** Steps in which the scenario provokes 4xx responses on purpose (the browser logs each one). */
  const allow4xx = new Set<string>();
  /** Records that the product failed here and the test went on by other means. */
  const known = (id: string, what: string): void => {
    knownNotes.push(`${id}: ${what}`);
    console.log(`  !! ${id} (worked around): ${what}`);
  };

  const savedFailure = async (id: string): Promise<string> => {
    const saved: string[] = [];
    for (const u of users) {
      const stem = join(shotDir, `failure-${id.replace(/\W+/g, '_')}-${u.name}`);
      try {
        await u.page.screenshot({ path: `${stem}.png`, fullPage: true });
        await writeFile(`${stem}.html`, await u.page.content());
        saved.push(`${stem}.png (${u.page.url()})`);
      } catch {
        /* the page is gone */
      }
    }
    return saved.length ? `\nsaved: ${saved.join('\n       ')}` : '';
  };

  const step = async (
    id: string,
    name: string,
    fn: () => Promise<string | void>
  ): Promise<boolean> => {
    const t0 = Date.now();
    currentStep = id;
    knownNotes = [];
    marks.push({
      id,
      api: logOf(apiLogs).length,
      worker: logOf(workerLogs).length,
      web: logOf(webLogs).length,
    });
    const fmt = (): string => ((Date.now() - t0) / 1000).toFixed(1);
    try {
      const detail = (await fn()) ?? '';
      const worked = knownNotes.length > 0;
      const text = [detail, ...knownNotes].filter(Boolean).join(' | ');
      outcomes.push({
        step: `${id} ${name}`,
        status: worked ? 'WORKED AROUND' : 'ok',
        ms: Date.now() - t0,
        detail: text,
      });
      console.log(
        `  ${worked ? 'WORK' : 'ok  '} ${id} ${name} (${fmt()}s)${text ? ` - ${text}` : ''}`
      );
      return true;
    } catch (err) {
      const msg =
        (err instanceof Error ? err.message : String(err)) +
        (knownNotes.length ? `\nalso worked around: ${knownNotes.join('; ')}` : '') +
        (await savedFailure(id));
      outcomes.push({ step: `${id} ${name}`, status: 'FAIL', ms: Date.now() - t0, detail: msg });
      console.log(`  FAIL ${id} ${name} (${fmt()}s)\n${msg.replace(/^/gm, '       ')}`);
      return false;
    }
  };
  const skip = (id: string, name: string, why: string): void => {
    outcomes.push({ step: `${id} ${name}`, status: 'SKIP', ms: 0, detail: why });
    console.log(`  SKIP ${id} ${name}: ${why}`);
  };

  /** Runs every check and reports all that failed, not just the first. */
  const collect = () => {
    const problems: string[] = [];
    return {
      soft(what: string, fn: () => void) {
        try {
          fn();
        } catch (err) {
          problems.push(`${what}: ${(err as Error).message}`);
        }
      },
      async softAsync(what: string, fn: () => Promise<void>) {
        try {
          await fn();
        } catch (err) {
          problems.push(`${what}: ${(err as Error).message}`);
        }
      },
      done() {
        check(problems.length === 0, problems.join('\n---\n'));
      },
    };
  };

  // ---- processes and logs --------------------------------------------------------------------

  const logOf = (list: Running[]): string => stripAnsi(list.map(p => p.output()).join('\n'));
  const tsx = (): string => bin(root, 'apps/api', 'tsx');
  const startApi = async (): Promise<void> => {
    apiProc = start(tsx(), ['--env-file=../../.env', 'src/api.ts'], apiDir, {
      PORT: String(ports.api),
      HEALTH_PORT: String(ports.health),
    });
    running.push(apiProc);
    apiLogs.push(apiProc);
    await waitFor(`${api}/health/ready`, apiProc, 'api');
  };
  const startWorker = async (): Promise<void> => {
    workerProc = start(tsx(), ['--env-file=../../.env', 'src/worker.ts'], apiDir, {
      HEALTH_PORT: String(ports.worker),
    });
    running.push(workerProc);
    workerLogs.push(workerProc);
    await waitFor(`${origin(ports.worker)}/health`, workerProc, 'worker');
  };
  const startWeb = async (): Promise<void> => {
    webProc = start(pm, ['run', 'start'], webDir, {
      ...apiEnv,
      WEB_PORT: String(ports.web),
      WEB_HOST: '127.0.0.1',
    });
    running.push(webProc);
    webLogs.push(webProc);
    await waitFor(`${web}/login`, webProc, 'web');
  };
  const stopProc = async (p: Running | undefined, url: string): Promise<void> => {
    if (!p) return;
    killGroup(p);
    for (let i = 0; i < 60; i++) {
      const up = await fetch(url).then(
        () => true,
        () => false
      );
      if (!up) return;
      await sleep(100);
    }
    throw new Error(`still answering on ${url} after being killed`);
  };
  const stopBackend = async (): Promise<void> => {
    await stopProc(apiProc, `${api}/health/ready`);
    await stopProc(workerProc, `${origin(ports.worker)}/health`);
    apiProc = workerProc = undefined;
  };
  const stopWeb = async (): Promise<void> => {
    await stopProc(webProc, `${web}/login`);
    webProc = undefined;
  };
  const startAll = async (): Promise<void> => {
    await startApi();
    await startWorker();
    await startWeb();
  };

  const nextBuild = (): void => {
    try {
      execFileSync(bin(root, 'apps/web', 'next'), ['build'], {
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

  /** Lines in a log that are warnings or errors (the api, worker and web all log through these). */
  const BAD_LINE =
    /\b(WARN|WARNING|ERROR|FATAL)\b|\[Better Auth\]|BetterAuthError|unhandled|⨯|Error:|Warning:/i;
  const badLines = (log: string, ignore: RegExp[] = []): string[] =>
    log.split('\n').filter(l => BAD_LINE.test(l) && !ignore.some(re => re.test(l)));

  // ---- mail (mail-console prints to the worker log) -------------------------------------------

  /** Every console mail to `email` whose subject matches, in the order logged: [subject, link]. */
  const mailsTo = (email: string, subject: RegExp): [string, string][] => {
    const out = logOf(workerLogs);
    // One log line per mail line, each with the logger's prefix; the link is in the body.
    const re = new RegExp(
      `to:\\s+${escapeRe(email)}\\s[\\s\\S]{0,200}?subject:\\s*([^\\n]*)\\n[\\s\\S]{0,800}?(https?://[^\\s"',]+)`,
      'g'
    );
    return [...out.matchAll(re)].filter(m => subject.test(m[1]!)).map(m => [m[1]!, m[2]!]);
  };
  /** The link in the next mail to `email` that is newer than the `seen` earlier ones. */
  const nextMail = async (email: string, subject: RegExp, seen: number): Promise<string> =>
    until(
      `a mail to ${email} (${subject}) in the worker log`,
      () => mailsTo(email, subject)[seen]?.[1],
      30_000
    ).catch(err => {
      throw new Error(
        `${(err as Error).message}\nWorker log tail:\n${logOf(workerLogs).slice(-2500)}`
      );
    });
  const mailCount = (email: string, subject: RegExp): number => mailsTo(email, subject).length;

  // ---- browser helpers -----------------------------------------------------------------------

  const newUser = async (name: string): Promise<User> => {
    const context = await browser!.newContext({
      baseURL: web,
      viewport: { width: 1280, height: 800 },
    });
    context.setDefaultTimeout(20_000);
    const page = await context.newPage();
    page.on('console', m => {
      const text = m.text();
      const type = m.type();
      if (type !== 'error' && type !== 'warning' && !/hydrat/i.test(text)) return;
      if (
        allow4xx.has(currentStep) &&
        /Failed to load resource: the server responded with a status of 4\d\d/.test(text)
      )
        return;
      consoleProblems.push(
        `[${name}] step ${currentStep} console.${type}: ${text} (${page.url()})`
      );
    });
    page.on('pageerror', err =>
      consoleProblems.push(`[${name}] step ${currentStep} uncaught: ${err.message}`)
    );
    const u: User = {
      name,
      email: `${name.toLowerCase()}@example.test`,
      password: PASSWORD,
      id: '',
      context,
      page,
    };
    users.push(u);
    return u;
  };

  // All message keys of the project, to spot one rendered raw.
  const messageKeys = (): string[] => {
    const keys = new Set<string>();
    const dirs = [join(root, 'apps/web/messages')];
    for (const kind of ['modules']) {
      const top = join(root, kind);
      if (!existsSync(top)) continue;
      for (const m of readdirSync(top)) dirs.push(join(top, m, 'web/messages'));
    }
    for (const d of dirs) {
      const f = join(d, 'en.json');
      if (existsSync(f))
        for (const k of Object.keys(JSON.parse(readFileSync(f, 'utf8')))) keys.add(k);
    }
    return [...keys];
  };

  const RAW_CODES =
    /\b(already_subscribed|already_canceling|not_canceling|not_subscribed|same_plan|unknown_plan|provider_mismatch|not_available|no_customer|plan_required|unauthenticated|forbidden|invalid_credentials|last_owner|personal_org|invite_expired|invite_revoked|invite_accepted|not_found|rate_limited)\b/;

  /** One h1, named controls, and no raw key, `undefined` or error code in what the page shows. */
  const audit = async (page: Page, where: string): Promise<void> => {
    // The shell shows a loading state (role="status", aria-busy) while a page's data streams in;
    // it has no heading by design, so the page is audited once that state is gone.
    await until(
      `${where}: the page to finish loading`,
      async () => (await page.locator('[role="status"][aria-busy="true"]').count()) === 0
    );
    const h1 = await page.locator('h1').count();
    check(h1 === 1, `${where}: expected one h1, found ${h1}`);
    const unnamed = await page.evaluate(() => {
      const bad: string[] = [];
      const controls = document.querySelectorAll(
        'input:not([type=hidden]), textarea, select, button, [role=combobox], [role=menuitem]'
      );
      for (const el of controls) {
        if (el.closest('[aria-hidden="true"]')) continue;
        const labeled =
          (el as HTMLInputElement).labels?.length ||
          el.getAttribute('aria-label') ||
          el.getAttribute('aria-labelledby');
        const text = (el.textContent ?? '').trim();
        const needsLabel = el.matches('input, textarea, select');
        if (needsLabel ? !labeled : !labeled && !text) bad.push(el.outerHTML.slice(0, 120));
      }
      return bad;
    });
    check(
      unnamed.length === 0,
      `${where}: controls without an accessible name:\n${unnamed.join('\n')}`
    );
    const body = await page.locator('body').innerText();
    const raw = messageKeys().filter(k => body.includes(k));
    check(raw.length === 0, `${where}: raw message keys on the page: ${raw.join(', ')}`);
    check(
      !/\b(undefined|NaN|\[object Object\])\b/.test(body),
      `${where}: "undefined", "NaN" or "[object Object]" is shown:\n${body.slice(0, 400)}`
    );
    const code = RAW_CODES.exec(body);
    check(!code, `${where}: a raw error code is shown (${code?.[0]})`);
  };

  // A document load throws this away; client-side navigation keeps it.
  const MARK = '__stacksSaasDocument';
  const mark = async (p: Page): Promise<void> => {
    await p.evaluate(key => ((window as any)[key] = 'kept'), MARK);
  };
  const kept = (p: Page): Promise<boolean> =>
    p.evaluate(key => (window as any)[key] === 'kept', MARK).catch(() => false);
  const pathOf = (p: Page): string => new URL(p.url()).pathname;

  const hydrated = async (p: Page): Promise<void> => {
    await p.waitForFunction(() => {
      const main = document.querySelector('main');
      return !!main && Object.keys(main).some(k => k.startsWith('__reactFiber'));
    });
    await mark(p);
  };

  /** A full document load of `path`; fails unless it answers 200. */
  const visit = async (u: User, path: string, options: { audit?: boolean } = {}): Promise<void> => {
    const response = await u.page.goto(path.startsWith('http') ? path : web + path);
    check(response && response.status() === 200, `${u.name} GET ${path}: ${response?.status()}`);
    await hydrated(u.page);
    if (options.audit !== false) await audit(u.page, `${u.name} ${path}`);
  };

  /** Moves the way a person does once the app is open: by clicking a link the shell draws. */
  const to = async (u: User, path: string, options: { audit?: boolean } = {}): Promise<void> => {
    const page = u.page;
    check(await kept(page), `no client-side navigation to ${path}: ${u.name} has no open document`);
    const click = async (href: string) => {
      await page.locator(`a[href="${href}"]:visible`).first().click();
      await page.waitForURL(url => url.pathname === href);
    };
    if (pathOf(page) !== path) {
      if ((await page.locator(`a[href="${path}"]:visible`).count()) > 0) await click(path);
      else if (path.startsWith('/settings/')) {
        if (pathOf(page) !== '/settings') await click('/settings');
        await click(path);
      } else throw new Error(`${u.name} on ${pathOf(page)} has no link to ${path}`);
    }
    await until(`one heading on ${path}`, async () => (await page.locator('h1').count()) === 1);
    check(await kept(page), `moving to ${path} replaced the document instead of navigating`);
    if (options.audit !== false) await audit(page, `${u.name} ${path} (client-side)`);
  };

  const switcher = (p: Page): Locator => p.getByRole('button', { name: /Switch organization$/ });
  const currentOrg = async (p: Page): Promise<string> => (await switcher(p).innerText()).trim();
  const expectOrg = (u: User, name: string) =>
    until(
      `${u.name}'s switcher to show "${name}"`,
      async () => (await currentOrg(u.page)) === name
    );
  const pickOrg = async (u: User, name: string): Promise<void> => {
    await switcher(u.page).click();
    await u.page.getByRole('menu').waitFor({ state: 'visible' });
    await u.page
      .getByRole('menuitem')
      .filter({ hasText: new RegExp(`^${escapeRe(name)}`) })
      .first()
      .click();
    await expectOrg(u, name);
  };
  const menuOrgs = async (u: User): Promise<string[]> => {
    await switcher(u.page).click();
    await u.page.getByRole('menu').waitFor({ state: 'visible' });
    const items = await u.page.getByRole('menuitem').allInnerTexts();
    await u.page.keyboard.press('Escape');
    await u.page.getByRole('menu').waitFor({ state: 'hidden' });
    return items.map(i => i.trim());
  };
  const seen = (p: Page, value: string | RegExp) =>
    until(`"${String(value)}" on ${p.url()}`, () => p.getByText(value).first().isVisible());
  const row = (p: Page, value: string): Locator => p.locator('tr', { hasText: value });
  const mainText = async (p: Page): Promise<string> => norm(await p.locator('main').innerText());

  const field = (p: Page, label: string | RegExp) => p.getByLabel(label);
  const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true });
  const expectPath = async (p: Page, path: string): Promise<void> => {
    try {
      await p.waitForURL(url => url.pathname === path, { timeout: 20_000 });
    } catch {
      throw new Error(
        `expected to be at ${path}, but at ${p.url()}\n${(await p.locator('body').innerText()).slice(0, 400)}`
      );
    }
  };

  const register = async (u: User): Promise<void> => {
    await field(u.page, 'Name').fill(u.name);
    await field(u.page, 'Email').fill(u.email);
    await field(u.page, 'Password').fill(u.password);
    await button(u.page, 'Create account').click();
  };
  const login = async (u: User, password = u.password): Promise<void> => {
    await field(u.page, 'Email').fill(u.email);
    await field(u.page, 'Password').fill(password);
    await button(u.page, 'Sign in').click();
  };
  const signOut = async (u: User): Promise<void> => {
    await u.page.getByRole('button', { name: 'Account menu' }).click();
    await u.page.getByRole('menuitem', { name: 'Sign out' }).click();
    await expectPath(u.page, '/login');
  };

  /** The api through the web origin, with the user's cookies: what the browser's own calls do. */
  const apiCall = async (u: User, method: string, path: string, data?: unknown) => {
    const res = await u.context.request.fetch(`${web}/api${path}`, { method, data });
    const text = await res.text();
    let body: any = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* not json */
    }
    return { status: res.status(), body };
  };
  const session = async (u: User) => (await apiCall(u, 'GET', '/stack/session')).body.data;

  /** Settings side list as {group heading: [panel names]}. */
  const settingsGroups = (p: Page): Promise<Record<string, string[]>> =>
    p.evaluate(() => {
      const nav = document.querySelector('nav[aria-label="Settings sections"]');
      const out: Record<string, string[]> = {};
      nav?.querySelectorAll('h2').forEach(h => {
        const box = h.parentElement!;
        out[(h.textContent ?? '').trim()] = [...box.querySelectorAll('a')].map(a =>
          (a.textContent ?? '').trim()
        );
      });
      return out;
    });
  const sameGroups = (got: Record<string, string[]>, want: Record<string, string[]>): boolean => {
    const s = (g: Record<string, string[]>) =>
      JSON.stringify(
        Object.keys(g)
          .sort()
          .map(k => [k.toLowerCase(), [...g[k]!].sort()])
      );
    return s(got) === s(want);
  };

  const currentPlan = async (p: Page): Promise<string> =>
    norm(await p.locator('[data-testid=current-plan]').first().innerText());
  const planName = (p: Page): Promise<string | null> =>
    p.locator('li[data-current=true]').first().getAttribute('data-plan');
  const card = (p: Page): Locator => p.locator('[data-billing-card]');
  const dashboard = async (u: User): Promise<void> => {
    if (pathOf(u.page) !== '/') await to(u, '/');
  };

  console.log(`\n[${tag}] working in ${parent}${REUSE ? ` (reusing ${REUSE})` : ''}`);
  try {
    // ---- setup: create, install, migrate, build, start (needed by step 1) --------------------
    let created = false;
    let alice!: User;
    let bob!: User;

    let setupDoctor = '';
    const setup = async (): Promise<void> => {
      if (!REUSE) {
        const t0 = Date.now();
        const r = cli(
          [
            'create',
            'acme-app',
            '--stack',
            'saas',
            '--database',
            dialect,
            '--pm',
            pm,
            '--registry',
            registry,
            '--link',
            '--link-moro',
            MORO,
            '--link-client',
            CLIENT,
          ],
          parent
        );
        check(
          r.code === 0,
          `create exited ${r.code}\n${stripAnsi(r.out).slice(-3000)}\n${stripAnsi(r.err).slice(-3000)}`
        );
        root = join(parent, 'acme-app');
        console.log(`  create + install: ${((Date.now() - t0) / 1000).toFixed(0)}s`);
      }
      webDir = join(root, 'apps/web');
      apiDir = join(root, 'apps/api');
      created = true;
    };

    // Step 1 includes the setup, so a failure to create or build is reported against it.
    const t1 = Date.now();
    let step1Problems: ReturnType<typeof collect> | undefined;
    const ok1 = await step(
      '1',
      'fresh project: create, install, health, no startup noise',
      async () => {
        await setup();
        const p = collect();
        step1Problems = p;
        p.soft('gen --check', () => {
          const g = cliOk(['gen', '--check'], root);
          check(/nothing to do/i.test(g), `gen --check reported work:\n${g}`);
        });
        p.soft('doctor', () => {
          const d = cli(['doctor'], root);
          setupDoctor = stripAnsi(d.out + d.err);
          check(
            d.code === 0 && /All checks passed/.test(setupDoctor),
            `doctor output:\n${setupDoctor}`
          );
        });
        p.soft('status', () => {
          const s = cliOk(['status'], root);
          check(/No changes/.test(s), `status reported changes on a fresh project:\n${s}`);
        });
        p.soft('tsc apps/api', () => sh(bin(root, 'apps/api', 'tsc'), ['--noEmit'], apiDir));
        p.soft('tsc apps/web', () => sh(bin(root, 'apps/web', 'tsc'), ['--noEmit'], webDir));

        if (dialect === 'sqlite') useSqliteFile(db, join(root, 'data/app.db'));
        await resetDatabase(dialect, db);
        await setEnv(root, {
          ...databaseEnv(dialect, db),
          PORT: String(ports.api),
          HEALTH_PORT: String(ports.worker),
          API_INTERNAL_URL: api,
          // Links in mail and the origin Better Auth trusts are the web app's address.
          APP_URL: web,
        });
        cliOk(['migrate'], root);
        if (!REUSE) nextBuild();
        check(
          existsSync(join(webDir, '.next/standalone/apps/web/server.js')),
          'no standalone server'
        );
        await startAll();
        browser = await chromium.launch();

        const ready = await json(`${api}/api/health/ready`);
        p.soft('/api/health/ready', () =>
          check(ready.status === 200, `GET ${api}/api/health/ready answered ${ready.status}`)
        );
        const bad = [
          ...badLines(logOf(apiLogs)).map(l => `api: ${l}`),
          ...badLines(logOf(workerLogs)).map(l => `worker: ${l}`),
          ...badLines(logOf(webLogs)).map(l => `web: ${l}`),
        ];
        p.soft('startup logs', () =>
          check(bad.length === 0, `warnings or errors at startup:\n${bad.join('\n')}`)
        );
        p.done();
        return `setup ${((Date.now() - t1) / 1000).toFixed(0)}s`;
      }
    );
    if (!created || !browser || !apiProc || !webProc) {
      skip('2-15', 'everything after step 1', 'create, build or start failed');
      return { tag, outcomes };
    }
    void ok1;
    void step1Problems;

    alice = await newUser('Alice');
    bob = await newUser('Bob');
    let acmeId = '';
    let alicePersonalId = '';
    let bobPersonalId = '';
    const last = () => UNTIL;

    // ---- 2 ------------------------------------------------------------------------------------
    if (last() >= 2)
      await step(
        '2',
        'signed out: / redirects to login, /pricing is public with the plans',
        async () => {
          const res = await alice.page.goto('/');
          check(res?.status() === 200, `GET / signed out gave ${res?.status()}`);
          await expectPath(alice.page, '/login');
          check(
            new URL(alice.page.url()).searchParams.get('next') === '/',
            `the login page was not given next=/: ${alice.page.url()}`
          );
          await hydrated(alice.page);
          await audit(alice.page, 'login');
          await visit(alice, '/pricing');
          const t = await mainText(alice.page);
          for (const plan of ['Free', 'Pro', 'Team'])
            check(t.includes(plan), `no ${plan} on /pricing:\n${t}`);
          check(
            (await alice.page.locator('li[data-plan]').count()) === 3,
            `expected 3 plans on /pricing, found ${await alice.page.locator('li[data-plan]').count()}`
          );
          check(
            pathOf(alice.page) === '/pricing' && (await alice.page.locator('aside').count()) === 0,
            'pricing is not a plain public page'
          );
        }
      );

    // ---- 3 ------------------------------------------------------------------------------------
    if (last() >= 3)
      await step(
        '3',
        'Alice registers, lands signed in on the dashboard; session and billing card',
        async () => {
          await alice.page.goto('/');
          await expectPath(alice.page, '/login');
          await hydrated(alice.page);
          await alice.page.getByRole('link', { name: 'Create one' }).click();
          await expectPath(alice.page, '/register');
          await register(alice);
          await expectPath(alice.page, '/');
          await hydrated(alice.page);
          await audit(alice.page, 'Alice /');
          await expectOrg(alice, 'Alice');
          await until('the billing card', () => card(alice.page).first().isVisible());
          const cardText = norm(await card(alice.page).first().innerText());
          check(/Free/.test(cardText), `the billing card does not show the free plan: ${cardText}`);
          const s = await session(alice);
          check(s?.user?.email === alice.email, `session user: ${JSON.stringify(s)}`);
          alice.id = s.user.id;
          check(s.org?.role === 'owner', `session org role: ${JSON.stringify(s.org)}`);
          alicePersonalId = s.org.id;
          const perms: string[] = s.permissions ?? [];
          const has = (p: string): boolean =>
            perms.includes(p) || perms.includes('*') || perms.includes(`${p.split(':')[0]}:*`);
          for (const need of [
            'org:read',
            'org:manage',
            'org:invite',
            'billing:read',
            'billing:manage',
          ])
            check(has(need), `permissions lack ${need}: ${JSON.stringify(perms)}`);
          check(
            !perms.includes('jobs:read') && !perms.includes('jobs:*'),
            `permissions include jobs:read: ${JSON.stringify(perms)}`
          );
          return `permissions ${JSON.stringify(perms)}`;
        }
      );

    // ---- 4 ------------------------------------------------------------------------------------
    if (last() >= 4)
      await step('4', 'settings panels for an owner; no Background jobs', async () => {
        await to(alice, '/settings');
        const groups = await settingsGroups(alice.page);
        check(
          sameGroups(groups, {
            Personal: ['Account'],
            Organization: ['Organization', 'Members', 'Invites', 'Billing'],
          }),
          `settings groups: ${JSON.stringify(groups)}`
        );
        check(
          (await alice.page.getByRole('link', { name: /Background jobs/ }).count()) === 0,
          'a Background jobs link is shown to an ordinary owner'
        );
      });

    // ---- 5 ------------------------------------------------------------------------------------
    if (last() >= 5)
      await step(
        '5',
        'Acme: create, own subscription, subscribe to pro, dashboard and invoices',
        async () => {
          await to(alice, '/orgs');
          await alice.page.getByLabel('Organization name').fill(ACME);
          await alice.page.getByRole('button', { name: 'Create organization' }).click();
          await expectOrg(alice, ACME);
          acmeId = (await session(alice)).org.id;
          check(
            acmeId && acmeId !== alicePersonalId,
            'the session is not for the new organization'
          );

          await to(alice, '/settings/billing');
          const free = await currentPlan(alice.page);
          check(/Free/.test(free), `Acme's billing does not show the free plan: ${free}`);
          check(
            /No payment is taken/.test(await mainText(alice.page)),
            'no mock-mode notice on the billing page'
          );
          await alice.page.getByRole('button', { name: 'Subscribe to Pro' }).click();
          await until(
            'Pro to be the current plan',
            async () => (await planName(alice.page)) === 'pro'
          );
          await until(
            'one invoice',
            async () => (await alice.page.locator('tr[data-invoice]').count()) === 1
          );
          await to(alice, '/');
          const t = norm(await card(alice.page).first().innerText());
          check(/Pro/.test(t), `the dashboard card does not show Pro: ${t}`);

          // The subscription belongs to Acme: her personal organization is still on the free plan.
          await pickOrg(alice, 'Alice');
          await until('the personal card', async () =>
            /Free/.test(norm(await card(alice.page).first().innerText()))
          );
          await to(alice, '/settings/billing');
          check(
            /Free/.test(await currentPlan(alice.page)) &&
              (await alice.page.locator('tr[data-invoice]').count()) === 0,
            `the personal organization's billing is not separate from Acme's: ${await currentPlan(alice.page)}`
          );
          await pickOrg(alice, ACME);
          await until('Pro again in Acme', async () => (await planName(alice.page)) === 'pro');
        }
      );

    // ---- 6 ------------------------------------------------------------------------------------
    let bobLink = '';
    if (last() >= 6)
      await step(
        '6',
        'Alice invites Bob; the link is in the worker log (mail-console)',
        async () => {
          const before = mailCount(bob.email, /invited/);
          await to(alice, '/settings/invites');
          await alice.page.getByLabel('Email address').fill(bob.email);
          await alice.page.getByRole('button', { name: 'Send invite' }).click();
          await until('Bob among the pending invites', () =>
            row(alice.page, bob.email).isVisible()
          );
          check(
            (await row(alice.page, bob.email).innerText()).includes('Member'),
            'the pending invite does not show the role'
          );
          bobLink = await nextMail(bob.email, /invited to join Acme/, before);
          check(
            bobLink.startsWith(`${web}/invites/accept?token=`),
            `unexpected invite link ${bobLink}`
          );
          return bobLink.slice(0, 60);
        }
      );

    // ---- 7 ------------------------------------------------------------------------------------
    if (last() >= 7)
      await step(
        '7',
        'Bob opens the invite signed out, registers, returns, accepts; member view',
        async () => {
          const p = collect();
          marks.push({
            id: '7 signed-out visit of the invite link',
            api: logOf(apiLogs).length,
            worker: logOf(workerLogs).length,
            web: logOf(webLogs).length,
          });
          await bob.page.goto(bobLink);
          await expectPath(bob.page, '/login');
          const next = new URL(bob.page.url()).searchParams.get('next');
          p.soft('login keeps the invite', () =>
            check(next?.startsWith('/invites/accept') === true, `the login page next=${next}`)
          );
          await hydrated(bob.page);
          await bob.page.getByRole('link', { name: 'Create one' }).click();
          await expectPath(bob.page, '/register');
          const regNext = new URL(bob.page.url()).searchParams.get('next');
          p.soft('register keeps the invite', () =>
            check(
              regNext?.startsWith('/invites/accept') === true,
              `"Create one" dropped the invite: /register has next=${regNext}`
            )
          );
          await hydrated(bob.page);
          await register(bob);
          await expectPath(bob.page, '/invites/accept');
          await hydrated(bob.page);
          bob.id = (await session(bob)).user.id;
          bobPersonalId = (await session(bob)).org.id;
          await seen(bob.page, `invited to join ${ACME} as Member`);
          await audit(bob.page, 'Bob invite');
          await bob.page.getByRole('button', { name: 'Accept invitation' }).click();
          await seen(bob.page, `You joined ${ACME}`);
          await expectOrg(bob, ACME);

          await dashboard(bob).catch(() => bob.page.goto('/'));
          await visit(bob, '/settings');
          const groups = await settingsGroups(bob.page);
          p.soft('member settings panels', () =>
            check(
              sameGroups(groups, { Personal: ['Account'], Organization: ['Members', 'Billing'] }),
              `member settings groups: ${JSON.stringify(groups)}`
            )
          );
          await to(bob, '/settings/members');
          check(
            (await row(bob.page, alice.email).count()) === 1,
            'Bob does not see Alice among the members'
          );
          check(
            (await row(bob.page, bob.email).count()) === 1,
            'Bob does not see himself among the members'
          );
          const combos = await bob.page.getByRole('combobox').count();
          const removes = await bob.page.getByRole('button', { name: /^Remove / }).count();
          p.soft('no role or remove controls', () =>
            check(
              combos === 0 && removes === 0,
              `${combos} role selects, ${removes} remove buttons`
            )
          );

          await to(bob, '/settings/billing');
          const t = await mainText(bob.page);
          p.soft('billing is read-only', () => {
            check(/Pro/.test(t), `Bob does not see Acme's plan:\n${t.slice(0, 300)}`);
            check(
              !/Subscribe to|Switch to|Cancel subscription|Resume subscription|Manage payment/.test(
                t
              ),
              `manage controls are shown to a member:\n${t.slice(0, 500)}`
            );
          });

          await visit(bob, '/settings/invites');
          const inv = await mainText(bob.page);
          p.soft('invites panel closed to a member', () =>
            check(
              inv.includes('You cannot manage invites') && !/Send invite/.test(inv),
              `Bob's /settings/invites says:\n${inv.slice(0, 300)}`
            )
          );
          await visit(bob, '/settings/organization');
          const org = await mainText(bob.page);
          p.soft('organization panel closed to a member', () =>
            check(
              org.includes('You cannot change this organization') && !/Save name/.test(org),
              `Bob's /settings/organization says:\n${org.slice(0, 300)}`
            )
          );

          allow4xx.add('7');
          const refusals: [string, string, unknown?][] = [
            [
              'POST',
              `/tenancy/orgs/${acmeId}/invites`,
              { email: 'x@example.test', role: 'member' },
            ],
            ['GET', `/tenancy/orgs/${acmeId}/invites`],
            ['PATCH', `/tenancy/orgs/${acmeId}`, { name: 'Hijack' }],
            ['POST', '/billing/change-plan', { plan: 'team' }],
            ['POST', '/billing/cancel', {}],
          ];
          for (const [method, path, data] of refusals) {
            const r = await apiCall(bob, method, path, data);
            p.soft(`${method} ${path} is refused`, () =>
              check(r.status === 403, `answered ${r.status} ${JSON.stringify(r.body)}`)
            );
          }
          p.done();
        }
      );

    // ---- 8 ------------------------------------------------------------------------------------
    if (last() >= 8)
      await step(
        '8',
        'Alice promotes Bob to admin; Bob invites and manages billing; Alice sees it',
        async () => {
          const p = collect();
          await to(alice, '/settings/members');
          await alice.page.getByRole('combobox', { name: 'Role of Bob' }).click();
          await alice.page.getByRole('option', { name: 'Admin' }).click();
          await until('Bob shown as admin', async () =>
            /Admin/.test(
              await alice.page.getByRole('combobox', { name: 'Role of Bob' }).innerText()
            )
          );
          // Bob opens settings by its link, with no page load: the shell must pick up the new role.
          await mark(bob.page);
          await bob.page.getByRole('link', { name: 'Settings' }).first().click();
          await expectPath(bob.page, '/settings');
          check(await kept(bob.page), 'opening settings replaced the document');
          await until('the admin panels after promotion', async () =>
            (await settingsGroups(bob.page)).Organization?.includes('Invites')
          );
          const groups = {};
          const g2 = await settingsGroups(bob.page);
          p.soft('admin settings panels', () =>
            check(
              sameGroups(g2, {
                Personal: ['Account'],
                Organization: ['Organization', 'Members', 'Invites', 'Billing'],
              }),
              `admin settings groups: ${JSON.stringify(g2)} (before: ${JSON.stringify(groups)})`
            )
          );
          await to(bob, '/settings/invites');
          const before = mailCount('carol@example.test', /invited/);
          await bob.page.getByLabel('Email address').fill('carol@example.test');
          await bob.page.getByRole('button', { name: 'Send invite' }).click();
          await until('Carol among the pending invites', () =>
            row(bob.page, 'carol@example.test').isVisible()
          );
          await nextMail('carol@example.test', /invited to join Acme/, before);

          await to(bob, '/settings/billing');
          check(
            (await bob.page.getByRole('button', { name: 'Switch to Team' }).count()) === 1,
            `Bob, now admin, has no "Switch to Team" button:\n${(await mainText(bob.page)).slice(0, 400)}`
          );
          await bob.page.getByRole('button', { name: 'Switch to Team' }).click();
          await until(
            'Team to be the current plan',
            async () => (await planName(bob.page)) === 'team'
          );

          await visit(alice, '/settings/billing');
          await until('Alice to see Team', async () => (await planName(alice.page)) === 'team');
          await to(alice, '/');
          check(
            /Team/.test(norm(await card(alice.page).first().innerText())),
            "Alice's dashboard card does not show Team"
          );
          p.done();
        }
      );

    // ---- 9 ------------------------------------------------------------------------------------
    if (last() >= 9)
      await step(
        '9',
        'Bob cannot remove Alice or make himself owner; Alice removes Bob',
        async () => {
          const p = collect();
          allow4xx.add('9');
          await to(bob, '/settings/members');
          await seen(bob.page, alice.email);
          check(
            (await bob.page.getByRole('button', { name: 'Remove Alice' }).count()) === 0,
            'Bob is offered a remove button for the owner'
          );
          check(
            (await bob.page.getByRole('combobox', { name: 'Role of Alice' }).count()) === 0,
            'Bob can change the owner'
          );
          const removeAlice = await apiCall(
            bob,
            'DELETE',
            `/tenancy/orgs/${acmeId}/members/${alice.id}`
          );
          p.soft('api refuses removing the owner', () =>
            check(removeAlice.status === 403, `DELETE owner answered ${removeAlice.status}`)
          );
          const selfOwner = await apiCall(
            bob,
            'PATCH',
            `/tenancy/orgs/${acmeId}/members/${bob.id}`,
            {
              role: 'owner',
            }
          );
          p.soft('api refuses making oneself owner', () =>
            check(selfOwner.status === 403, `PATCH self to owner answered ${selfOwner.status}`)
          );
          const demote = await apiCall(
            bob,
            'PATCH',
            `/tenancy/orgs/${acmeId}/members/${alice.id}`,
            {
              role: 'member',
            }
          );
          p.soft('api refuses demoting the owner', () =>
            check(demote.status === 403, `PATCH owner to member answered ${demote.status}`)
          );
          const own = bob.page.getByRole('combobox', { name: 'Role of Bob' });
          await own.click();
          await bob.page.getByRole('listbox').waitFor({ state: 'visible' });
          const options = await bob.page.getByRole('option').allInnerTexts();
          await bob.page.keyboard.press('Escape');
          await bob.page.getByRole('listbox').waitFor({ state: 'hidden' });
          p.soft('admin is not offered owner', () =>
            check(!options.some(o => /Owner/.test(o)), `Bob is offered ${JSON.stringify(options)}`)
          );

          await to(alice, '/settings/members');
          await alice.page.getByRole('button', { name: 'Remove Bob' }).click();
          await alice.page
            .getByRole('dialog')
            .getByRole('button', { name: 'Remove member' })
            .click();
          await until(
            'Bob to leave the members',
            async () => (await row(alice.page, bob.email).count()) === 0
          );

          // Bob's next request: Acme is gone and the shell falls back to his personal organization.
          await bob.page.reload();
          await hydrated(bob.page);
          await expectOrg(bob, 'Bob');
          const items = await menuOrgs(bob);
          p.soft('Acme is gone from the switcher', () =>
            check(
              !items.some(i => i.startsWith(ACME)),
              `Bob's switcher lists ${JSON.stringify(items)}`
            )
          );
          await to(bob, '/settings/billing');
          const t = await currentPlan(bob.page);
          p.soft("Bob's personal billing is free", () =>
            check(/Free/.test(t) && !/Team|Pro/.test(t), `Bob's personal billing shows: ${t}`)
          );
          const members = await apiCall(bob, 'GET', `/tenancy/orgs/${acmeId}/members`);
          p.soft('Bob can no longer read Acme', () =>
            check(
              members.status === 403 || members.status === 404,
              `Acme members as Bob answered ${members.status}`
            )
          );
          p.done();
        }
      );

    // ---- 10 -----------------------------------------------------------------------------------
    if (last() >= 10)
      await step(
        '10',
        'Bob resets his password from the forgot-password page; the old one stops working',
        async () => {
          allow4xx.add('10');
          await signOut(bob);
          await hydrated(bob.page);
          await bob.page.getByRole('link', { name: 'Forgot your password?' }).click();
          await expectPath(bob.page, '/forgot-password');
          await hydrated(bob.page);
          const before = mailCount(bob.email, /Reset your password/);
          await field(bob.page, 'Email').fill(bob.email);
          await button(bob.page, 'Send reset link').click();
          await seen(bob.page, 'Check your email');
          const link = await nextMail(bob.email, /Reset your password/, before);
          check(
            link.startsWith(`${web}/reset-password?token=`),
            `the reset link is ${link}, expected ${web}/reset-password?token=…`
          );
          await bob.page.goto(link);
          await hydrated(bob.page);
          await field(bob.page, 'New password').fill(NEW_PASSWORD);
          await field(bob.page, 'Confirm password').fill(NEW_PASSWORD);
          await button(bob.page, 'Set new password').click();
          await seen(bob.page, 'Password changed');

          await bob.page.goto('/login');
          await hydrated(bob.page);
          await login(bob, PASSWORD);
          await seen(bob.page, 'The email or password is not right.');
          await field(bob.page, 'Password').fill(NEW_PASSWORD);
          await button(bob.page, 'Sign in').click();
          await expectPath(bob.page, '/');
          bob.password = NEW_PASSWORD;
          await hydrated(bob.page);
          await expectOrg(bob, 'Bob');
        }
      );

    // ---- 11 -----------------------------------------------------------------------------------
    if (last() >= 11)
      await step(
        '11',
        'platform operator: verified address makes the jobs panel appear, for Alice only',
        async () => {
          const p = collect();
          allow4xx.add('11');
          await stopBackend();
          await setEnv(root, {
            AUTH_OPERATOR_EMAILS: alice.email,
            AUTH_REQUIRE_EMAIL_VERIFICATION: 'true',
          });
          await startApi();
          await startWorker();

          await visit(alice, '/settings');
          const g1 = await settingsGroups(alice.page);
          p.soft('no jobs panel before verification', () =>
            check(
              !Object.values(g1).flat().includes('Background jobs'),
              `an unverified operator sees Background jobs: ${JSON.stringify(g1)}`
            )
          );
          const early = await apiCall(alice, 'GET', '/queue-db/jobs');
          p.soft('jobs api refuses before verification', () =>
            check(early.status === 403, `GET /api/queue-db/jobs answered ${early.status}`)
          );

          const before = mailCount(alice.email, /Verify your email/);
          await to(alice, '/settings/account');
          await alice.page.getByRole('button', { name: 'Send verification email again' }).click();
          await seen(alice.page, 'a new link is on its way');
          const link = await nextMail(alice.email, /Verify your email/, before);
          check(
            link.startsWith(`${web}/verify-email?token=`),
            `the verification link is ${link}, expected ${web}/verify-email?token=…`
          );
          await alice.page.goto(link);
          await seen(alice.page, 'Email verified');

          await visit(alice, '/settings');
          const g2 = await settingsGroups(alice.page);
          check(
            Object.values(g2).flat().includes('Background jobs'),
            `Alice, a verified operator, has no Background jobs panel: ${JSON.stringify(g2)}`
          );
          await to(alice, '/settings/jobs');
          await alice.page.getByRole('heading', { level: 1, name: 'Background jobs' }).waitFor();
          for (const name of ['tenancy.send-invite', 'auth.send-email']) {
            await alice.page.getByLabel('Job name starts with').fill(name);
            await alice.page.getByRole('button', { name: 'Apply filters' }).click();
            await until(
              `rows for ${name}`,
              async () => (await alice.page.locator('tbody tr').count()) > 0
            );
            await sleep(300);
            const rows = await alice.page.locator('tbody tr').allInnerTexts();
            p.soft(`${name} jobs are done`, () => {
              check(rows.length > 0, `no ${name} jobs listed`);
              check(
                rows.every(r => r.includes(name) && /Done/.test(r)),
                `${name} rows: ${JSON.stringify(rows.map(norm))}`
              );
            });
          }
          const sessionNow = await session(alice);
          p.soft('session has jobs:read', () =>
            check(
              (sessionNow.permissions as string[]).some(x => x === 'jobs:read' || x === '*'),
              `permissions: ${JSON.stringify(sessionNow.permissions)}`
            )
          );

          // Bob was an organization admin earlier; an organization role never grants a platform one.
          await bob.page.reload();
          await hydrated(bob.page);
          await visit(bob, '/settings');
          const gb = await settingsGroups(bob.page);
          p.soft('Bob has no jobs panel', () =>
            check(
              !Object.values(gb).flat().includes('Background jobs'),
              `Bob sees Background jobs: ${JSON.stringify(gb)}`
            )
          );
          const bobJobs = await apiCall(bob, 'GET', '/queue-db/jobs');
          p.soft('jobs api refuses Bob', () =>
            check(
              bobJobs.status === 403,
              `GET /api/queue-db/jobs as Bob answered ${bobJobs.status}`
            )
          );
          p.done();
        }
      );

    // ---- 12 -----------------------------------------------------------------------------------
    if (last() >= 12)
      await step(
        '12',
        'add realtime: sockets use the real session and organization roles; doctor --replicas',
        async () => {
          const p = collect();
          await stopBackend();
          await stopWeb();
          const added = cli(['add', 'realtime'], root);
          check(
            added.code === 0,
            `add realtime exited ${added.code}\n${stripAnsi(added.out)}\n${stripAnsi(added.err)}`
          );
          check(/Installed realtime/.test(added.out), `add realtime output:\n${added.out}`);
          const mig = cli(['migrate'], root);
          check(
            mig.code === 0,
            `migrate after add realtime exited ${mig.code}\n${mig.out}\n${mig.err}`
          );
          p.soft('tsc apps/api', () => sh(bin(root, 'apps/api', 'tsc'), ['--noEmit'], apiDir));
          p.soft('tsc apps/web', () => sh(bin(root, 'apps/web', 'tsc'), ['--noEmit'], webDir));
          p.soft('gen --check', () => {
            const g = cliOk(['gen', '--check'], root);
            check(/nothing to do/i.test(g), `gen --check reported work:\n${g}`);
          });
          nextBuild();
          await startAll();

          await visit(alice, '/settings');
          // A page on the web origin, with Alice's session cookie: what the realtime hook does.
          const outcome = await alice.page.evaluate(
            ({ rooms }) =>
              new Promise<{ opened: boolean; frames: any[] }>(resolve => {
                const frames: any[] = [];
                const ws = new WebSocket(
                  `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/realtime`
                );
                let opened = false;
                ws.onopen = () => {
                  opened = true;
                  for (const room of rooms)
                    ws.send(JSON.stringify({ event: 'join', data: { room } }));
                };
                ws.onmessage = e => frames.push(JSON.parse(String(e.data)));
                ws.onerror = () => resolve({ opened, frames });
                setTimeout(() => {
                  ws.close();
                  resolve({ opened, frames });
                }, 4000);
              }),
            { rooms: [`user:${alice.id}`, `org:${acmeId}`, `org:${bobPersonalId}`] }
          );
          const result = (room: string): string | undefined =>
            outcome.frames.find(
              f => (f.event === 'joined' || f.event === 'refused') && f.data?.room === room
            )?.event;
          p.soft('the socket opened with the session cookie', () =>
            check(
              outcome.opened,
              'the WebSocket to /api/realtime did not open for a signed-in user'
            )
          );
          p.soft('own user room joined', () =>
            check(
              result(`user:${alice.id}`) === 'joined',
              `frames: ${JSON.stringify(outcome.frames)}`
            )
          );
          p.soft('Acme room joined (owner)', () =>
            check(result(`org:${acmeId}`) === 'joined', `frames: ${JSON.stringify(outcome.frames)}`)
          );
          p.soft("another person's organization refused", () =>
            check(
              result(`org:${bobPersonalId}`) === 'refused',
              `frames: ${JSON.stringify(outcome.frames)}`
            )
          );

          // No session: refused at the upgrade, before any socket opens.
          const anon = await new Promise<{ status: number | null; opened: boolean }>(resolve => {
            const ws = new WebSocket(`ws://127.0.0.1:${ports.web}/api/realtime`);
            const r = { status: null as number | null, opened: false };
            ws.on('unexpected-response', (_req, res) => {
              r.status = res.statusCode ?? 0;
              res.resume();
              resolve(r);
            });
            ws.on('open', () => {
              r.opened = true;
              ws.close();
              resolve(r);
            });
            ws.on('error', () => resolve(r));
          });
          p.soft('no session is refused at the upgrade', () =>
            check(
              anon.status === 401 && !anon.opened,
              `status ${anon.status}, opened ${anon.opened}`
            )
          );

          const d = cli(['doctor', '--replicas'], root);
          const dt = stripAnsi(d.out + d.err);
          const failedTitles = [...dt.matchAll(/FAIL\s+(.*)/g)].map(m => m[1]!.trim());
          p.soft('doctor --replicas fails', () =>
            check(d.code !== 0, `doctor --replicas exited 0:\n${dt}`)
          );
          p.soft('the in-memory cache is reported', () =>
            check(
              /cache/i.test(failedTitles.join('|')) && /cache-memory/.test(dt),
              `output:\n${dt}`
            )
          );
          p.soft('the missing backplane is reported', () =>
            check(/backplane/i.test(failedTitles.join('|')), `output:\n${dt}`)
          );
          // The saas starter includes rate-limit, which counts in the in-memory cache: a third
          // reason that goes with the cache one. SQLite is a fourth, only on that dialect; any
          // other failed check is unexpected.
          p.soft('the limiter counting in the in-memory cache is reported', () =>
            check(
              /rate-limit counts in a cache shared by every replica/.test(failedTitles.join('|')) &&
                /rate-limit counts requests in cache-memory/.test(dt) &&
                /add cache-redis --replace/.test(dt),
              `output:\n${dt}`
            )
          );
          const expected = dialect === 'sqlite' ? 4 : 3;
          p.soft('only the expected reasons', () =>
            check(
              failedTitles.length === expected,
              `${failedTitles.length} failed checks (${JSON.stringify(failedTitles)}), expected ${expected}`
            )
          );
          p.done();
          return `failed checks: ${failedTitles.join('; ')}`;
        }
      );

    // ---- 13 -----------------------------------------------------------------------------------
    if (last() >= 13)
      await step('13', 'a project text override replaces a module label', async () => {
        const file = join(webDir, 'messages/en.json');
        const data = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
        data['tenancy.nav.orgs'] = 'Teams';
        await writeFile(file, `${JSON.stringify(data, null, 2)}\n`);
        await stopWeb();
        nextBuild();
        await startWeb();
        await visit(alice, '/');
        const nav = alice.page.getByRole('navigation', { name: 'Main navigation' }).first();
        const links = await nav.getByRole('link').allInnerTexts();
        check(
          links.some(l => l.trim() === 'Teams'),
          `the navigation is ${JSON.stringify(links)}`
        );
        check(!links.some(l => l.trim() === 'Organizations'), 'the module label is still shown');
        await to(alice, '/orgs');
      });

    // ---- 14 -----------------------------------------------------------------------------------
    if (last() >= 14)
      await step(
        '14',
        'module lifecycle: status, diff, remove billing, drop migration, app still works',
        async () => {
          const p = collect();
          allow4xx.add('14');
          const clean = cliOk(['status'], root);
          p.soft('status is clean before editing', () =>
            check(/No changes/.test(clean), `status reported changes:\n${clean}`)
          );
          const edited = join(root, 'modules/billing/web/pages/settings-billing.tsx');
          check(existsSync(edited), `no ${edited}`);
          appendFileSync(edited, '\n// edited by the end-to-end run\n');
          const st = cliOk(['status'], root);
          p.soft('status shows the edit', () =>
            check(
              /modified\s+modules\/billing\/web\/pages\/settings-billing\.tsx/.test(st),
              `status:\n${st}`
            )
          );
          const df = cliOk(['diff', 'billing'], root);
          p.soft('diff shows the edit', () =>
            check(df.includes('+// edited by the end-to-end run'), `diff:\n${df}`)
          );

          await stopBackend();
          await stopWeb();
          const rm = cli(['remove', 'billing'], root);
          check(
            rm.code === 0,
            `remove billing exited ${rm.code}\n${stripAnsi(rm.out)}\n${stripAnsi(rm.err)}`
          );
          const g = cliOk(['gen'], root);
          void g;
          p.soft('gen --check is clean after remove', () => {
            const c = cliOk(['gen', '--check'], root);
            check(/nothing to do/i.test(c), `gen --check:\n${c}`);
          });
          p.soft('billing is gone from the project', () => {
            check(!existsSync(join(root, 'modules/billing')), 'modules/billing still exists');
            for (const f of ['apps/api/src/modules.gen.ts', 'apps/web/src/modules.gen.ts']) {
              check(
                !/billing/i.test(readFileSync(join(root, f), 'utf8')),
                `${f} still mentions billing`
              );
            }
            check(
              !existsSync(join(webDir, 'app/(bare)/(modules)/pricing')) &&
                !existsSync(join(webDir, 'app/(app)/(modules)/settings/billing')),
              "billing's page stubs are still in apps/web/app"
            );
          });
          p.soft('tsc apps/api', () => sh(bin(root, 'apps/api', 'tsc'), ['--noEmit'], apiDir));
          p.soft('tsc apps/web (no rebuild)', () =>
            sh(bin(root, 'apps/web', 'tsc'), ['--noEmit'], webDir)
          );

          const dir = join(apiDir, 'drizzle');
          const filesBefore = new Set(readdirSync(dir));
          const pending = cli(['migrate', '--check'], root);
          p.soft('migrate --check sees the drop', () =>
            check(
              pending.code !== 0 && /new migration would be generated/i.test(pending.out),
              `migrate --check exited ${pending.code}:\n${pending.out}\n${pending.err}`
            )
          );
          const mig = cli(['migrate'], root);
          check(
            mig.code === 0,
            `migrate after remove billing exited ${mig.code}\n${mig.out}\n${mig.err}`
          );
          const added = readdirSync(dir).filter(f => f.endsWith('.sql') && !filesBefore.has(f));
          p.soft('a migration that drops the billing tables is generated', () => {
            check(added.length === 1, `new migration files: ${JSON.stringify(added)}`);
            const sqlText = readFileSync(join(dir, added[0]!), 'utf8');
            check(
              /DROP TABLE/i.test(sqlText) && /billing_/.test(sqlText),
              `migration ${added[0]}:\n${sqlText}`
            );
          });
          const after = cli(['migrate', '--check'], root);
          p.soft('nothing pending after migrate', () =>
            check(
              after.code === 0 && /No new migration needed/i.test(after.out),
              `migrate --check after migrate exited ${after.code}:\n${after.out}\n${after.err}`
            )
          );
          const left = (await tablesIn(dialect, db)).filter(t => t.startsWith('billing_'));

          nextBuild();
          await startAll();
          await visit(alice, '/');
          const t = await mainText(alice.page);
          check(
            (await card(alice.page).count()) === 0,
            `the billing card is still on the dashboard:\n${t}`
          );
          const nope = await alice.page.goto(`${web}/pricing`);
          p.soft('/pricing is gone', () =>
            check(nope?.status() === 404, `GET /pricing answered ${nope?.status()}`)
          );
          const nope2 = await alice.page.goto(`${web}/settings/billing`);
          p.soft('/settings/billing is gone', () =>
            check(nope2?.status() === 404, `GET /settings/billing answered ${nope2?.status()}`)
          );
          await visit(alice, '/settings');
          const groups = await settingsGroups(alice.page);
          p.soft('no Billing panel', () =>
            check(
              !Object.values(groups).flat().includes('Billing'),
              `settings: ${JSON.stringify(groups)}`
            )
          );
          const plans = await json(`${web}/api/billing/plans`);
          p.soft('billing api is gone', () =>
            check(plans.status === 404, `GET /api/billing/plans answered ${plans.status}`)
          );
          // Everything else still works.
          await to(alice, '/settings/members');
          check(
            (await row(alice.page, alice.email).count()) === 1,
            'Alice is not listed in Acme any more'
          );
          await expectOrg(alice, ACME);
          await to(alice, '/settings/jobs');
          await alice.page.getByRole('heading', { level: 1, name: 'Background jobs' }).waitFor();
          const sess = await session(alice);
          p.soft('session still works', () =>
            check(
              sess?.user?.email === alice.email && sess.org?.role === 'owner',
              JSON.stringify(sess)
            )
          );
          p.done();
          return `new migration ${added[0] ?? '(none)'}; billing tables left after migrate: ${left.length}`;
        }
      );

    // ---- 15 -----------------------------------------------------------------------------------
    if (last() >= 15)
      await step('15', 'sign out; every app page redirects to login', async () => {
        const p = collect();
        await to(alice, '/');
        await signOut(alice);
        for (const path of [
          '/',
          '/orgs',
          '/settings',
          '/settings/account',
          '/settings/members',
          '/settings/invites',
          '/settings/organization',
          '/settings/jobs',
        ]) {
          marks.push({
            id: `15 ${path}`,
            api: logOf(apiLogs).length,
            worker: logOf(workerLogs).length,
            web: logOf(webLogs).length,
          });
          const res = await alice.page.goto(path);
          const at = new URL(alice.page.url());
          p.soft(`${path} signed out`, () =>
            check(
              at.pathname === '/login' && res?.status() === 200,
              `${path} ended at ${at.pathname}${at.search} (${res?.status()})`
            )
          );
        }
        const sess = await json(`${web}/api/stack/session`);
        p.soft('the session is empty', () =>
          check(!sess.body?.data?.user, `session after sign-out: ${JSON.stringify(sess.body)}`)
        );
        p.done();
      });

    // ---- throughout ---------------------------------------------------------------------------
    if (UNTIL >= 15) {
      await step(
        'T1',
        'browser consoles of both contexts: no error or hydration warning',
        async () => {
          check(consoleProblems.length === 0, consoleProblems.join('\n'));
        }
      );
      await step('T2', 'api, worker and web logs: no unexpected error or warning', async () => {
        // Responses the scenario provokes on purpose are logged by the framework at its own level.
        // Provoked on purpose: a socket with no session (step 12) and a wrong password (step 10).
        const ignore: RegExp[] = [/Refused WebSocket handshake/];
        const bad: string[] = [];
        for (const [source, list] of [
          ['api', apiLogs],
          ['worker', workerLogs],
          ['web', webLogs],
        ] as const) {
          let offset = 0;
          for (const line of logOf(list).split('\n')) {
            if (BAD_LINE.test(line) && !ignore.some(re => re.test(line))) {
              const at = [...marks].reverse().find(m => m[source] <= offset)?.id ?? '?';
              bad.push(`step ${at} ${source}: ${line}`);
            }
            offset += line.length + 1;
          }
        }
        check(bad.length === 0, `${bad.length} lines:\n${bad.slice(0, 40).join('\n')}`);
      });
    }
  } finally {
    for (const [name, list] of [
      ['api', apiLogs],
      ['worker', workerLogs],
      ['web', webLogs],
    ] as const) {
      try {
        await writeFile(join(shotDir, `${name}.log`), logOf(list));
      } catch {
        /* nothing to keep */
      }
    }
    await browser?.close().catch(() => {});
    for (const p of running) killGroup(p);
  }
  for (const n of notes) console.log(`  note: ${n}`);
  return { tag, outcomes };
}

const pms = listArg<Pm>('--pm', ['pnpm', 'npm']);
const dialects = dialectArg();
const registry = REUSE ? '' : await buildRealRegistry();
const results: Awaited<ReturnType<typeof runCombination>>[] = [];
let slot = 0;
for (const pm of pms) {
  for (const dialect of dialects) {
    const t0 = Date.now();
    try {
      results.push(await runCombination(dialect, pm, slot++, registry));
    } catch (err) {
      console.log(`  FAIL unexpected error: ${(err as Error).stack}`);
      results.push({
        tag: `${pm}/${dialect}`,
        outcomes: [{ step: 'run', status: 'FAIL', ms: Date.now() - t0, detail: String(err) }],
      });
    }
  }
}

console.log('\nSummary');
for (const r of results) {
  const bad = r.outcomes.filter(o => o.status !== 'ok');
  const total = r.outcomes.reduce((n, o) => n + o.ms, 0);
  console.log(
    `  ${bad.length ? 'FAIL' : 'ok  '} ${r.tag}: ${r.outcomes.length - bad.length}/${r.outcomes.length} steps ok, ${(total / 1000).toFixed(0)}s`
  );
  for (const o of r.outcomes) {
    console.log(`       ${o.status.padEnd(13)} ${o.step} ${(o.ms / 1000).toFixed(1)}s`);
  }
}
console.log(`\nScreenshots and logs: ${SHOTS}`);
const failedRun = results.some(r => r.outcomes.some(o => o.status !== 'ok'));
await temp.finish(failedRun);
process.exit(failedRun ? 1 : 0);
