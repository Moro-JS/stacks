// Run with: npx tsx tests/integration/web-billing/run.ts --pm pnpm|npm|all --dialect postgres|mysql|sqlite|all|every
// `all` is postgres and mysql, which need the compose databases from tests/integration/compose.yaml;
// `sqlite` needs no server; `every` is all three. Needs a current dist/.
//
// Creates real projects through the CLI with the `billing` module and a test-only identity
// module (`testid`: a cookie carries the user and the platform role), installs each with the real
// package manager, builds the Next.js app, starts api, worker and web in mock mode and drives a
// real Chromium through the pricing page, the billing settings page and the dashboard card.
// Two projects per package manager and database, one for each situation the role model has:
//   solo  no tenancy: a signed-in person holds the role `self` and manages their own billing
//   org   with a tenant stand-in (`testorg`: a cookie names the organisation and the caller's
//         role in it): an admin or owner manages the organisation's billing, a member reads
// The project's role map is whatever `gen` collects from the modules' `defaultRoles`.
// Ports 37100-37149, databases ws_webbilling_*.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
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
  json,
  killGroup,
  dropDatabase,
  resetDatabase,
  setEnv,
  sql,
  useSqliteFile,
  sh,
  sleep,
  start,
  waitFor,
  type Dialect,
  type Pm,
  type Running,
} from '../cli-project/lib.js';

const HERE = dirname(fileURLToPath(import.meta.url));

const temp = beginRun('webbilling');

function listArg<T extends string>(flag: string, all: T[]): T[] {
  const i = process.argv.indexOf(flag);
  const v = i >= 0 ? process.argv[i + 1] : 'all';
  if (v === 'all') return all;
  if ((all as string[]).includes(v)) return [v as T];
  throw new Error(`Usage: ${flag} ${all.join('|')}|all`);
}

/** The registry the proof installs from: the real providers and billing, plus the testid fixture. */
async function buildRegistryForProof(): Promise<string> {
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
  await cp(join(REPO, 'registry/modules/billing'), join(from, 'modules/billing'), {
    recursive: true,
    filter: skip,
  });
  await cp(join(HERE, 'fixtures/modules'), join(from, 'modules'), { recursive: true });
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
type Mode = 'solo' | 'org';

/** A caller: always signed in as `id` with the platform role `user`; `org` and `role` apply with tenancy. */
interface Persona {
  id: string;
  org: string | null;
  role: string;
}
const persona = (id: string, role = 'admin', org: string | null = 'org-1'): Persona => ({
  id,
  org,
  role,
});
const userCookie = (id: string): string =>
  encodeURIComponent(`${id}|${id}@example.test|${id}|user`);
const orgCookie = (org: string, role: string): string => encodeURIComponent(`${org}|${role}`);

/** A value for a raw statement: SQLite stores booleans as 0/1 and timestamps as epoch milliseconds. */
const col = (dialect: Dialect, v: boolean | Date): unknown =>
  dialect !== 'sqlite' ? v : typeof v === 'boolean' ? (v ? 1 : 0) : v.getTime();

const US = (cents: number): string =>
  new Intl.NumberFormat('en', { style: 'currency', currency: 'USD' }).format(cents / 100);
const DE = (cents: number): string =>
  new Intl.NumberFormat('de', { style: 'currency', currency: 'USD' }).format(cents / 100);
const dateIn = (iso: string, locale: string): string =>
  new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(iso));
const norm = (s: string): string => s.replace(/[\s  ]+/g, ' ').trim();

async function runCombination(
  dialect: Dialect,
  pm: Pm,
  mode: Mode,
  slot: number,
  registry: string
) {
  const outcomes: Outcome[] = [];
  const base = 37100 + slot * 4;
  const ports = { api: base, health: base + 1, workerHealth: base + 2, web: base + 3 };
  const api = origin(ports.api);
  const web = origin(ports.web);
  const tag = `${pm}/${dialect}/${mode}`;
  const parent = temp.dir(`${pm}-${dialect}-${mode}`);
  await mkdir(parent, { recursive: true });
  const db = `ws_webbilling_${pm}_${dialect}_${mode}`;
  temp.onCleanup(() => dropDatabase(dialect, db));
  const running: Running[] = [];
  let root = '';
  let webDir = '';
  let apiDir = '';
  let created = false;
  let browser: Browser | undefined;
  let activePage: Page | undefined;

  const apiEnv = { API_INTERNAL_URL: api, NEXT_TELEMETRY_DISABLED: '1' };

  // ---- browser bookkeeping -------------------------------------------------------------------
  const consoleProblems: string[] = [];
  const auditProblems: string[] = [];
  // Refused actions make the browser log "Failed to load resource" for the 4xx answer; that is the
  // expected outcome in the steps that provoke it, and an error anywhere else.
  let expectRefusals = false;

  const newPage = async (ctx: BrowserContext, label: string): Promise<Page> => {
    const page = await ctx.newPage();
    page.on('pageerror', err => consoleProblems.push(`[${label}] uncaught: ${err.message}`));
    page.on('response', res => {
      if (res.status() < 400) return;
      const url = res.url();
      if (expectRefusals && url.includes('/api/billing/')) return;
      consoleProblems.push(`[${label}] http ${res.status()} ${res.request().method()} ${url}`);
    });
    page.on('console', msg => {
      const type = msg.type();
      if (type !== 'error' && type !== 'warning') return;
      const text = msg.text();
      const url = msg.location().url;
      if (expectRefusals && /Failed to load resource/.test(text) && url.includes('/api/billing/')) {
        return;
      }
      consoleProblems.push(`[${label}] console.${type}: ${text} (${url || 'no url'})`);
    });
    activePage = page;
    return page;
  };

  const contextFor = async (who: Persona, locale?: string): Promise<BrowserContext> => {
    const ctx = await browser!.newContext({ baseURL: web, viewport: { width: 1200, height: 900 } });
    const cookies = [{ name: 'test_user', value: userCookie(who.id), url: web }];
    if (mode === 'org' && who.org) {
      cookies.push({ name: 'test_org', value: orgCookie(who.org, who.role), url: web });
    }
    if (locale) cookies.push({ name: 'locale', value: locale, url: web });
    await ctx.addCookies(cookies);
    return ctx;
  };

  // A document load throws this away; client-side navigation keeps it.
  const MARK = '__stacksProofDocument';
  const kept = (page: Page): Promise<boolean> =>
    page.evaluate(key => (window as any)[key] === 'kept', MARK).catch(() => false);

  /** A full document load: how a person arrives (a typed address, a bookmark, a stale tab). */
  const goto = async (page: Page, path: string): Promise<void> => {
    const res = await page.goto(path, { waitUntil: 'networkidle' });
    check(res && res.status() === 200, `GET ${path} returned ${res?.status()}`);
    // A click before React has attached its handlers does nothing, so wait for them.
    await page.waitForFunction(() => {
      const el = document.querySelector('main button, main a, button');
      return !el || Object.keys(el).some(k => k.startsWith('__reactProps'));
    });
    await page.evaluate(key => ((window as any)[key] = 'kept'), MARK);
  };

  const pathOf = (page: Page): string => new URL(page.url()).pathname;
  const clickLink = async (page: Page, href: string): Promise<void> => {
    await page.locator(`a[href="${href}"]:visible`).first().click();
    await page.waitForURL(u => u.pathname === href.split('?')[0]);
  };

  /**
   * Moves to a page the way a person does once the app is open: by following a link the shell or
   * a module draws, with no document load. Fails if the document was replaced on the way.
   */
  const to = async (page: Page, path: string): Promise<void> => {
    if (pathOf(page) === path && (await kept(page))) return;
    check(await kept(page), `no client-side navigation to ${path}: the page has no open document`);
    const direct = page.locator(`a[href="${path}"]:visible`);
    if ((await direct.count()) > 0) await clickLink(page, path);
    else {
      // Not linked from here (a settings panel from the dashboard): through Settings.
      await clickLink(page, '/settings');
      await clickLink(page, path);
    }
    check(await kept(page), `moving to ${path} replaced the document instead of navigating`);
  };

  const text = async (page: Page): Promise<string> => norm(await page.locator('body').innerText());

  /** Waits until `fn` is true in the page, with a message that names what never happened. */
  const waitUntil = async (page: Page, what: string, fn: () => Promise<boolean>, ms = 10_000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await fn()) return;
      await sleep(100);
    }
    throw new Error(
      `timed out after ${ms}ms waiting for ${what}\nPage text: ${(await text(page)).slice(0, 1200)}`
    );
  };
  const waitForText = (page: Page, needle: string | RegExp, ms?: number) =>
    waitUntil(
      page,
      `text ${String(needle)}`,
      async () => {
        const t = await text(page);
        return typeof needle === 'string' ? t.includes(norm(needle)) : needle.test(t);
      },
      ms
    );
  const currentPlan = (page: Page) => page.locator('[data-testid=current-plan]');

  /** One h1, every control named, no raw message keys; problems are collected for step 9. */
  const audit = async (page: Page, label: string): Promise<void> => {
    const h1 = await page.locator('h1').count();
    if (h1 !== 1) auditProblems.push(`${label}: ${h1} h1 elements, expected exactly one`);
    const unnamed = await page.evaluate(() => {
      const bad: string[] = [];
      const controls = document.querySelectorAll(
        'button, a[href], input, select, textarea, [role=button]'
      );
      for (const el of controls) {
        const h = el as HTMLElement;
        if (h.closest('[hidden], [aria-hidden=true]')) continue;
        const labelled =
          h.getAttribute('aria-label') ||
          h.getAttribute('aria-labelledby') ||
          (h as HTMLInputElement).labels?.length ||
          h.textContent?.trim();
        if (!labelled) bad.push(h.outerHTML.slice(0, 120));
      }
      return bad;
    });
    for (const u of unnamed)
      auditProblems.push(`${label}: control without an accessible name: ${u}`);
    const body = await text(page);
    const raw = /\bbilling\.[a-z]+\.[A-Za-z_-]+/.exec(body);
    if (raw) auditProblems.push(`${label}: raw message key "${raw[0]}" is rendered`);
  };

  const named: Array<[string, Running]> = [];
  const capture = async (id: string): Promise<string> => {
    // The servers' own output is often where a failed page load is explained.
    let logs = '';
    for (const [name, proc] of named) {
      const file = join(parent, `${name}.log`);
      await writeFile(file, proc.output()).catch(() => undefined);
      logs += `\nserver output: ${file}`;
    }
    if (!activePage) return logs;
    const stem = join(parent, `failure-${id}`);
    try {
      await activePage.screenshot({ path: `${stem}.png`, fullPage: true });
      await writeFile(`${stem}.html`, await activePage.content());
      return `${logs}\nscreenshot and page HTML: ${stem}.png, ${stem}.html`;
    } catch (err) {
      return `${logs}\n(could not capture the page: ${(err as Error).message})`;
    }
  };

  const step = async (
    id: string,
    name: string,
    fn: () => Promise<string | void>
  ): Promise<boolean> => {
    const t0 = Date.now();
    try {
      const detail = (await fn()) ?? '';
      outcomes.push({ step: `${id} ${name}`, ok: true, ms: Date.now() - t0, detail });
      console.log(
        `  ok   ${id} ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)${detail ? ` - ${detail}` : ''}`
      );
      return true;
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)) + (await capture(id));
      outcomes.push({ step: `${id} ${name}`, ok: false, ms: Date.now() - t0, detail: msg });
      console.log(
        `  FAIL ${id} ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)\n${msg.replace(/^/gm, '       ')}`
      );
      return false;
    } finally {
      expectRefusals = false;
    }
  };
  const skip = (id: string, name: string, why: string): void => {
    outcomes.push({ step: `${id} ${name}`, ok: false, ms: 0, detail: `skipped: ${why}` });
    console.log(`  SKIP ${id} ${name}: ${why}`);
  };

  // Each check runs even when an earlier one fails, so one defect does not hide the others.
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

  // ---- processes -----------------------------------------------------------------------------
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

  const startAll = async (): Promise<void> => {
    const tsx = bin(root, 'apps/api', 'tsx');
    const apiProc = start(tsx, ['--env-file=../../.env', 'src/api.ts'], apiDir, {
      PORT: String(ports.api),
      HEALTH_PORT: String(ports.health),
    });
    running.push(apiProc);
    named.push(['api', apiProc]);
    const worker = start(tsx, ['--env-file=../../.env', 'src/worker.ts'], apiDir, {
      PORT: String(ports.api),
      HEALTH_PORT: String(ports.workerHealth),
    });
    running.push(worker);
    named.push(['worker', worker]);
    await waitFor(`${api}/health/ready`, apiProc, 'api');
    await waitFor(`http://127.0.0.1:${ports.workerHealth}/health`, worker, 'worker');
    const webProc = start(pm, ['run', 'start'], webDir, {
      ...apiEnv,
      WEB_PORT: String(ports.web),
      WEB_HOST: '127.0.0.1',
    });
    running.push(webProc);
    named.push(['web', webProc]);
    await waitFor(`${web}/pricing`, webProc, 'web');
  };

  /** A call to the billing api as `who` (or signed out), through the web server or straight at the api. */
  const call = (
    who: Persona | null,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    via = web
  ) => {
    const cookies: string[] = [];
    if (who) cookies.push(`test_user=${userCookie(who.id)}`);
    if (who && mode === 'org' && who.org) cookies.push(`test_org=${orgCookie(who.org, who.role)}`);
    return json(`${via}/api/billing${path}`, {
      method,
      headers: {
        cookie: cookies.join('; '),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  };

  // Who is who. In the solo project only the id matters: everybody signed in holds `self`.
  const manager = persona('u-biller', 'admin', 'org-1');
  const owner = persona('u-owner', 'owner', 'org-1');
  const member = persona('u-reader', 'member', 'org-1');
  const nobody = persona('u-nobody', 'guest', 'org-1');
  const stalePerson = persona('u-stale', 'admin', 'org-stale');
  const freshPerson = persona('u-fresh', 'admin', 'org-fresh');

  console.log(`\n[${tag}] working in ${parent}`);
  try {
    await step('1', 'create, install, gen --check, tsc in apps/api and apps/web', async () => {
      const t0 = Date.now();
      const r = await createProject({
        name: `billproj${mode}`,
        database: dialect,
        packageManager: pm,
        registry,
        modules: mode === 'org' ? ['billing', 'testid', 'testorg'] : ['billing', 'testid'],
        link: true,
        linkMoro: MORO,
        linkClient: CLIENT,
        cwd: parent,
      });
      root = r.root;
      webDir = join(root, 'apps/web');
      apiDir = join(root, 'apps/api');
      check(r.install, 'create did not run the package manager');
      created = true;

      // A second locale, so the proof can see money change format and English fill the gaps. A
      // project adds a language by listing its catalog in src/catalogs.ts.
      const catalogs = join(webDir, 'src/catalogs.ts');
      let source = await readFile(catalogs, 'utf8');
      check(
        source.includes("import en from '../messages/en.json';") && source.includes('= { en };'),
        'src/catalogs.ts no longer lists the project catalogs as { en }'
      );
      source = source
        .replace(
          "import en from '../messages/en.json';",
          "import de from '../messages/de.json';\nimport en from '../messages/en.json';"
        )
        .replace('= { en };', '= { en, de };');
      await writeFile(catalogs, source);
      await writeFile(
        join(webDir, 'messages/de.json'),
        `${JSON.stringify({ 'billing.pricing.title': 'Preise' }, null, 2)}\n`
      );

      const p = collect();
      // The project's role map is what `gen` collected from the modules; nothing is hand-written.
      p.soft('role grants', () => {
        const gen = readFileSync(join(apiDir, 'src/roles.gen.ts'), 'utf8');
        const roles = readFileSync(join(apiDir, 'src/roles.ts'), 'utf8');
        check(/defineRoles\(moduleRoles/.test(roles), "roles.ts is not the template's defineRoles");
        const grants = (role: string): string[] => {
          const m = new RegExp(`['"]?${role}['"]?\\s*:\\s*\\[([^\\]]*)\\]`).exec(gen);
          return m ? [...m[1]!.matchAll(/['"]([^'"]+)['"]/g)].map(x => x[1]!) : [];
        };
        const same = (a: string[], b: string[]) =>
          JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
        check(
          same(grants('self'), ['billing:read', 'billing:manage']),
          `self is granted ${JSON.stringify(grants('self'))} in roles.gen.ts:\n${gen}`
        );
        check(
          same(grants('admin'), ['billing:read', 'billing:manage']) &&
            same(grants('member'), ['billing:read']),
          `admin or member grants are wrong in roles.gen.ts:\n${gen}`
        );
        // Granting the platform role `user` would let every member manage the organisation's billing.
        check(grants('user').length === 0, `user is granted ${JSON.stringify(grants('user'))}`);
      });
      p.soft('gen --check', () => {
        const g = cliOk(['gen', '--check'], root);
        check(/nothing to do/i.test(g), `gen --check reported work:\n${g}`);
      });
      p.soft('tsc apps/api', () => sh(bin(root, 'apps/api', 'tsc'), ['--noEmit'], apiDir));
      p.soft('tsc apps/web', () => sh(bin(root, 'apps/web', 'tsc'), ['--noEmit'], webDir));
      p.done();
      return `create ${((Date.now() - t0) / 1000).toFixed(1)}s total, ${pm} install ${((r.install.ms ?? 0) / 1000).toFixed(1)}s`;
    });
    if (!created) {
      skip('2-9', 'everything after create', 'step 1 failed');
      return { tag, outcomes };
    }

    // SQLite runs on the project's own default file, <project>/data/app.db.
    if (dialect === 'sqlite') useSqliteFile(db, join(root, 'data/app.db'));
    await resetDatabase(dialect, db);
    await setEnv(root, {
      ...databaseEnv(dialect, db),
      PORT: String(ports.api),
      HEALTH_PORT: String(ports.health),
      API_INTERNAL_URL: api,
      APP_URL: web,
    });
    const built = await step(
      '2',
      'migrate a fresh database; next build; start api, worker, web',
      async () => {
        cliOk(['migrate'], root);
        nextBuild();
        await startAll();
        browser = await chromium.launch({ headless: true });
      }
    );
    if (!built) {
      skip('3-9', 'browser checks', 'migrate, build or start failed');
      return { tag, outcomes };
    }

    // ---- 1. signed out -----------------------------------------------------------------------
    await step(
      '3',
      'signed out: /pricing lists the three plans; the call to action leads to sign-in',
      async () => {
        const ctx = await browser!.newContext({ baseURL: web });
        const page = await newPage(ctx, 'anon');
        await goto(page, '/pricing');
        const p = collect();
        const body = await text(page);
        await p.softAsync('title', async () => {
          check((await page.locator('h1').innerText()) === 'Pricing', 'the h1 is not "Pricing"');
        });
        p.soft('plans', () => {
          check((body.match(/Free|Pro|Team/g) ?? []).length >= 3, 'plan names are missing');
        });
        await p.softAsync('three plan cards', async () => {
          const ids = await page
            .locator('li[data-plan]')
            .evaluateAll(els => els.map(e => e.getAttribute('data-plan')));
          check(
            JSON.stringify(ids) === JSON.stringify(['free', 'pro', 'team']),
            `plan cards: ${JSON.stringify(ids)}`
          );
        });
        await p.softAsync('catalogue content', async () => {
          const card = async (id: string) =>
            norm(await page.locator(`li[data-plan=${id}]`).innerText());
          const [free, pro, team] = [await card('free'), await card('pro'), await card('team')];
          // The expectations come from server/plans.ts, the one place the catalogue is written.
          check(
            /^Free\b/.test(free) &&
              free.includes('Community support') &&
              free.includes('Seats: 1') &&
              free.includes('Projects: 1'),
            `free card: ${free}`
          );
          check(
            /^Pro\b/.test(pro) &&
              pro.includes(`${US(2000)} / month`) &&
              pro.includes('Email support') &&
              pro.includes('API access') &&
              pro.includes('Seats: 5') &&
              pro.includes('Projects: Unlimited'),
            `pro card: ${pro}`
          );
          check(
            /^Team\b/.test(team) &&
              team.includes(`${US(5000)} / month`) &&
              team.includes('Single sign-on') &&
              team.includes('Audit logs') &&
              team.includes('Priority support') &&
              team.includes('Seats: 25'),
            `team card: ${team}`
          );
          check(!free.includes('$0'), `the free plan shows a price: ${free}`);
        });
        await p.softAsync('no navigation frame', async () => {
          check(
            (await page.locator('aside').count()) === 0,
            'the bare page is rendered inside the app frame'
          );
        });
        await p.softAsync('call to action', async () => {
          const links = await page
            .locator('li[data-plan] a')
            .evaluateAll(els => els.map(e => e.getAttribute('href')));
          check(
            links.length === 3 &&
              links.every(h => h === '/welcome-signin?next=%2Fsettings%2Fbilling'),
            `call-to-action links: ${JSON.stringify(links)}`
          );
          check(
            (await page.getByRole('link', { name: 'Sign in to choose Pro' }).count()) === 1,
            'no link named "Sign in to choose Pro"'
          );
          // Between layout groups too, following the link is a client-side navigation.
          await clickLink(page, links[0]!);
          await page.getByRole('heading', { name: 'Test sign-in', level: 1 }).waitFor();
          check(await kept(page), 'the call to action reloaded the document');
        });
        await audit(page, 'pricing (signed out)');
        p.done();
        await ctx.close();
      }
    );

    // ---- 2-5. manager ------------------------------------------------------------------------
    const managerContext = await contextFor(manager);
    const mp = await newPage(managerContext, 'manager');

    await step(
      '4',
      'manager: the dashboard card and the page show the free plan; no payment is taken',
      async () => {
        await goto(mp, '/');
        const card = mp.locator('[data-billing-card]');
        const p = collect();
        await p.softAsync('card', async () => {
          const t = norm(await card.innerText());
          check(
            t.includes('Billing') && t.includes('Free') && t.includes('Manage billing'),
            `dashboard card: ${t}`
          );
        });
        await audit(mp, 'dashboard (free)');
        await clickLink(mp, '/settings');
        await p.softAsync('settings list', async () => {
          // Billing is the organisation's with tenancy and the person's without.
          const group = mp
            .getByRole('navigation', { name: 'Settings sections' })
            .locator('div', { has: mp.locator('a[href="/settings/billing"]') })
            .locator('h2');
          const title = await group.first().innerText();
          check(
            title.toLowerCase() === (mode === 'org' ? 'organisation' : 'personal'),
            `Billing is listed under "${title}"`
          );
        });
        await to(mp, '/settings/billing');
        await waitForText(mp, 'No payment is taken');
        await p.softAsync('current plan', async () => {
          check(norm(await currentPlan(mp).innerText()) === 'Free', 'the current plan is not Free');
          const marked = await mp
            .locator('li[data-current=true]')
            .evaluateAll(els => els.map(e => e.getAttribute('data-plan')));
          check(
            JSON.stringify(marked) === '["free"]',
            `plans marked current: ${JSON.stringify(marked)}`
          );
        });
        await p.softAsync('empty invoices', async () => {
          check(
            (await text(mp)).includes('No invoices yet'),
            'no designed empty state for invoices'
          );
        });
        await p.softAsync('actions', async () => {
          check(
            (await mp.getByRole('button', { name: 'Subscribe to Pro' }).count()) === 1,
            'no "Subscribe to Pro"'
          );
          check(
            (await mp.getByRole('button', { name: 'Subscribe to Team' }).count()) === 1,
            'no "Subscribe to Team"'
          );
          check(
            (await mp.getByRole('button', { name: /Cancel subscription|Resume/ }).count()) === 0,
            'cancel or resume shown on the free plan'
          );
        });
        await audit(mp, 'settings/billing (free)');
        check(await kept(mp), 'moving through the shell replaced the document');
        p.done();
      }
    );

    let periodEnd = '';
    await step(
      '5',
      'subscribe to pro: active with a renewal date; card and invoice update',
      async () => {
        await to(mp, '/settings/billing');
        await mp.getByRole('button', { name: 'Subscribe to Pro' }).click();
        await waitUntil(
          mp,
          'the current plan to become Pro',
          async () => (await currentPlan(mp).innerText()) === 'Pro'
        );
        const p = collect();
        const sub = (await call(manager, 'GET', '/subscription')).body.data;
        periodEnd = sub?.currentPeriodEnd ?? '';
        await p.softAsync('state', async () => {
          const t = await text(mp);
          check(t.includes('Active'), `no Active status: ${t.slice(0, 400)}`);
          check(
            t.includes(`Renews on ${dateIn(periodEnd, 'en')}.`),
            `no "Renews on ${dateIn(periodEnd, 'en')}." in ${t.slice(0, 600)}`
          );
          check(
            /Pro/.test(t) &&
              (await mp.locator('li[data-current=true]').getAttribute('data-plan')) === 'pro',
            'pro is not marked current'
          );
        });
        await p.softAsync('invoice', async () => {
          await waitUntil(
            mp,
            'an invoice row',
            async () => (await mp.locator('tr[data-invoice]').count()) === 1
          );
          const row = norm(await mp.locator('tr[data-invoice]').first().innerText());
          check(row.includes(US(2000)) && row.includes('Paid'), `invoice row: ${row}`);
        });
        await p.softAsync('buttons', async () => {
          check(
            (await mp.getByRole('button', { name: 'Cancel subscription' }).count()) === 1,
            'no cancel button'
          );
          check(
            (await mp.getByRole('button', { name: 'Subscribe to Team' }).count()) === 0,
            'subscribe still offered'
          );
          check(
            (await mp.getByRole('button', { name: 'Switch to Team' }).count()) === 1,
            'no "Switch to Team"'
          );
        });
        // Back on the dashboard by following the link: the card shows the new plan with no reload.
        await to(mp, '/');
        await p.softAsync('dashboard card', async () => {
          const t = norm(await mp.locator('[data-billing-card]').innerText());
          check(
            t.includes('Pro') &&
              t.includes('Active') &&
              t.includes(`Renews on ${dateIn(periodEnd, 'en')}.`),
            `card: ${t}`
          );
        });
        await audit(mp, 'dashboard (pro)');
        p.done();
      }
    );

    await step(
      '6',
      'change to team: the plan switches, the renewal date is kept and a second invoice appears',
      async () => {
        await to(mp, '/settings/billing');
        await mp.getByRole('button', { name: 'Switch to Team' }).click();
        await waitUntil(
          mp,
          'the current plan to become Team',
          async () => (await currentPlan(mp).innerText()) === 'Team'
        );
        const p = collect();
        await p.softAsync('invoices', async () => {
          await waitUntil(
            mp,
            'two invoice rows',
            async () => (await mp.locator('tr[data-invoice]').count()) === 2
          );
          const rows = await mp
            .locator('tr[data-invoice]')
            .evaluateAll(els => els.map(e => (e as HTMLElement).innerText));
          const joined = norm(rows.join(' | '));
          // The mock provider invoices the new plan's full price and keeps the period.
          check(joined.includes(US(5000)) && joined.includes(US(2000)), `invoice rows: ${joined}`);
        });
        await p.softAsync('period kept', async () => {
          const t = await text(mp);
          check(
            t.includes(`Renews on ${dateIn(periodEnd, 'en')}.`),
            `the renewal date changed: ${t.slice(0, 500)}`
          );
        });
        await audit(mp, 'settings/billing (team)');
        p.done();
      }
    );

    await step(
      '7',
      'cancel: keyboard-operable confirmation, scheduled end date, resume restores',
      async () => {
        await to(mp, '/settings/billing');
        const trigger = mp.getByRole('button', { name: 'Cancel subscription' });
        const p = collect();
        // Keyboard only: focus the trigger, open with Enter, leave with Escape, focus returns.
        await trigger.focus();
        await mp.keyboard.press('Enter');
        const dialog = mp.getByRole('dialog');
        await dialog.waitFor({ state: 'visible' });
        await p.softAsync('dialog', async () => {
          const t = norm(await dialog.innerText());
          check(
            t.includes('Cancel your subscription?') &&
              t.includes(`until ${dateIn(periodEnd, 'en')}`),
            `dialog text: ${t}`
          );
          // The dialog hands focus to its first control just after it is shown.
          await waitUntil(
            mp,
            'focus to move into the dialog',
            () => mp.evaluate(() => !!document.activeElement?.closest('[role=dialog]')),
            3000
          ).catch(() => {
            throw new Error('focus did not move into the dialog');
          });
        });
        await mp.keyboard.press('Escape');
        await dialog.waitFor({ state: 'hidden' });
        await p.softAsync('escape keeps the plan', async () => {
          check((await currentPlan(mp).innerText()) === 'Team', 'Escape changed the plan');
          // The dialog hands focus back to the trigger after its close animation.
          const focused = () => mp.evaluate(() => document.activeElement?.textContent?.trim());
          await waitUntil(
            mp,
            'focus to return to the trigger',
            async () => (await focused()) === 'Cancel subscription',
            3000
          ).catch(async () => {
            throw new Error(`focus after Escape is on "${await focused()}"`);
          });
          const sub = (await call(manager, 'GET', '/subscription')).body.data;
          check(
            sub.cancelAtPeriodEnd === false,
            'the subscription was cancelled by dismissing the dialog'
          );
        });
        await mp.keyboard.press('Enter');
        await dialog.waitFor({ state: 'visible' });
        await dialog.getByRole('button', { name: 'Keep my plan' }).click();
        await dialog.waitFor({ state: 'hidden' });
        await p.softAsync('keep my plan', async () => {
          const sub = (await call(manager, 'GET', '/subscription')).body.data;
          check(sub.cancelAtPeriodEnd === false, '"Keep my plan" cancelled the subscription');
        });
        await trigger.click();
        const confirm = dialog.getByRole('button', { name: 'Yes, cancel at period end' });
        await confirm.focus();
        await mp.keyboard.press('Enter');
        await dialog.waitFor({ state: 'hidden' });
        await waitForText(mp, 'Cancellation scheduled');
        await p.softAsync('scheduled end', async () => {
          const t = await text(mp);
          check(
            t.includes(`You keep Team until ${dateIn(periodEnd, 'en')}.`),
            `no end date: ${t.slice(0, 600)}`
          );
          check(
            (await mp.getByRole('button', { name: 'Resume subscription' }).count()) === 1,
            'no resume button'
          );
          check(
            (await mp.getByRole('button', { name: 'Cancel subscription' }).count()) === 0,
            'cancel still offered'
          );
          check(!t.includes('Renews on'), 'a renewal date is shown for a subscription that ends');
        });
        await audit(mp, 'settings/billing (canceling)');
        await to(mp, '/');
        await p.softAsync('card', async () => {
          const t = norm(await mp.locator('[data-billing-card]').innerText());
          check(
            t.includes(`Your plan ends on ${dateIn(periodEnd, 'en')}.`),
            `card after cancel: ${t}`
          );
        });
        await to(mp, '/settings/billing');
        await mp.getByRole('button', { name: 'Resume subscription' }).click();
        await waitForText(mp, `Renews on ${dateIn(periodEnd, 'en')}.`);
        await p.softAsync('resumed', async () => {
          const t = await text(mp);
          check(!t.includes('Cancellation scheduled'), 'the cancellation notice is still shown');
          check(
            (await mp.getByRole('button', { name: 'Cancel subscription' }).count()) === 1,
            'no cancel button after resume'
          );
        });
        p.done();
      }
    );

    // ---- refused actions ---------------------------------------------------------------------
    await step(
      '8',
      'refused actions show their own message (each one the server really sends, then the rest)',
      async () => {
        expectRefusals = true;
        const p = collect();
        const stale = await contextFor(stalePerson);
        const sp = await newPage(stale, 'stale');
        // A refusal that means "the page was out of date" reloads the page, which removes the
        // inline message with the button it belonged to, so the message is also a toast: look for
        // it anywhere on the page.
        const failWith = async (what: string, expected: string, raw: string) => {
          await waitUntil(sp, `the message for ${what}`, async () =>
            (await text(sp)).includes(expected)
          );
          check(!(await text(sp)).includes(raw), `${what}: the raw code ${raw} is shown`);
        };
        // The inline message of a refusal that leaves the page as it is.
        const inline = async (page: Page, what: string, expected: string, raw: string) => {
          await waitUntil(
            page,
            `message for ${what}`,
            async () => (await page.locator('main [role=alert]').count()) > 0
          );
          const shown = norm(await page.locator('main [role=alert]').first().innerText());
          check(shown === expected, `${what}: shows "${shown}", expected "${expected}"`);
          check(!shown.includes(raw), `${what}: a raw code is shown`);
        };
        const subject = mode === 'org' ? 'org-stale' : 'u-stale';

        // already_subscribed: the page was loaded while free; someone subscribed since.
        await goto(sp, '/settings/billing');
        check(
          (await call(stalePerson, 'POST', '/subscribe', { plan: 'pro' })).status === 200,
          'setup subscribe failed'
        );
        await sp.getByRole('button', { name: 'Subscribe to Pro' }).click();
        await p.softAsync('already_subscribed', () =>
          failWith(
            'already_subscribed',
            'You already have a subscription. Switch plans instead of subscribing again.',
            'already_subscribed'
          )
        );

        // same_plan: loaded on pro, someone moved it to team, the stale page offers team.
        await goto(sp, '/settings/billing');
        check(
          (await call(stalePerson, 'POST', '/change-plan', { plan: 'team' })).status === 200,
          'setup change failed'
        );
        await sp.getByRole('button', { name: 'Switch to Team' }).click();
        await p.softAsync('same_plan', () =>
          failWith('same_plan', 'You are already on that plan.', 'same_plan')
        );

        // already_canceling: the stale page still offers cancel.
        await goto(sp, '/settings/billing');
        check((await call(stalePerson, 'POST', '/cancel')).status === 200, 'setup cancel failed');
        await sp.getByRole('button', { name: 'Cancel subscription' }).click();
        await sp
          .getByRole('dialog')
          .getByRole('button', { name: 'Yes, cancel at period end' })
          .click();
        await p.softAsync('already_canceling', () =>
          failWith(
            'already_canceling',
            'Your subscription is already set to end. Resume it if you want to keep it.',
            'already_canceling'
          )
        );

        // not_canceling: the stale page still offers resume.
        await goto(sp, '/settings/billing');
        check((await call(stalePerson, 'POST', '/resume')).status === 200, 'setup resume failed');
        await sp.getByRole('button', { name: 'Resume subscription' }).click();
        await p.softAsync('not_canceling', () =>
          failWith(
            'not_canceling',
            'Your subscription is not set to end, so there is nothing to resume.',
            'not_canceling'
          )
        );
        await audit(sp, 'settings/billing (after refusals)');

        // not_subscribed: the page shows a live plan whose scheduled end has passed since (the
        // hourly job that closes it has not run yet, and the server already treats it as over).
        await goto(sp, '/settings/billing');
        await sql(
          dialect,
          db,
          'update billing_subscriptions set cancel_at_period_end = ?, current_period_end = ? where subject_id = ?',
          [col(dialect, true), col(dialect, new Date(Date.now() - 3_600_000)), subject]
        );
        await sp.getByRole('button', { name: 'Switch to Pro' }).click();
        await p.softAsync('not_subscribed', () =>
          failWith('not_subscribed', 'There is no active subscription to change.', 'not_subscribed')
        );
        await sp.getByRole('button', { name: 'Subscribe to Pro' }).waitFor();

        // provider_mismatch: a subscription taken out under another provider (the project ran
        // Stripe once) cannot be changed by the mock provider.
        check(
          (await call(stalePerson, 'POST', '/subscribe', { plan: 'pro' })).status === 200,
          'setup subscribe after expiry failed'
        );
        await goto(sp, '/settings/billing');
        await sql(
          dialect,
          db,
          'update billing_subscriptions set provider = ? where subject_id = ?',
          ['stripe', subject]
        );
        await sp.getByRole('button', { name: 'Switch to Team' }).click();
        await p.softAsync('provider_mismatch', () =>
          failWith(
            'provider_mismatch',
            'This subscription was set up with another payment provider and cannot be changed here.',
            'provider_mismatch'
          )
        );

        // unauthenticated: the session ended in another tab while this one stayed open.
        const fresh = await contextFor(freshPerson);
        const fp = await newPage(fresh, 'fresh');
        await goto(fp, '/settings/billing');
        await fresh.clearCookies({ name: 'test_user' });
        await fp.getByRole('button', { name: 'Subscribe to Pro' }).click();
        await p.softAsync('unauthenticated', () =>
          inline(
            fp,
            'unauthenticated',
            'Your session has ended. Sign in again to continue.',
            'unauthenticated'
          )
        );
        await fresh.addCookies([
          { name: 'test_user', value: userCookie(freshPerson.id), url: web },
        ]);

        // forbidden: with tenancy, the caller was demoted to member in another tab. Without it
        // every signed-in person holds `self`, so no real request can be refused for that.
        if (mode === 'org') {
          await goto(fp, '/settings/billing');
          await fresh.addCookies([
            { name: 'test_org', value: orgCookie('org-fresh', 'member'), url: web },
          ]);
          await fp.getByRole('button', { name: 'Subscribe to Pro' }).click();
          await p.softAsync('forbidden', () =>
            inline(fp, 'forbidden', 'You do not have permission to change billing.', 'forbidden')
          );
          await fresh.addCookies([
            { name: 'test_org', value: orgCookie('org-fresh', 'admin'), url: web },
          ]);
        }

        // The rest cannot happen in mock mode, so the answer is stubbed at the network and the
        // real button is clicked: this proves the page's mapping of each code.
        //   unknown_plan   the page only offers plans the catalogue lists
        //   not_available  the portal button is drawn only when a provider has a portal
        //   no_customer    the same
        //   plan_required  billing's own routes never ask for a feature, only other modules do
        //   forbidden      (without tenancy) `self` always holds billing:manage
        //   internal_error a server fault
        const stubs: Array<[string, number, string, string]> = [
          ['unknown_plan', 400, 'unknown_plan', 'That plan is not available.'],
          [
            'not_available',
            400,
            'not_available',
            'That is not available while billing is in test mode.',
          ],
          [
            'no_customer',
            400,
            'no_customer',
            'There is no billing account yet. Subscribe to a plan first.',
          ],
          [
            'plan_required',
            403,
            'plan_required',
            'Your plan does not include this feature. Choose a plan that does.',
          ],
          [
            'an unexpected failure',
            500,
            'internal_error',
            'Something went wrong and nothing was changed. Try again.',
          ],
        ];
        if (mode === 'solo') {
          stubs.push([
            'forbidden',
            403,
            'forbidden',
            'You do not have permission to change billing.',
          ]);
        }
        await goto(fp, '/settings/billing');
        for (const [name, status, code, expected] of stubs) {
          await p.softAsync(`stub ${name}`, async () => {
            const handler = (route: import('playwright').Route) =>
              route.fulfill({
                status,
                contentType: 'application/json',
                body: JSON.stringify({ success: false, error: `server says ${code}`, code }),
              });
            await fp.route('**/api/billing/subscribe', handler);
            await fp.getByRole('button', { name: 'Subscribe to Pro' }).click();
            await waitUntil(
              fp,
              `message for ${name}`,
              async () => (await fp.locator('main [role=alert]').count()) > 0
            );
            const shown = norm(await fp.locator('main [role=alert]').first().innerText());
            await fp.unroute('**/api/billing/subscribe', handler);
            check(shown === expected, `${name}: shows "${shown}", expected "${expected}"`);
            check(
              !shown.includes(code) && !shown.includes('server says'),
              `${name}: a raw code or server text is shown`
            );
            await goto(fp, '/settings/billing');
          });
        }
        await p.softAsync('network failure', async () => {
          await fp.route('**/api/billing/subscribe', route => route.abort());
          await fp.getByRole('button', { name: 'Subscribe to Pro' }).click();
          await waitUntil(
            fp,
            'the network message',
            async () => (await fp.locator('main [role=alert]').count()) > 0
          );
          const shown = norm(await fp.locator('main [role=alert]').first().innerText());
          check(
            shown === 'The server could not be reached. Check your connection and try again.',
            `network failure shows "${shown}"`
          );
          await fp.unroute('**/api/billing/subscribe');
        });
        // And the api itself, called as the button would call it.
        await p.softAsync('direct calls', async () => {
          const again = await call(stalePerson, 'POST', '/subscribe', { plan: 'pro' });
          check(
            again.status === 409 && again.body.code === 'already_subscribed',
            `second subscribe: ${again.status} ${JSON.stringify(again.body)}`
          );
          const gold = await call(freshPerson, 'POST', '/subscribe', { plan: 'gold' });
          check(
            gold.status === 400 && gold.body.code === 'unknown_plan',
            `unknown plan: ${gold.status} ${JSON.stringify(gold.body)}`
          );
          const portal = await call(freshPerson, 'POST', '/portal');
          check(
            portal.status === 400 && portal.body.code === 'not_available',
            `portal in mock mode: ${portal.status} ${JSON.stringify(portal.body)}`
          );
          const cancelFree = await call(freshPerson, 'POST', '/cancel');
          check(
            cancelFree.status === 400 && cancelFree.body.code === 'not_subscribed',
            `cancel without a subscription: ${cancelFree.status} ${JSON.stringify(cancelFree.body)}`
          );
        });
        p.done();
        await stale.close();
        await fresh.close();
      }
    );

    // ---- who may do what ---------------------------------------------------------------------
    await step(
      '9',
      mode === 'org'
        ? 'organisation roles: owner manages, member only reads, a role without billing sees nothing'
        : 'no tenancy: the person manages their own billing through self; others and anonymous see none of it',
      async () => {
        expectRefusals = true;
        const p = collect();
        const manageRoutes = [
          ['/subscribe', { plan: 'pro' }],
          ['/change-plan', { plan: 'pro' }],
          ['/cancel', undefined],
          ['/resume', undefined],
          ['/portal', undefined],
        ] as const;

        if (mode === 'org') {
          const ctx = await contextFor(member);
          const rp = await newPage(ctx, 'member');
          await goto(rp, '/settings/billing');
          await p.softAsync('state', async () => {
            const t = await text(rp);
            check(
              (await currentPlan(rp).innerText()) === 'Team',
              `the member sees plan "${await currentPlan(rp).innerText()}"`
            );
            check(
              t.includes('Active') && t.includes(`Renews on ${dateIn(periodEnd, 'en')}.`),
              'status or renewal missing'
            );
            check(t.includes(US(5000)) && t.includes(US(2000)), 'invoices missing');
            check(!t.includes('Subscribe to') && !t.includes('Switch to'), 'plan actions visible');
          });
          await p.softAsync('no controls', async () => {
            const buttons = await rp
              .locator('main button')
              .evaluateAll(els => els.map(e => (e.textContent ?? '').trim()));
            check(
              buttons.length === 0,
              `buttons in the page for a member: ${JSON.stringify(buttons)}`
            );
          });
          await audit(rp, 'settings/billing (member)');
          await to(rp, '/');
          await p.softAsync('card', async () => {
            const t = norm(await rp.locator('[data-billing-card]').innerText());
            check(t.includes('Team'), `member dashboard card: ${t}`);
          });
          await p.softAsync('api refuses manage routes', async () => {
            for (const [path, body] of manageRoutes) {
              // Through the web server's /api rewrite and straight at the api.
              for (const via of [web, api]) {
                const r = await call(member, 'POST', path, body, via);
                check(
                  r.status === 403 && r.body.code === 'forbidden',
                  `member POST ${path} via ${via}: ${r.status} ${JSON.stringify(r.body)}`
                );
              }
            }
            check(
              (await call(member, 'GET', '/subscription')).status === 200,
              'a member cannot read the subscription'
            );
            const sub = (await call(manager, 'GET', '/subscription')).body.data;
            check(
              sub.plan === 'team' && sub.cancelAtPeriodEnd === false,
              'a refused call changed the subscription'
            );
          });

          // The owner holds '*' and the admin holds the module's grants: the same experience.
          await p.softAsync('owner manages', async () => {
            const octx = await contextFor(owner);
            const op = await newPage(octx, 'owner');
            await goto(op, '/settings/billing');
            check(
              (await currentPlan(op).innerText()) === 'Team',
              'the owner does not see the organisation plan'
            );
            check(
              (await op.getByRole('button', { name: 'Cancel subscription' }).count()) === 1 &&
                (await op.getByRole('button', { name: 'Switch to Pro' }).count()) === 1,
              'the owner is not offered the manage actions'
            );
            const again = await call(owner, 'POST', '/resume');
            check(
              again.status === 409 && again.body.code === 'not_canceling',
              `owner resume: ${again.status} ${JSON.stringify(again.body)}`
            );
            await octx.close();
          });

          await p.softAsync('a role without billing', async () => {
            const none = await contextFor(nobody);
            const np = await newPage(none, 'guest');
            await goto(np, '/');
            check(
              (await np.locator('[data-billing-card]').count()) === 0,
              'the dashboard card shows to a caller without billing:read'
            );
            await clickLink(np, '/settings');
            check(
              !(await text(np)).includes('Billing'),
              'the Billing panel is listed for a caller without billing:read'
            );
            const r = await call(nobody, 'GET', '/subscription');
            check(r.status === 403, `a role without billing read the subscription: ${r.status}`);
            await none.close();
          });
          await p.softAsync('no organisation', async () => {
            const r = await call(persona('u-biller', 'admin', null), 'GET', '/subscription');
            check(r.status === 403, `a request for no organisation billed someone: ${r.status}`);
          });
          await ctx.close();
        } else {
          // Another person is signed in: they hold `self` too, and see only their own account.
          const other = persona('u-other', 'admin', null);
          const ctx = await contextFor(other);
          const op = await newPage(ctx, 'other');
          await goto(op, '/settings/billing');
          await p.softAsync('their own, free', async () => {
            check(
              (await currentPlan(op).innerText()) === 'Free',
              `another person sees plan "${await currentPlan(op).innerText()}"`
            );
            check(
              (await op.locator('tr[data-invoice]').count()) === 0,
              "another person sees someone else's invoices"
            );
            check(
              (await op.getByRole('button', { name: 'Subscribe to Pro' }).count()) === 1,
              'self does not let a person manage their own billing'
            );
          });
          await audit(op, 'settings/billing (another person)');
          await p.softAsync('their own subscription', async () => {
            const sub = await call(other, 'POST', '/subscribe', { plan: 'pro' });
            check(sub.status === 200, `self cannot subscribe: ${sub.status}`);
            const mine = (await call(other, 'GET', '/subscription')).body.data;
            const first = (await call(manager, 'GET', '/subscription')).body.data;
            check(
              mine.subjectId === other.id &&
                first.subjectId === manager.id &&
                first.plan === 'team',
              `subscriptions are mixed up: ${JSON.stringify([mine, first])}`
            );
            for (const [path, body] of manageRoutes.slice(0, 2)) {
              for (const via of [web, api]) {
                const r = await call(null, 'POST', path, body, via);
                check(
                  r.status === 401 && r.body.code === 'unauthenticated',
                  `anonymous POST ${path} via ${via}: ${r.status} ${JSON.stringify(r.body)}`
                );
              }
            }
            check((await call(null, 'GET', '/subscription')).status === 401, 'anonymous read');
          });
          await p.softAsync('anonymous page', async () => {
            const anon = await browser!.newContext({ baseURL: web });
            const ap = await newPage(anon, 'anon');
            await ap.goto('/settings/billing', { waitUntil: 'networkidle' });
            check(
              pathOf(ap) === '/welcome-signin',
              `a signed-out visit ended on ${pathOf(ap)}, not the sign-in page`
            );
            await anon.close();
          });
          await ctx.close();
        }
        p.done();
      }
    );

    // ---- locale ------------------------------------------------------------------------------
    await step(
      '10',
      'locale: amounts change format, untranslated text falls back to English',
      async () => {
        const ctx = await contextFor(manager, 'de');
        const dp = await newPage(ctx, 'de');
        const p = collect();
        await goto(dp, '/settings/billing');
        await p.softAsync('settings', async () => {
          const t = await text(dp);
          check((await dp.locator('html').getAttribute('lang')) === 'de', 'html lang is not de');
          check(
            t.includes(norm(DE(5000))) && t.includes(norm(DE(2000))),
            `German amounts missing: wanted ${DE(5000)} and ${DE(2000)} in ${t.slice(0, 900)}`
          );
          check(!t.includes(US(5000)), `the English format is still shown (${US(5000)})`);
          check(
            t.includes(`Renews on ${dateIn(periodEnd, 'de')}.`),
            `German date missing: wanted ${dateIn(periodEnd, 'de')}`
          );
          check(
            t.includes('Current plan') && t.includes('Invoices'),
            'English fallback text is missing'
          );
        });
        await audit(dp, 'settings/billing (de)');
        await goto(dp, '/pricing');
        await p.softAsync('pricing', async () => {
          const t = await text(dp);
          check(
            (await dp.locator('h1').innerText()) === 'Preise',
            'the project translation of the title is not used'
          );
          check(
            t.includes(`${norm(DE(2000))} / month`),
            `pricing shows no German price: ${t.slice(0, 600)}`
          );
          check(
            t.includes('API access') && t.includes('Single sign-on'),
            'untranslated features did not fall back to English'
          );
        });
        await audit(dp, 'pricing (de)');
        await ctx.close();
        // A locale nobody supports is served in English, with English formatting.
        const odd = await contextFor(manager, 'xx');
        const op = await newPage(odd, 'xx');
        await goto(op, '/pricing');
        await p.softAsync('unsupported locale', async () => {
          const t = await text(op);
          check(
            t.includes(`${US(2000)} / month`) && (await op.locator('h1').innerText()) === 'Pricing',
            'an unsupported locale is not served in English'
          );
        });
        await odd.close();
        p.done();
      }
    );

    // ---- console, structure ------------------------------------------------------------------
    await step(
      '11',
      'no uncaught errors or hydration warnings; one h1 and named controls on every page',
      async () => {
        const p = collect();
        p.soft('console', () =>
          check(
            consoleProblems.length === 0,
            `${consoleProblems.length} problems:\n${consoleProblems.join('\n')}`
          )
        );
        p.soft('audits', () => check(auditProblems.length === 0, auditProblems.join('\n')));
        p.done();
        return 'console clean';
      }
    );
  } finally {
    await browser?.close().catch(() => undefined);
    for (const p of running) killGroup(p);
  }
  return { tag, outcomes };
}

const modes: Mode[] = ['solo', 'org'];
const pms = listArg<Pm>('--pm', ['pnpm', 'npm']);
const dialects = dialectArg();
const registry = await buildRegistryForProof();
const results: Awaited<ReturnType<typeof runCombination>>[] = [];
let slot = 0;
for (const pm of pms) {
  for (const dialect of dialects) {
    for (const mode of modes) {
      const t0 = Date.now();
      try {
        results.push(await runCombination(dialect, pm, mode, slot++, registry));
      } catch (err) {
        console.log(`  FAIL unexpected error: ${(err as Error).stack}`);
        results.push({
          tag: `${pm}/${dialect}/${mode}`,
          outcomes: [{ step: 'run', ok: false, ms: Date.now() - t0, detail: String(err) }],
        });
      }
    }
  }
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
await temp.finish(failedRun);
process.exit(failedRun ? 1 : 0);
