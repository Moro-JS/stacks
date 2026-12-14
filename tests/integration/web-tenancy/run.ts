// Run with: npx tsx tests/integration/web-tenancy/run.ts --pm pnpm|npm|all --dialect postgres|mysql|sqlite|all|every
// `all` is postgres and mysql, which need the compose databases from tests/integration/compose.yaml;
// `sqlite` needs no server; `every` is all three. Needs a current dist/.
//
// Creates a real project through the CLI with the real tenancy module and `testid` (identity from
// a cookie, so the real auth module is not needed), installs it, migrates a fresh database,
// builds the Next.js app and starts api, worker and web. Then drives a real Chromium with two
// browser contexts (Alice and Bob) through organizations, members and invites.
// Ports 37050-37099, databases ws_webtenancy_*.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from 'playwright';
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
  stripAnsi,
  waitFor,
  type Dialect,
  type Pm,
  type Running,
} from '../cli-project/lib.js';

const HERE = dirname(fileURLToPath(import.meta.url));

const temp = beginRun('webtenancy');

function listArg<T extends string>(flag: string, all: T[]): T[] {
  const i = process.argv.indexOf(flag);
  const v = i >= 0 ? process.argv[i + 1] : 'all';
  if (v === 'all') return all;
  if ((all as string[]).includes(v)) return [v as T];
  throw new Error(`Usage: ${flag} ${all.join('|')}|all`);
}

/** The registry the proof installs from: the real providers and tenancy, plus the test identity. */
async function buildProofRegistry(): Promise<string> {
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
  await cp(join(REPO, 'registry/modules/tenancy'), join(from, 'modules/tenancy'), {
    recursive: true,
    filter: skip,
  });
  await cp(join(HERE, 'fixtures/modules/testid'), join(from, 'modules/testid'), {
    recursive: true,
  });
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
  id: string;
  email: string;
  context: BrowserContext;
  page: Page;
}

const ACME = 'Acme';
const ACME2 = 'Acme Ltd';

async function runCombination(dialect: Dialect, pm: Pm, slot: number, registry: string) {
  const outcomes: Outcome[] = [];
  const base = 37050 + slot * 10;
  const ports = { api: base, health: base + 1, web: base + 2, worker: base + 3 };
  const api = origin(ports.api);
  const web = origin(ports.web);
  const tag = `${pm}/${dialect}`;
  const parent = temp.dir(`${pm}-${dialect}`);
  await mkdir(parent, { recursive: true });
  const db = `ws_webtenancy_${pm}_${dialect}`;
  temp.onCleanup(() => dropDatabase(dialect, db));
  const running: Running[] = [];
  let root = '';
  let webDir = '';
  let apiDir = '';
  let created = false;
  let browser: Browser | undefined;
  let workerProc: Running | undefined;
  const users: User[] = [];
  // Console errors and uncaught page errors, per user. Failed loads of deliberately refused api
  // calls (the proof triggers 403/409 on purpose) are the browser logging the response status.
  const consoleProblems: string[] = [];
  const apiEnv = { API_INTERNAL_URL: api, NEXT_TELEMETRY_DISABLED: '1' };

  const savedFailure = async (id: string): Promise<string> => {
    const saved: string[] = [];
    for (const u of users) {
      const stem = join(parent, `failure-${id.replace(/\W+/g, '_')}-${u.name}`);
      try {
        await u.page.screenshot({ path: `${stem}.png`, fullPage: true });
        await writeFile(`${stem}.html`, await u.page.content());
        saved.push(`${stem}.png, ${stem}.html (${u.page.url()})`);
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
    try {
      const detail = (await fn()) ?? '';
      outcomes.push({ step: `${id} ${name}`, ok: true, ms: Date.now() - t0, detail });
      console.log(
        `  ok   ${id} ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)${detail ? ` - ${detail}` : ''}`
      );
      return true;
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)) + (await savedFailure(id));
      outcomes.push({ step: `${id} ${name}`, ok: false, ms: Date.now() - t0, detail: msg });
      console.log(
        `  FAIL ${id} ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)\n${msg.replace(/^/gm, '       ')}`
      );
      return false;
    }
  };
  const skip = (id: string, name: string, why: string): void => {
    outcomes.push({ step: `${id} ${name}`, ok: false, ms: 0, detail: `skipped: ${why}` });
    console.log(`  SKIP ${id} ${name}: ${why}`);
  };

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
      done() {
        check(problems.length === 0, problems.join('\n---\n'));
      },
    };
  };

  // ---- browser helpers --------------------------------------------------------------------

  const newUser = async (name: string): Promise<User> => {
    const id = `u-${name.toLowerCase()}`;
    const email = `${name.toLowerCase()}@example.test`;
    const context = await browser!.newContext({ baseURL: web });
    context.setDefaultTimeout(15_000);
    await context.addCookies([
      {
        name: 'test_user',
        value: encodeURIComponent(`${id}|${email}|${name}|user`),
        url: web,
      },
    ]);
    const page = await context.newPage();
    page.on('console', m => {
      const text = m.text();
      if (m.type() !== 'error' && !/hydrat/i.test(text)) return;
      if (/Failed to load resource: the server responded with a status of 4\d\d/.test(text)) return;
      consoleProblems.push(`[${name}] console.${m.type()}: ${text} (${page.url()})`);
    });
    page.on('pageerror', err => consoleProblems.push(`[${name}] uncaught: ${err.message}`));
    const user = { name, id, email, context, page };
    users.push(user);
    return user;
  };

  /** Every labeled-control and single-h1 rule, checked on the page as it is now. */
  const audit = async (page: Page, where: string): Promise<void> => {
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
  };

  /** Opens a path, waits until React has hydrated it, and audits the page. */
  const visit = async (u: User, path: string, options: { audit?: boolean } = {}): Promise<void> => {
    const response = await u.page.goto(path.startsWith('http') ? path : web + path);
    check(response && response.status() === 200, `${u.name} GET ${path}: ${response?.status()}`);
    await u.page.waitForFunction(() => {
      const main = document.querySelector('main');
      return !!main && Object.keys(main).some(k => k.startsWith('__reactFiber'));
    });
    await mark(u.page);
    if (options.audit !== false) await audit(u.page, `${u.name} ${path}`);
  };

  // A document load throws this away; client-side navigation keeps it.
  const MARK = '__stacksProofDocument';
  const mark = async (p: Page): Promise<void> => {
    await p.evaluate(key => ((window as any)[key] = 'kept'), MARK);
  };
  const kept = (p: Page): Promise<boolean> =>
    p.evaluate(key => (window as any)[key] === 'kept', MARK).catch(() => false);
  const pathOf = (p: Page): string => new URL(p.url()).pathname;

  /**
   * Moves to a page the way a person does once the app is open: by following a link the shell
   * draws, with no document load, and fails if the document was replaced on the way.
   */
  const to = async (u: User, path: string, options: { audit?: boolean } = {}): Promise<void> => {
    const page = u.page;
    check(await kept(page), `no client-side navigation to ${path}: ${u.name} has no open document`);
    const click = async (href: string) => {
      await page.locator(`a[href="${href}"]:visible`).first().click();
      await page.waitForURL(url => url.pathname === href);
    };
    if (pathOf(page) !== path) {
      if ((await page.locator(`a[href="${path}"]:visible`).count()) > 0) await click(path);
      else {
        // Not linked from here (a settings panel from /orgs): through Settings.
        await click('/settings');
        await click(path);
      }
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
  const text = (p: Page, value: string | RegExp): Locator => p.getByText(value).first();
  const seen = (p: Page, value: string | RegExp) =>
    until(`"${String(value)}" on ${p.url()}`, () => text(p, value).isVisible());
  const row = (p: Page, value: string): Locator => p.locator('tr', { hasText: value });

  const linkFor = async (email: string): Promise<string> =>
    until(`the invite link for ${email} in the worker log`, () => {
      const out = stripAnsi(workerProc?.output() ?? '');
      return new RegExp(`Invite for ${email.replace('.', '\\.')} to join "[^"]+": (\\S+)`).exec(
        out
      )?.[1];
    });

  const invite = async (u: User, email: string, role?: string): Promise<string> => {
    await to(u, '/settings/invites');
    await u.page.getByLabel('Email address').fill(email);
    if (role) {
      await u.page.getByRole('combobox', { name: 'Role' }).click();
      await u.page.getByRole('option', { name: role }).click();
    }
    await u.page.getByRole('button', { name: 'Send invite' }).click();
    await until(`${email} among the pending invites`, () => row(u.page, email).isVisible());
    return linkFor(email);
  };

  const apiJson = async (u: User, method: string, path: string, data?: unknown) => {
    const res = await u.context.request.fetch(`${web}/api/tenancy${path}`, { method, data });
    return { status: res.status(), body: (await res.json()) as any };
  };
  const currentOrgId = async (u: User): Promise<string> =>
    (await apiJson(u, 'GET', '/current')).body.data.org.id;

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

  console.log(`\n[${tag}] working in ${parent}`);
  try {
    await step('1', 'create, install, gen --check, tsc in apps/api and apps/web', async () => {
      const t0 = Date.now();
      const r = await createProject({
        name: 'tenancyproj',
        database: dialect,
        packageManager: pm,
        registry,
        modules: ['tenancy', 'testid'],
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
      const p = collect();
      // The project's role map is what `gen` collected from tenancy's `defaultRoles`: nothing is
      // written by hand, and the browser steps below show each role getting what that says.
      p.soft('role grants', () => {
        const gen = readFileSync(join(apiDir, 'src/roles.gen.ts'), 'utf8');
        const roles = readFileSync(join(apiDir, 'src/roles.ts'), 'utf8');
        check(/defineRoles\(moduleRoles/.test(roles), "roles.ts is not the template's defineRoles");
        const grants = (role: string): string[] => {
          const m = new RegExp(`['"]?${role}['"]?\\s*:\\s*\\[([^\\]]*)\\]`).exec(gen);
          return m ? [...m[1]!.matchAll(/['"]([^'"]+)['"]/g)].map(x => x[1]!).sort() : [];
        };
        const expected: Record<string, string[]> = {
          owner: ['*'],
          admin: ['org:invite', 'org:manage', 'org:read'],
          member: ['org:read'],
        };
        for (const [role, list] of Object.entries(expected)) {
          check(
            JSON.stringify(grants(role)) === JSON.stringify(list),
            `${role} is granted ${JSON.stringify(grants(role))} in roles.gen.ts:\n${gen}`
          );
        }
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
      skip('2-5', 'everything after create', 'step 1 failed');
      return { tag, outcomes };
    }

    // SQLite runs on the project's own default file, <project>/data/app.db.
    if (dialect === 'sqlite') useSqliteFile(db, join(root, 'data/app.db'));
    await resetDatabase(dialect, db);
    await setEnv(root, {
      ...databaseEnv(dialect, db),
      PORT: String(ports.api),
      HEALTH_PORT: String(ports.worker),
      API_INTERNAL_URL: api,
      APP_URL: web,
    });
    const migrated = await step('2a', 'migrate a fresh database', async () => {
      cliOk(['migrate'], root);
    });
    const built = await step('2b', 'next build', async () => {
      nextBuild();
      check(
        existsSync(join(webDir, '.next/standalone/apps/web/server.js')),
        'no standalone server'
      );
    });
    if (!migrated || !built) {
      skip('3-5', 'running the app', 'migrate or build failed');
      return { tag, outcomes };
    }

    const up = await step('3', 'start api, worker and web; launch Chromium', async () => {
      const tsx = bin(root, 'apps/api', 'tsx');
      const apiProc = start(tsx, ['--env-file=../../.env', 'src/api.ts'], apiDir, {
        PORT: String(ports.api),
        HEALTH_PORT: String(ports.health),
      });
      running.push(apiProc);
      workerProc = start(tsx, ['--env-file=../../.env', 'src/worker.ts'], apiDir, {
        HEALTH_PORT: String(ports.worker),
      });
      running.push(workerProc);
      await waitFor(`${api}/health/ready`, apiProc, 'api');
      await waitFor(`${origin(ports.worker)}/health`, workerProc, 'worker');
      const webProc = start(pm, ['run', 'start'], webDir, {
        ...apiEnv,
        WEB_PORT: String(ports.web),
        WEB_HOST: '127.0.0.1',
      });
      running.push(webProc);
      await waitFor(`${web}/welcome-signin`, webProc, 'web');
      browser = await chromium.launch();
    });
    if (!up) {
      skip('4-5', 'browser checks', 'start failed');
      return { tag, outcomes };
    }

    const alice = await newUser('Alice');
    const bob = await newUser('Bob');
    let acmeId = '';
    let bobPersonalId = '';

    await step('b1', "Alice's first visit: personal organization, switcher, /orgs", async () => {
      await visit(alice, '/orgs');
      await expectOrg(alice, 'Alice');
      const r = row(alice.page, 'Alice');
      check((await r.count()) === 1, 'no row for the personal organization in /orgs');
      check(
        /Owner/.test(await r.innerText()),
        `the row does not say Owner: ${await r.innerText()}`
      );
      check(/Personal/.test(await r.innerText()), 'the personal organization is not marked');
      await alice.page.getByRole('button', { name: /Switch organization$/ }).click();
      await seen(alice.page, 'All organizations');
      await alice.page.keyboard.press('Escape');
    });

    await step('b2', 'Alice creates Acme: switcher and members', async () => {
      await alice.page.getByLabel('Organization name').fill(ACME);
      await alice.page.getByRole('button', { name: 'Create organization' }).click();
      await expectOrg(alice, ACME);
      await until('Acme in the list', () => row(alice.page, ACME).isVisible());
      acmeId = await currentOrgId(alice);
      await to(alice, '/settings/members');
      const r = row(alice.page, 'alice@example.test');
      check((await r.count()) === 1, 'Alice is not listed in the members of Acme');
      const role = alice.page.getByRole('combobox', { name: 'Role of Alice' });
      check(/Owner/.test(await role.innerText()), 'Alice is not shown as the owner');
      check((await r.innerText()).includes('Alice'), 'the member name is missing');
    });

    await step('b3', 'Alice renames Acme: switcher and list', async () => {
      await to(alice, '/settings/organization');
      await alice.page.getByLabel('Organization name').fill(ACME2);
      await alice.page.getByRole('button', { name: 'Save name' }).click();
      await expectOrg(alice, ACME2);
      await to(alice, '/orgs');
      check(
        (await alice.page.getByRole('cell', { name: ACME2, exact: true }).count()) === 1,
        'the list does not show the new name'
      );
      check(
        (await alice.page.getByRole('cell', { name: ACME, exact: true }).count()) === 0,
        'the old name is still listed'
      );
    });

    await step('b3b', 'the 1.0 address of the settings page still opens it', async () => {
      await visit(alice, '/settings/organisation');
      check(
        pathOf(alice.page) === '/settings/organization',
        `/settings/organisation ended at ${pathOf(alice.page)}`
      );
      check(
        (await alice.page.getByLabel('Organization name').count()) === 1,
        'the settings form is not on the page the old address leads to'
      );
    });

    let bobLink = '';
    await step('b4', 'Alice invites Bob; the link is in the worker log', async () => {
      bobLink = await invite(alice, bob.email);
      check(bobLink.startsWith(`${web}/invites/accept?token=`), `unexpected link ${bobLink}`);
      check(
        (await row(alice.page, bob.email).innerText()).includes('Member'),
        'the pending invite does not show the role'
      );
    });

    await step('b5', 'Bob opens the link, sees the organization and role, accepts', async () => {
      await visit(bob, bobLink);
      await seen(bob.page, `invited to join ${ACME2} as Member`);
      await bob.page.getByRole('button', { name: 'Accept invitation' }).click();
      await seen(bob.page, `You joined ${ACME2}`);
      await expectOrg(bob, ACME2);
      bobPersonalId = (await apiJson(bob, 'GET', '/orgs')).body.data.find(
        (o: any) => o.personal
      ).id;
      await bob.page.getByRole('button', { name: /Switch organization$/ }).click();
      await bob.page.getByRole('menu').waitFor({ state: 'visible' });
      const items = await bob.page.getByRole('menuitem').allInnerTexts();
      check(
        items.some(i => i.startsWith('Bob')) && items.some(i => i.startsWith(ACME2)),
        `the switcher does not list both organizations: ${JSON.stringify(items)}`
      );
      await bob.page.keyboard.press('Escape');
      await bob.page.getByRole('menu').waitFor({ state: 'hidden' });
      const members = await apiJson(bob, 'GET', `/orgs/${acmeId}/members`);
      const mine = members.body.data.find((m: any) => m.userId === bob.id);
      check(
        mine?.role === 'member',
        `Bob is not a member of Acme: ${JSON.stringify(members.body)}`
      );
    });

    await step('b5b', 'switching organization changes the shell with no page reload', async () => {
      // Bob is a member of Acme (Ltd) and owns his personal organization: the switcher, the
      // navigation and the settings groups must follow the organization, on the same document.
      await to(bob, '/settings');
      const settingsLinks = (): Promise<string[]> =>
        bob.page
          .getByRole('navigation', { name: 'Settings sections' })
          .getByRole('link')
          .allInnerTexts();
      // The headings are set in capitals by CSS, which innerText applies; the words are what matter.
      const groups = (): Promise<string[]> =>
        bob.page
          .getByRole('navigation', { name: 'Settings sections' })
          .locator('h2')
          .allTextContents();
      const navLinks = (): Promise<string[]> =>
        bob.page
          .getByRole('navigation', { name: 'Main navigation' })
          .first()
          .getByRole('link')
          .allInnerTexts();
      const pick = async (name: string): Promise<void> => {
        await switcher(bob.page).click();
        await bob.page.getByRole('menu').waitFor({ state: 'visible' });
        await bob.page
          .getByRole('menuitem')
          .filter({ hasText: new RegExp(`^${name}`) })
          .first()
          .click();
        await expectOrg(bob, name);
      };
      const same = (a: string[], b: string[]) => JSON.stringify(a) === JSON.stringify(b);
      const wait = (what: string, expected: string[]) =>
        until(`${what} to be ${JSON.stringify(expected)}`, async () =>
          same(await settingsLinks(), expected)
        );

      await wait('the member settings list', ['Members']);
      check(
        same(await groups(), ['Organization']),
        `member settings groups: ${JSON.stringify(await groups())}`
      );
      const memberNav = await navLinks();
      check(
        ['Dashboard', 'Organizations', 'Settings'].every(n => memberNav.includes(n)),
        `the navigation is ${JSON.stringify(memberNav)}`
      );

      await pick('Bob');
      await wait("the owner's settings list", ['Organization', 'Members', 'Invites']);
      check(await kept(bob.page), 'switching organization replaced the document');
      check(pathOf(bob.page) === '/settings', `moved to ${pathOf(bob.page)}`);
      const ownerNav = await navLinks();
      check(
        same(ownerNav, memberNav),
        `the navigation changed with the organization: ${JSON.stringify([memberNav, ownerNav])}`
      );
      check(
        same(await groups(), ['Organization']),
        `owner settings groups: ${JSON.stringify(await groups())}`
      );

      await pick(ACME2);
      await wait('the member settings list, again', ['Members']);
      check(await kept(bob.page), 'switching back replaced the document');
    });

    await step('b6', 'a member sees no management UI and cannot reach it', async () => {
      await to(bob, '/settings/members');
      const p = collect();
      const links = await bob.page
        .getByRole('navigation', { name: 'Settings sections' })
        .getByRole('link')
        .allInnerTexts();
      p.soft('settings side list', () =>
        check(
          JSON.stringify(links) === JSON.stringify(['Members']),
          `expected only Members, got ${JSON.stringify(links)}`
        )
      );
      const combos = await bob.page.getByRole('combobox').count();
      const removes = await bob.page.getByRole('button', { name: /^Remove/ }).count();
      p.soft('role and remove controls', () =>
        check(combos === 0 && removes === 0, `${combos} role selects and ${removes} remove buttons`)
      );
      check((await row(bob.page, 'alice@example.test').count()) === 1, 'members are not listed');
      await visit(bob, '/settings/invites');
      const invitesText = await bob.page.locator('main').innerText();
      p.soft('invites page', () => {
        check(
          invitesText.includes('You cannot manage invites'),
          'no explanation on /settings/invites'
        );
      });
      p.soft('invites form hidden', () => {
        check(
          !/Send invite|Email address/.test(invitesText),
          'the invite form is shown to a member'
        );
      });
      await visit(bob, '/settings/organization');
      const orgText = await bob.page.locator('main').innerText();
      p.soft('organization page', () => {
        check(orgText.includes('You cannot change this organization'), 'no explanation');
        check(!/Save name/.test(orgText), 'the rename form is shown to a member');
      });
      const refused = await apiJson(bob, 'GET', `/orgs/${acmeId}/invites`);
      p.soft('api refuses', () =>
        check(refused.status === 403, `GET invites gave ${refused.status}`)
      );
      p.done();
    });

    await step('b7', 'Alice promotes Bob to admin; an admin cannot become owner', async () => {
      await to(alice, '/settings/members');
      await alice.page.getByRole('combobox', { name: 'Role of Bob' }).click();
      await alice.page.getByRole('option', { name: 'Admin' }).click();
      await until('Bob shown as admin', async () =>
        /Admin/.test(await alice.page.getByRole('combobox', { name: 'Role of Bob' }).innerText())
      );
      // The side list is drawn on a full request, so Bob loads the page afresh to see his new role.
      await visit(bob, '/settings/invites');
      await seen(bob.page, 'Send invite');
      const links = await bob.page
        .getByRole('navigation', { name: 'Settings sections' })
        .getByRole('link')
        .allInnerTexts();
      check(
        links.includes('Invites') && links.includes('Organization') && links.includes('Members'),
        `the admin's settings list is ${JSON.stringify(links)}`
      );
      await to(bob, '/settings/members');
      const own = bob.page.getByRole('combobox', { name: 'Role of Bob' });
      await own.click();
      await bob.page.getByRole('listbox').waitFor({ state: 'visible' });
      const options = await bob.page.getByRole('option').allInnerTexts();
      check(
        JSON.stringify(options) === JSON.stringify(['Admin', 'Member']),
        `the admin is offered ${JSON.stringify(options)}`
      );
      await bob.page.keyboard.press('Escape');
      await bob.page.getByRole('listbox').waitFor({ state: 'hidden' });
      check(
        (await bob.page.getByRole('combobox', { name: 'Role of Alice' }).count()) === 0,
        'the admin can change the owner'
      );
      const self = await apiJson(bob, 'PATCH', `/orgs/${acmeId}/members/${bob.id}`, {
        role: 'owner',
      });
      check(self.status === 403, `making himself owner gave ${self.status}`);
      const demote = await apiJson(bob, 'PATCH', `/orgs/${acmeId}/members/${alice.id}`, {
        role: 'member',
      });
      check(demote.status === 403, `demoting the owner gave ${demote.status}`);
    });

    await step('b8', 'last owner cannot leave; a member can', async () => {
      await to(alice, '/settings/members');
      check(
        (await alice.page.getByRole('button', { name: 'Remove Alice' }).count()) === 0,
        'a remove button is offered for oneself'
      );
      check(
        (await alice.page.getByRole('button', { name: 'Remove Bob' }).count()) === 1,
        'no remove button for Bob'
      );
      await alice.page.getByRole('button', { name: 'Leave organization' }).click();
      const dialog = alice.page.getByRole('dialog');
      await dialog.getByRole('button', { name: 'Leave', exact: true }).click();
      await until('the last-owner message', async () =>
        /at least one owner/.test(await dialog.innerText())
      );
      await dialog.getByRole('button', { name: 'Cancel' }).click();

      await to(bob, '/settings/members');
      await bob.page.getByRole('button', { name: 'Leave organization' }).click();
      await bob.page
        .getByRole('dialog')
        .getByRole('button', { name: 'Leave', exact: true })
        .click();
      await bob.page.waitForURL(/\/orgs$/);
      check(await kept(bob.page), 'leaving replaced the document instead of navigating');
      await expectOrg(bob, 'Bob');
      await bob.page.getByRole('button', { name: /Switch organization$/ }).click();
      await bob.page.getByRole('menu').waitFor({ state: 'visible' });
      const items = await bob.page.getByRole('menuitem').allInnerTexts();
      check(
        !items.some(i => i.startsWith(ACME2)),
        `Acme is still listed: ${JSON.stringify(items)}`
      );
      await bob.page.keyboard.press('Escape');
      check((await row(bob.page, ACME2).count()) === 0, 'Acme is still in /orgs');
      const left = await apiJson(alice, 'GET', `/orgs/${acmeId}/members`);
      check(left.body.data.length === 1, `Acme still has ${left.body.data.length} members`);
    });

    await step('b10', 'a forged or stale stack_org cookie falls back quietly', async () => {
      const personal = async (): Promise<string> =>
        (
          await json(`${web}/api/stack/session`, {
            headers: { cookie: await cookieHeader(bob.context) },
          })
        ).body.data.org.id;
      const cookieHeader = async (c: BrowserContext): Promise<string> =>
        (await c.cookies(web)).map(k => `${k.name}=${k.value}`).join('; ');
      for (const value of [acmeId, 'forged-organization', 'x'.repeat(120)]) {
        await bob.context.addCookies([{ name: 'stack_org', value, url: web }]);
        await visit(bob, '/orgs');
        await expectOrg(bob, 'Bob');
        check(
          (await bob.page.locator('main').getByRole('alert').count()) === 0,
          `an alert is shown with the cookie ${value.slice(0, 12)}`
        );
        check(
          (await personal()) === bobPersonalId,
          `the session is not Bob's personal organization`
        );
      }
      await bob.context.clearCookies({ name: 'stack_org' });
    });

    await step('b9', 'revoked, expired, accepted and unknown links', async () => {
      const heading = async (u: User, title: string) => {
        await seen(u.page, title);
        const body = await u.page.locator('main').innerText();
        check(!body.includes('Accept invitation'), `an accept button is offered: ${body}`);
      };

      const revokedLink = await invite(alice, 'rev@example.test');
      await row(alice.page, 'rev@example.test')
        .getByRole('button', { name: /^Revoke/ })
        .click();
      await alice.page.getByRole('dialog').getByRole('button', { name: 'Revoke invite' }).click();
      await until(
        'the revoked invite to leave the list',
        async () => (await row(alice.page, 'rev@example.test').count()) === 0
      );
      await visit(bob, revokedLink);
      await heading(bob, 'This invitation was withdrawn');

      const expiredLink = await invite(alice, 'exp@example.test');
      // SQLite keeps timestamps as epoch milliseconds, the others as real timestamps.
      const past = Date.now() - 2 * 86_400_000;
      await sql(dialect, db, 'update tenancy_invites set expires_at = ? where email = ?', [
        dialect === 'sqlite' ? past : new Date(past),
        'exp@example.test',
      ]);
      await visit(bob, expiredLink);
      await heading(bob, 'This invitation has expired');

      const usedLink = await invite(alice, 'acc@example.test');
      await visit(bob, usedLink);
      await bob.page.getByRole('button', { name: 'Accept invitation' }).click();
      await seen(bob.page, `You joined ${ACME2}`);
      await visit(bob, usedLink);
      await heading(bob, 'This invitation was already used');

      await visit(bob, '/invites/accept?token=not-a-real-token');
      await heading(bob, 'Invitation not found');
      const unknown = await bob.page.locator('main').innerText();
      check(!unknown.includes(ACME2), 'an unknown token reveals an organization name');
      await visit(bob, '/invites/accept');
      await heading(bob, 'Invitation not found');
    });

    await step('b11', 'no console errors, uncaught errors or hydration warnings', async () => {
      check(consoleProblems.length === 0, consoleProblems.join('\n'));
    });
  } finally {
    await browser?.close().catch(() => {});
    for (const p of running) killGroup(p);
  }
  return { tag, outcomes };
}

const pms = listArg<Pm>('--pm', ['pnpm', 'npm']);
const dialects = dialectArg();
const registry = await buildProofRegistry();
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
        outcomes: [{ step: 'run', ok: false, ms: Date.now() - t0, detail: String(err) }],
      });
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
