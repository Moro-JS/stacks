// Browser checks for the web shell, run by run.ts against the project it builds and starts.
//
// They drive a real Chromium through the `playwright` library, because the defects that matter
// here only exist in a browser: Next.js renders layouts on a full page load and renders only the
// changed segments, in a request of their own, on a client-side navigation. A proof that only
// fetches pages over HTTP never takes the second path.
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Browser, BrowserContext, Locator, Page } from 'playwright';
import { check } from '../cli-project/lib.js';

export interface User {
  id: string;
  email: string;
  name: string;
  role: string;
}

export const MIA: User = {
  id: 'u-member',
  email: 'mia@example.test',
  name: 'Mia Member',
  role: 'member',
};
export const OLU: User = {
  id: 'u-owner',
  email: 'olu@example.test',
  name: 'Olu Owner',
  role: 'owner',
};

export const cookieValue = (u: User): string =>
  encodeURIComponent(`${u.id}|${u.email}|${u.name}|${u.role}`);

export interface BrowserEnv {
  browser: Browser;
  web: string;
  /** The project's apps/web folder. */
  webDir: string;
  /** Console errors, warnings and page errors nobody expected, over the whole run. */
  problems: string[];
  /** Messages a check said it expects (a deliberate error, a missing page), kept for the record. */
  expected: string[];
  /** While a check provokes an error on purpose, the messages that may appear. */
  allow: RegExp[];
  contexts: BrowserContext[];
  /** Everything the web server has printed so far. */
  webLog: () => string;
}

export interface BrowserCheck {
  id: string;
  name: string;
  run(env: BrowserEnv): Promise<string | void>;
}

const URL_TIMEOUT = 15_000;

async function signedIn(env: BrowserEnv, user: User | null, scheme?: 'light' | 'dark') {
  const context = await env.browser.newContext({
    viewport: { width: 1280, height: 900 },
    colorScheme: scheme ?? 'light',
  });
  env.contexts.push(context);
  if (user)
    await context.addCookies([{ name: 'test_user', value: cookieValue(user), url: env.web }]);
  const page = await context.newPage();
  page.setDefaultTimeout(URL_TIMEOUT);
  const note = (what: string) => {
    if (env.allow.some(re => re.test(what))) env.expected.push(what);
    else env.problems.push(what);
  };
  page.on('console', m => {
    if (m.type() !== 'error' && m.type() !== 'warning') return;
    note(`console.${m.type()}: ${m.text()} (${m.location().url})`);
  });
  page.on('pageerror', e => note(`pageerror: ${e.message}`));
  return { context, page };
}

/** Marks the document, so a later read shows whether it is still the one that was loaded. */
async function mark(page: Page): Promise<string> {
  const token = `doc-${Math.random().toString(36).slice(2)}`;
  await page.evaluate(`window.__shellMarker = ${JSON.stringify(token)}`);
  return token;
}

async function sameDocument(page: Page, token: string, where: string): Promise<void> {
  const now = await page.evaluate('window.__shellMarker');
  check(
    now === token,
    `${where}: the page did a full document load (the marker set on window is gone)`
  );
}

const nav = (page: Page): Locator => page.locator('aside nav[aria-label="Main navigation"]');
const bodyText = (page: Page): Promise<string> => page.locator('body').innerText();

async function seen(page: Page, text: string | RegExp, where: string): Promise<void> {
  try {
    await page.getByText(text).first().waitFor({ state: 'visible' });
  } catch {
    throw new Error(
      `${where}: "${String(text)}" never appeared. The page shows:\n${(await bodyText(page)).slice(0, 500)}`
    );
  }
}

async function onPath(page: Page, path: string, where: string): Promise<void> {
  try {
    await page.waitForURL(u => u.pathname === path, { timeout: URL_TIMEOUT });
  } catch {
    throw new Error(`${where}: expected ${path}, the browser is at ${page.url()}`);
  }
}

/** Clicks `link`, then expects `path`, `text` and the same document. */
async function follow(
  page: Page,
  token: string,
  link: Locator,
  path: string,
  text: string | RegExp,
  where: string
): Promise<void> {
  await link.click();
  await onPath(page, path, where);
  await seen(page, text, where);
  await sameDocument(page, token, where);
}

const frame = async (page: Page): Promise<boolean> => (await page.locator('aside').count()) > 0;

async function openMenu(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'Account menu' }).click();
  const menu = page.getByRole('menu');
  await menu.waitFor({ state: 'visible' });
  return menu;
}

async function closeMenu(page: Page): Promise<void> {
  await page.keyboard.press('Escape');
  await page.getByRole('menu').waitFor({ state: 'hidden' });
}

/** The user menu's name for the signed-in user, read by opening it. */
async function menuText(page: Page): Promise<string> {
  const menu = await openMenu(page);
  const text = await menu.innerText();
  await closeMenu(page);
  return text;
}

const dashboardSeen = (page: Page, name: string, where: string) =>
  seen(page, `Welcome back, ${name}.`, where);

/** Lines of a server log that report an error: Next.js prints `⨯` before them, and ApiError by name. */
export function errorLines(log: string): string[] {
  return log.split('\n').filter(l => l.trimStart().startsWith('⨯') || l.includes('[ApiError]'));
}

/** Put into the second copy of the runtime by run.ts, so the build can be searched for it. */
export const SECOND_COPY_MARKER = 'stacks-second-copy-marker-8f2d41c7';

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await filesUnder(full)));
    else out.push(full);
  }
  return out;
}

export const browserChecks: BrowserCheck[] = [
  {
    id: 'b0',
    name: 'the build contains a second copy of the runtime (the demo module resolves its own)',
    async run(env) {
      let hits = 0;
      for (const f of await filesUnder(join(env.webDir, '.next/server'))) {
        if (!/\.(js|mjs)$/.test(f)) continue;
        if ((await readFile(f, 'utf8')).includes(SECOND_COPY_MARKER)) hits++;
      }
      check(
        hits > 0,
        'the second copy is not in the server build, so the checks below would not exercise two copies'
      );
      return `found in ${hits} server file(s)`;
    },
  },
  {
    id: 'b1',
    name: 'click through dashboard, demo page, settings, demo settings panel and back: no full load',
    async run(env) {
      const { page } = await signedIn(env, MIA);
      await page.goto(`${env.web}/`);
      await dashboardSeen(page, MIA.name, 'dashboard');
      await seen(page, 'Demo summary card', 'dashboard card');
      const token = await mark(page);

      await follow(
        page,
        token,
        nav(page).getByRole('link', { name: 'Demo items' }),
        '/items',
        'Demo list',
        'dashboard -> /items'
      );
      await seen(page, 'Signed in as Mia Member', '/items session');
      await seen(page, 'Footer note added by another module.', '/items slot fill');
      await follow(
        page,
        token,
        nav(page).getByRole('link', { name: 'Settings' }),
        '/settings',
        'Manage your account and your organization.',
        '/items -> /settings'
      );
      const list = page.getByRole('navigation', { name: 'Settings sections' });
      const personal = list.locator('div', { has: page.locator('h2', { hasText: 'Personal' }) });
      check(
        (await personal.getByRole('link', { name: 'Demo plan' }).count()) > 0,
        'the "auto" panel is not under Personal for a session with no organization'
      );
      check(
        (await list.locator('h2', { hasText: 'Organization' }).count()) === 0,
        'an Organization group is shown with no organization'
      );
      await follow(
        page,
        token,
        list.getByRole('link', { name: 'Demo preferences' }),
        '/settings/demo',
        'Send me demo notifications',
        '/settings -> /settings/demo'
      );
      await seen(page, 'Demo preferences page', '/settings/demo title');
      await follow(
        page,
        token,
        list.getByRole('link', { name: 'Demo plan' }),
        '/settings/plan',
        'Demo plan page',
        '/settings/demo -> /settings/plan'
      );
      await follow(
        page,
        token,
        nav(page).getByRole('link', { name: 'Dashboard' }),
        '/',
        'Demo summary card',
        '/settings/plan -> /'
      );
      await dashboardSeen(page, MIA.name, 'back on the dashboard');
      check(await frame(page), 'the dashboard lost its navigation frame');
    },
  },
  {
    id: 'b2',
    name: 'links between the (app), (auth) and (bare) layouts and back',
    async run(env) {
      const { page } = await signedIn(env, MIA);
      await page.goto(`${env.web}/items`);
      await seen(page, 'Demo list', '/items');
      const token = await mark(page);

      await follow(
        page,
        token,
        page.getByRole('link', { name: 'Go to the centered page' }),
        '/welcome',
        'Welcome to the demo',
        '(app) -> (auth)'
      );
      check(!(await frame(page)), 'the (auth) page is inside the navigation frame');
      await follow(
        page,
        token,
        page.getByRole('link', { name: 'Back to the demo list' }),
        '/items',
        'Demo list',
        '(auth) -> (app)'
      );
      check(await frame(page), 'back in (app) there is no navigation frame');
      await seen(page, 'Signed in as Mia Member', 'session after returning to (app)');

      await follow(
        page,
        token,
        page.getByRole('link', { name: 'Go to the bare page' }),
        '/bare-page',
        'The bare page',
        '(app) -> (bare)'
      );
      check(!(await frame(page)), 'the (bare) page is inside the navigation frame');
      await follow(
        page,
        token,
        page.getByRole('link', { name: 'Back to the demo list' }),
        '/items',
        'Demo list',
        '(bare) -> (app)'
      );

      // An (auth) page links to a (bare) one only through (app) here, so walk it the long way too.
      await follow(
        page,
        token,
        page.getByRole('link', { name: 'Go to the centered page' }),
        '/welcome',
        'Welcome to the demo',
        'second visit to (auth)'
      );
      await follow(
        page,
        token,
        page.getByRole('link', { name: 'Back to the demo list' }),
        '/items',
        'Demo list',
        'second return to (app)'
      );
    },
  },
  {
    id: 'b3',
    name: 'back and forward buttons across the three layouts',
    async run(env) {
      const { page } = await signedIn(env, MIA);
      await page.goto(`${env.web}/`);
      await seen(page, 'Demo summary card', 'dashboard');
      const token = await mark(page);
      const back = page.getByRole('link', { name: 'Back to the demo list' });

      await follow(
        page,
        token,
        nav(page).getByRole('link', { name: 'Demo items' }),
        '/items',
        'Demo list',
        'to /items'
      );
      await follow(
        page,
        token,
        page.getByRole('link', { name: 'Go to the centered page' }),
        '/welcome',
        'Welcome to the demo',
        'to /welcome'
      );
      await follow(page, token, back, '/items', 'Demo list', 'to /items again');
      await follow(
        page,
        token,
        page.getByRole('link', { name: 'Go to the bare page' }),
        '/bare-page',
        'The bare page',
        'to /bare-page'
      );
      await follow(page, token, back, '/items', 'Demo list', 'to /items a third time');

      // History: / /items /welcome /items /bare-page /items
      const steps: [string, string | RegExp, boolean][] = [
        ['/bare-page', 'The bare page', false],
        ['/items', 'Demo list', true],
        ['/welcome', 'Welcome to the demo', false],
        ['/items', 'Demo list', true],
        ['/', 'Demo summary card', true],
      ];
      for (const [path, text, framed] of steps) {
        await page.goBack();
        await onPath(page, path, `back to ${path}`);
        await seen(page, text, `back to ${path}`);
        await sameDocument(page, token, `back to ${path}`);
        check(
          (await frame(page)) === framed,
          `back to ${path}: the navigation frame is ${framed ? 'missing' : 'present'}`
        );
      }
      const forward: [string, string | RegExp, boolean][] = [
        ['/items', 'Demo list', true],
        ['/welcome', 'Welcome to the demo', false],
        ['/items', 'Demo list', true],
        ['/bare-page', 'The bare page', false],
      ];
      for (const [path, text, framed] of forward) {
        await page.goForward();
        await onPath(page, path, `forward to ${path}`);
        await seen(page, text, `forward to ${path}`);
        await sameDocument(page, token, `forward to ${path}`);
        check(
          (await frame(page)) === framed,
          `forward to ${path}: the navigation frame is ${framed ? 'missing' : 'present'}`
        );
      }
    },
  },
  {
    id: 'b4',
    name: 'router.refresh() after the session changes: user menu, gated navigation and header badge follow',
    async run(env) {
      const { page, context } = await signedIn(env, MIA);
      await page.goto(`${env.web}/items`);
      await seen(page, 'Signed in as Mia Member', 'member');
      const token = await mark(page);
      const as = async (u: User) =>
        context.addCookies([{ name: 'test_user', value: cookieValue(u), url: env.web }]);

      check((await menuText(page)).includes(MIA.name), 'the user menu does not show the member');
      check(
        (await nav(page).getByRole('link', { name: 'Restricted tools' }).count()) === 0,
        'a member sees the administrator navigation'
      );
      check(
        !(await bodyText(page)).includes('(administrator)'),
        'a member sees the administrator badge'
      );

      await as(OLU);
      await page.getByRole('button', { name: 'Refresh server data' }).click();
      await seen(page, 'Signed in as Olu Owner', 'refresh to owner: page');
      await nav(page).getByRole('link', { name: 'Restricted tools' }).waitFor({ state: 'visible' });
      await seen(page, /\(administrator\)/, 'refresh to owner: header badge (client component)');
      check(
        (await menuText(page)).includes(OLU.name),
        'after refresh the user menu still shows the member'
      );
      check(
        !(await menuText(page)).includes(MIA.name),
        'after refresh the user menu still names the old user'
      );
      await seen(page, 'Refreshed 1 times', 'client state kept across the refresh');
      await sameDocument(page, token, 'refresh');
      // The new navigation item must be a working link, with its text, not a raw key.
      check(
        !(await bodyText(page)).includes('demo.nav.admin'),
        'the admin label shows as a raw key'
      );

      await as(MIA);
      await page.getByRole('button', { name: 'Refresh server data' }).click();
      await seen(page, 'Signed in as Mia Member', 'refresh back to member');
      await nav(page)
        .getByRole('link', { name: 'Restricted tools' })
        .waitFor({ state: 'detached' });
      check(
        !(await bodyText(page)).includes('(administrator)'),
        'the administrator badge stayed after the role was lost'
      );
      await sameDocument(page, token, 'second refresh');

      // A different layout renders its own segment on the way back, so no refresh is needed there.
      await follow(
        page,
        token,
        page.getByRole('link', { name: 'Go to the centered page' }),
        '/welcome',
        'Welcome to the demo',
        'to (auth)'
      );
      await as(OLU);
      await follow(
        page,
        token,
        page.getByRole('link', { name: 'Back to the demo list' }),
        '/items',
        'Demo list',
        'back to (app)'
      );
      await seen(page, 'Signed in as Olu Owner', 'session read again on re-entering (app)');
      await nav(page).getByRole('link', { name: 'Restricted tools' }).waitFor({ state: 'visible' });
      await seen(page, /\(administrator\)/, 'badge after re-entering (app)');
    },
  },
  {
    id: 'b5',
    name: 'two users navigating at the same time for 30 iterations never see each other',
    async run(env) {
      const a = await signedIn(env, MIA);
      const b = await signedIn(env, OLU);
      await Promise.all([a.page.goto(`${env.web}/`), b.page.goto(`${env.web}/`)]);
      const tokens = [await mark(a.page), await mark(b.page)];
      const users = [
        { page: a.page, me: MIA, other: OLU, token: tokens[0] },
        { page: b.page, me: OLU, other: MIA, token: tokens[1] },
      ];
      const leak = async (page: Page, other: User, where: string) => {
        const text = await bodyText(page);
        for (const needle of [other.name, other.email, other.name.split(' ')[0]]) {
          check(
            !text.includes(needle),
            `${where}: the page shows "${needle}", who is the other user`
          );
        }
      };
      const route: [string, string, string | RegExp][] = [
        ['Demo items', '/items', 'Demo list'],
        ['Settings', '/settings', 'Manage your account'],
        ['Dashboard', '/', 'Demo summary card'],
      ];
      const iterations = 30;
      for (let i = 0; i < iterations; i++) {
        const [label, path, text] = route[i % route.length];
        await Promise.all(
          users.map(async u => {
            await follow(
              u.page,
              u.token,
              nav(u.page).getByRole('link', { name: label }),
              path,
              text,
              `${u.me.name} #${i} -> ${path}`
            );
            await leak(u.page, u.other, `${u.me.name} #${i} ${path}`);
            if (path === '/') await dashboardSeen(u.page, u.me.name, `${u.me.name} #${i}`);
          })
        );
        // Every fifth round both also ask the server to render again.
        if (i % 5 === 4) {
          await Promise.all(
            users.map(async u => {
              await u.page.goto(`${env.web}/items`);
              await mark(u.page).then(t => (u.token = t));
              await u.page.getByRole('button', { name: 'Refresh server data' }).click();
              await seen(u.page, `Signed in as ${u.me.name}`, `${u.me.name} #${i} refresh`);
              await leak(u.page, u.other, `${u.me.name} #${i} after refresh`);
            })
          );
          await Promise.all(users.map(u => u.page.goto(`${env.web}/`)));
          for (const u of users) u.token = await mark(u.page);
        }
      }

      // The same, at the server: full pages and client-navigation payloads interleaved. The flight
      // payload is what a client-side navigation receives; it carries every string the page used.
      const ask = async (u: User, path: string, rsc: boolean): Promise<string> => {
        const res = await fetch(`${env.web}${path}`, {
          headers: { cookie: `test_user=${cookieValue(u)}`, ...(rsc ? { rsc: '1' } : {}) },
        });
        return res.text();
      };
      for (let i = 0; i < 30; i++) {
        const path = ['/items', '/settings', '/', '/settings/demo'][i % 4];
        const rsc = i % 2 === 0;
        const [mia, olu] = await Promise.all([ask(MIA, path, rsc), ask(OLU, path, rsc)]);
        check(
          mia.includes(MIA.email) || mia.includes('Mia Member') || mia.includes('>MM<'),
          `#${i} ${path}: Mia's response does not know Mia`
        );
        check(
          !/Olu|olu@example/.test(mia),
          `#${i} ${path} (${rsc ? 'rsc' : 'html'}): Mia's response contains Olu`
        );
        check(
          !/Mia|mia@example/.test(olu),
          `#${i} ${path} (${rsc ? 'rsc' : 'html'}): Olu's response contains Mia`
        );
        check(
          !mia.includes('Restricted tools'),
          `#${i} ${path}: the member's response lists the administrator navigation`
        );
      }
      return `${iterations} navigations per user, 30 interleaved server pairs`;
    },
  },
  {
    id: 'b6',
    name: 'not-found and error boundary reached by link, then left by link',
    async run(env) {
      const { page } = await signedIn(env, MIA);
      await page.goto(`${env.web}/items`);
      await seen(page, 'Demo list', '/items');

      // The browser reports a failed resource and React reports the render error it caught; these
      // are what the page is meant to do here, and nothing else is allowed.
      // React reports a server render error in production as its error #441.
      env.allow = [
        /status of 404/,
        /Server Components render|digest|error #441/i,
        /no-such-page/,
        /\/boom/,
      ];
      try {
        await page.getByRole('link', { name: 'Go to a page that does not exist' }).click();
        await seen(page, 'Page not found', 'not-found page');
        // A missing page may be reached with a full load; either way it must be the shell's own.
        await seen(page, 'Back to the dashboard', 'not-found link');
        await page.getByRole('link', { name: 'Back to the dashboard' }).click();
        await onPath(page, '/', 'not-found -> /');
        await dashboardSeen(page, MIA.name, 'dashboard after not-found');
        const token2 = await mark(page);

        await follow(
          page,
          token2,
          nav(page).getByRole('link', { name: 'Demo items' }),
          '/items',
          'Demo list',
          '/ -> /items'
        );
        await page.getByRole('link', { name: 'Go to the failing page' }).click();
        await onPath(page, '/boom', 'failing page');
        await seen(page, 'Something went wrong', 'error boundary');
        check(await frame(page), 'the error boundary replaced the navigation frame');
        check(
          (await page.getByRole('button', { name: 'Try again' }).count()) === 1,
          'no retry button on the error boundary'
        );
        await sameDocument(page, token2, 'to the failing page');
        // The frame is still there, so leaving is an ordinary link.
        await follow(
          page,
          token2,
          nav(page).getByRole('link', { name: 'Dashboard' }),
          '/',
          'Demo summary card',
          'error -> dashboard'
        );
        await dashboardSeen(page, MIA.name, 'dashboard after the error');
        await follow(
          page,
          token2,
          nav(page).getByRole('link', { name: 'Demo items' }),
          '/items',
          'Demo list',
          'after the error, /items'
        );
      } finally {
        env.allow = [];
      }
    },
  },
  {
    id: 'b7',
    name: 'color scheme (next-themes): system, light, dark; kept in local storage, set before first paint, no hydration warning',
    async run(env) {
      const { page } = await signedIn(env, MIA, 'light');
      // Records every change of <html class>, and when the first paint happened, from before the
      // page's own scripts run: the class must be settled before anything is painted.
      await page.addInitScript(`
        window.__themeChanges = [];
        window.__firstPaint = null;
        new MutationObserver(list => {
          for (const m of list) window.__themeChanges.push({ at: performance.now(), cls: document.documentElement.className });
        }).observe(document, { attributes: true, subtree: true, attributeFilter: ['class'] });
        new PerformanceObserver(l => {
          for (const e of l.getEntries()) if (e.name === 'first-paint' && window.__firstPaint === null) window.__firstPaint = e.startTime;
        }).observe({ type: 'paint', buffered: true });
      `);
      const root = () => page.locator('html');
      const isDark = async () =>
        ((await root().getAttribute('class')) ?? '').split(/\s+/).includes('dark');
      // The pixel the browser paints for the page background (the color may be written in oklch).
      const luminance = async () =>
        (await page.evaluate(`(() => {
          const c = document.createElement('canvas'); c.width = c.height = 1;
          const x = c.getContext('2d'); x.fillStyle = getComputedStyle(document.body).backgroundColor;
          x.fillRect(0, 0, 1, 1); const d = x.getImageData(0, 0, 1, 1).data;
          return (d[0] + d[1] + d[2]) / 3;
        })()`)) as number;
      const light = async () => (await luminance()) > 240;
      const dark = async () => (await luminance()) < 40;
      const stored = () => page.evaluate("localStorage.getItem('theme')") as Promise<string | null>;
      const choose = async (name: string) => {
        const menu = await openMenu(page);
        await menu.getByRole('menuitemradio', { name }).click();
        await page.getByRole('menu').waitFor({ state: 'hidden' });
      };

      await page.goto(`${env.web}/`);
      await dashboardSeen(page, MIA.name, 'dashboard');
      check(!(await isDark()), 'a visitor with no choice on a light device got the dark class');
      check(await light(), 'system on a light device is not light');
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.waitForFunction("document.documentElement.classList.contains('dark')");
      check(await dark(), 'system does not follow a dark device');
      await page.emulateMedia({ colorScheme: 'light' });
      await page.waitForFunction("!document.documentElement.classList.contains('dark')");

      await choose('Dark');
      await page.waitForFunction("document.documentElement.classList.contains('dark')");
      check(await dark(), 'dark did not apply');
      check(
        (await stored()) === 'dark',
        `the stored choice is ${String(await stored())}, expected dark`
      );
      // The root layout does not force a scheme on the server; next-themes sets it in the browser.
      const raw = await (
        await fetch(`${env.web}/`, { headers: { cookie: `test_user=${cookieValue(MIA)}` } })
      ).text();
      check(!/<html[^>]*class="[^"]*dark/.test(raw), 'the server forced a scheme nobody chose');
      check(
        raw.includes('localStorage'),
        'the page carries no script that applies the stored scheme'
      );

      await page.reload();
      await dashboardSeen(page, MIA.name, 'dashboard after reload');
      check(await isDark(), 'dark did not survive a reload');
      const changes = (await page.evaluate('window.__themeChanges')) as {
        at: number;
        cls: string;
      }[];
      const firstPaint = (await page.evaluate('window.__firstPaint')) as number | null;
      // Hydration may write the same class again; what matters is when "dark" first appeared.
      const firstDark = changes.find(c => c.cls.split(/\s+/).includes('dark'));
      check(
        firstPaint !== null && firstDark !== undefined && firstDark.at < firstPaint,
        `the dark class arrived after the first paint (a flash): ${JSON.stringify({ changes, firstPaint })}`
      );
      check(
        changes.every(c => c.cls.split(/\s+/).includes('dark')),
        `the scheme class flickered while loading: ${JSON.stringify(changes)}`
      );
      check(await dark(), 'dark is not applied after reload');
      const menu = await openMenu(page);
      check(
        (await menu.getByRole('menuitemradio', { name: 'Dark' }).getAttribute('aria-checked')) ===
          'true',
        'the menu does not show dark as chosen after a reload'
      );
      await closeMenu(page);

      // Client-side navigation keeps it, with the document untouched.
      const token = await mark(page);
      await follow(
        page,
        token,
        nav(page).getByRole('link', { name: 'Demo items' }),
        '/items',
        'Demo list',
        'navigate in dark'
      );
      check(await isDark(), 'dark was lost on navigation');

      await choose('Light');
      await page.waitForFunction("!document.documentElement.classList.contains('dark')");
      check(await light(), 'light did not apply');
      check((await stored()) === 'light', 'the stored choice is not light');
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.waitForTimeout(300);
      check(await light(), 'light did not hold against a dark device');

      await choose('System');
      await page.waitForFunction("document.documentElement.classList.contains('dark')");
      check(await dark(), 'system on a dark device is not dark');
      check((await stored()) === 'system', 'choosing system did not store system');
      await page.reload();
      await seen(page, 'Demo list', 'after choosing system and reloading');
      check(await isDark(), 'system did not survive a reload');
    },
  },
  {
    id: 'b7a',
    name: 'signed out: a page that loads data from the api ends at sign-in with next, and the server log has no error',
    async run(env) {
      const logFrom = env.webLog().length;
      const { page } = await signedIn(env, null);
      // The proxy records the path with its query, so `next` carries both.
      for (const [target, next] of [
        ['/private', '%2Fprivate'],
        ['/private?from=mail', '%2Fprivate%3Ffrom%3Dmail'],
      ]) {
        await page.goto(`${env.web}${target}`);
        await onPath(page, '/welcome-signin', `signed out ${target}`);
        check(
          page.url().endsWith(`/welcome-signin?next=${next}`),
          `signed out ${target}: the browser is at ${page.url()}, expected next=${next}`
        );
        await seen(page, 'Test sign-in', `signed out ${target}`);
      }
      // Client-side: the link from a signed-out page does not exist, so reach it by a full load only.
      await page.waitForTimeout(500);
      const bad = errorLines(env.webLog().slice(logFrom));
      check(
        bad.length === 0,
        `the web server logged errors for a signed-out visit:\n${bad.join('\n')}`
      );
    },
  },
  {
    id: 'b7b',
    name: 'signed in: the data page works; a 403 reaches the page as an error; a browser-side 401 stays with the component',
    async run(env) {
      const { page, context } = await signedIn(env, MIA);
      env.allow = [/401|403|digest|Server Components|#441|Failed to load resource/i];
      try {
        await page.goto(`${env.web}/private`);
        await seen(page, 'Note: private note from the api', 'signed-in data page');
        check(new URL(page.url()).pathname === '/private', `moved to ${page.url()}`);

        // 403 (a member opening the restricted page) is an error state, not a redirect.
        await page.goto(`${env.web}/admin`);
        await seen(page, 'Something went wrong', '403 from the api');
        check(
          new URL(page.url()).pathname === '/admin',
          `the 403 sent the browser to ${page.url()}`
        );

        // The session ends under an open page; the browser-side call reports 401 to the component.
        await page.goto(`${env.web}/private`);
        await seen(page, 'Private page', 'back on the data page');
        const token2 = await mark(page);
        await context.clearCookies();
        await page.getByRole('button', { name: 'Call the api from the browser' }).click();
        await seen(page, 'Browser call failed with 401', 'browser-side 401');
        check(
          new URL(page.url()).pathname === '/private',
          `the 401 moved the browser to ${page.url()}`
        );
        await sameDocument(page, token2, 'browser-side 401');
      } finally {
        env.allow = [];
      }
    },
  },
  {
    id: 'b7c',
    name: 'the frame follows a changed role when the tab returns, and when settings is opened by a link: no reload, input kept, no loop',
    async run(env) {
      const { page, context } = await signedIn(env, MIA);
      await page.goto(`${env.web}/private`);
      await seen(page, 'Private page', 'data page');
      await nav(page).getByRole('link', { name: 'Demo items' }).waitFor();
      const restricted = nav(page).getByRole('link', { name: 'Restricted tools' });
      check((await restricted.count()) === 0, 'a member sees the restricted navigation');
      const token = await mark(page);
      await page.getByTestId('draft').fill('half-typed text');

      const grant = async (u: User) =>
        context.addCookies([{ name: 'test_user', value: cookieValue(u), url: env.web }]);
      const away = async (): Promise<void> => {
        await page.evaluate(`(() => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
          document.dispatchEvent(new Event('visibilitychange'));
        })()`);
      };
      const back = async (): Promise<void> => {
        await page.evaluate(`(() => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
          document.dispatchEvent(new Event('visibilitychange'));
          window.dispatchEvent(new Event('focus'));
        })()`);
      };
      let rsc = 0;
      page.on('request', r => {
        // Prefetches also carry _rsc; only navigations and refreshes are counted.
        if (r.url().includes('_rsc=') && !r.headers()['next-router-prefetch']) rsc++;
      });

      await away();
      await grant(OLU);
      await back();
      await restricted.waitFor({ state: 'visible' });
      await sameDocument(page, token, 'returning to the tab');
      check(
        (await page.getByTestId('draft').inputValue()) === 'half-typed text',
        'the typed text was lost by the refresh'
      );
      await page.waitForTimeout(1500);
      check(
        rsc === 1,
        `returning to the tab made ${rsc} server request(s), expected 1 (event pair, no loop)`
      );

      // Throttled: another return within 30 seconds does not ask again.
      await away();
      await grant(MIA);
      await back();
      await page.waitForTimeout(1500);
      check((await restricted.count()) === 1, 'a second return within 30 seconds refreshed again');
      check(rsc === 1, `throttled return made ${rsc} server request(s)`);

      // Opening settings by a link refreshes at once, whatever the throttle says.
      await nav(page).getByRole('link', { name: 'Settings' }).click();
      await onPath(page, '/settings', 'settings link');
      await restricted.waitFor({ state: 'detached' });
      await sameDocument(page, token, 'settings link');
      await page.waitForTimeout(1000);
      const settled = rsc;
      await page.waitForTimeout(2500);
      check(
        rsc === settled,
        `server requests kept coming after settling: ${settled} then ${rsc} (a loop?)`
      );
    },
  },
  {
    id: 'b8',
    name: 'no console error, warning or hydration message in the whole browser run',
    async run(env) {
      check(
        env.problems.length === 0,
        `${env.problems.length} problem(s):\n${env.problems.slice(0, 12).join('\n')}`
      );
      check(
        env.expected.every(m =>
          /40[134]|digest|Server Components|#441|boom|no-such-page|Failed to load resource/i.test(m)
        ),
        `unexpected "expected" messages:\n${env.expected.join('\n')}`
      );
      return `${env.expected.length} message(s) from the deliberate not-found and error pages`;
    },
  },
];
