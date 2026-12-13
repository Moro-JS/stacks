// Run with: npx tsx tests/integration/web-shell/run.ts --pm pnpm|npm|all --dialect postgres|mysql|sqlite|all|every
// `all` is postgres and mysql, which need the compose databases from tests/integration/compose.yaml;
// `sqlite` needs no server; `every` is all three. Needs a current dist/ (npm run build).
//
// Creates real projects through the CLI's public functions with two fixture modules (`demo`, with
// pages, a nav item behind a permission, a settings panel and slot fills; `testid`, identity from a
// cookie), installs them with the real package manager, builds the Next.js app and renders it
// against a running api. Ports 36700-36799.
import { execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext } from 'playwright';
import { createProject } from '../../../src/cli/index.js';
import { beginRun } from '../_lib/temp.js';
import { SECOND_COPY_MARKER, browserChecks, errorLines, type BrowserEnv } from './browser.js';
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
  json,
  killGroup,
  resetDatabase,
  sql,
  useSqliteFile,
  setEnv,
  sh,
  sleep,
  start,
  terminate,
  waitFor,
  type Dialect,
  type Pm,
  type Running,
} from '../cli-project/lib.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const temp = beginRun('webshell');

function listArg<T extends string>(flag: string, all: T[]): T[] {
  const i = process.argv.indexOf(flag);
  const v = i >= 0 ? process.argv[i + 1] : 'all';
  if (v === 'all') return all;
  if ((all as string[]).includes(v)) return [v as T];
  throw new Error(`Usage: ${flag} ${all.join('|')}|all`);
}

/** The registry the proof installs from: the real providers plus this folder's fixture modules. */
async function buildRegistryWithFixtures(): Promise<string> {
  const { buildRegistry } = await import('../../../src/cli/registry/build.js');
  const root = temp.dir('registry');
  const from = join(root, 'src');
  await mkdir(join(from, 'providers'), { recursive: true });
  const skip = (p: string): boolean => !p.split('/').some(s => s === 'node_modules');
  for (const name of await readdir(join(REPO, 'registry/providers'))) {
    await cp(join(REPO, 'registry/providers', name), join(from, 'providers', name), {
      recursive: true,
      filter: skip,
    });
  }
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

// The catalog the page carries also holds the words, so look for the rendered badge.
const ADMIN_BADGE = /Demo header badge(<!-- -->)?\s*\(administrator\)/;
const MARKER = 'demo-server-only-marker-5d1f0c7e9a';
const origin = (port: number): string => `http://127.0.0.1:${port}`;
const cookieFor = (id: string, email: string, name: string, role: string): string =>
  `test_user=${encodeURIComponent(`${id}|${email}|${name}|${role}`)}`;
const MEMBER = cookieFor('u-member', 'mia@example.test', 'Mia Member', 'member');
const OWNER = cookieFor('u-owner', 'olu@example.test', 'Olu Owner', 'owner');

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await filesUnder(full)));
    else out.push(full);
  }
  return out;
}

async function seed(dialect: Dialect, db: string, titles: string[]): Promise<void> {
  // SQLite stores timestamps as epoch milliseconds, set by the app; the others have now().
  const now = dialect === 'sqlite' ? 'unixepoch() * 1000' : 'now()';
  for (const [i, title] of titles.entries()) {
    await sql(dialect, db, `insert into demo_items (id, title, created_at) values (?, ?, ${now})`, [
      `item-${i + 1}`,
      title,
    ]);
  }
}

async function page(
  url: string,
  cookie?: string
): Promise<{ status: number; location: string | null; html: string }> {
  const res = await fetch(url, {
    redirect: 'manual',
    headers: cookie ? { cookie } : {},
  });
  return { status: res.status, location: res.headers.get('location'), html: await res.text() };
}

async function runCombination(
  dialect: Dialect,
  pm: Pm,
  slot: number,
  registry: string,
  browser: Browser
) {
  const outcomes: Outcome[] = [];
  const base = 36700 + slot * 10;
  const ports = { api: base, health: base + 1, web: base + 2 };
  const api = origin(ports.api);
  const web = origin(ports.web);
  const tag = `${pm}/${dialect}`;
  const parent = temp.dir(`${pm}-${dialect}`);
  mkdirSync(parent, { recursive: true });
  const db = `ws_shell_${pm}_${dialect}`;
  temp.onCleanup(() => dropDatabase(dialect, db));
  const running: Running[] = [];
  let root = '';
  let webDir = '';
  let apiDir = '';
  let created = false;
  let apiProc: Running | undefined;
  let webProc: Running | undefined;
  const apiEnv = { API_INTERNAL_URL: api, NEXT_TELEMETRY_DISABLED: '1' };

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
      const msg = err instanceof Error ? err.message : String(err);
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

  const startApi = async (): Promise<void> => {
    apiProc = start(bin(root, 'apps/api', 'tsx'), ['--env-file=../../.env', 'src/api.ts'], apiDir, {
      PORT: String(ports.api),
    });
    running.push(apiProc);
    await waitFor(`${api}/health/ready`, apiProc, 'api');
  };
  const startWeb = async (): Promise<void> => {
    // The template's own start script: it runs the standalone server `next build` wrote.
    webProc = start(pm, ['run', 'start'], webDir, {
      ...apiEnv,
      WEB_PORT: String(ports.web),
      WEB_HOST: '127.0.0.1',
    });
    running.push(webProc);
    await waitFor(`${web}/welcome-signin`, webProc, 'web');
  };
  const stopWeb = async (): Promise<void> => {
    if (webProc) killGroup(webProc);
    webProc = undefined;
    // The port must be free before a new server is started on it.
    for (let i = 0; i < 50; i++) {
      const up = await fetch(`${web}/`).then(
        () => true,
        () => false
      );
      if (!up) return;
      await sleep(100);
    }
    throw new Error(`web server still answering on ${web} after being killed`);
  };

  console.log(`\n[${tag}] working in ${parent}`);
  try {
    await step('1', 'create, install, gen --check, tsc in apps/api and apps/web', async () => {
      const t0 = Date.now();
      const r = await createProject({
        name: 'shellproj',
        database: dialect,
        packageManager: pm,
        registry,
        modules: ['demo', 'testid'],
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
      p.soft('gen --check', () => {
        const g = cliOk(['gen', '--check'], root);
        check(/nothing to do/i.test(g), `gen --check reported work:\n${g}`);
      });
      p.soft('tsc apps/api', () => sh(bin(root, 'apps/api', 'tsc'), ['--noEmit'], apiDir));
      p.soft('tsc apps/web', () => sh(bin(root, 'apps/web', 'tsc'), ['--noEmit'], webDir));
      p.done();
      return `create ${((Date.now() - t0) / 1000).toFixed(1)}s total, ${pm} install ${((r.install.ms ?? 0) / 1000).toFixed(1)}s`;
    });
    if (created) {
      // A dependency tree can give a module its own physical copy of the runtime (a package
      // manager makes one per peer-dependency set). Make that happen for the demo module, so its
      // pages and the project's layouts import different copies for the rest of this run.
      await step('1b', 'the demo module resolves its own copy of @morojs/stacks', async () => {
        // npm hoists it to the root, pnpm links it into the workspace package.
        const installed = [webDir, root]
          .map(d => join(d, 'node_modules/@morojs/stacks'))
          .find(existsSync);
        check(installed, 'no installed @morojs/stacks to copy');
        const shared = realpathSync(installed);
        const own = join(root, 'modules/demo/web/node_modules/@morojs/stacks');
        rmSync(own, { recursive: true, force: true });
        mkdirSync(own, { recursive: true });
        cpSync(join(shared, 'package.json'), join(own, 'package.json'));
        cpSync(join(shared, 'dist'), join(own, 'dist'), { recursive: true });
        appendFileSync(
          join(own, 'dist/web/react/server.js'),
          `\nglobalThis.__secondCopy = '${SECOND_COPY_MARKER}';\n`
        );
        check(realpathSync(own) !== shared, 'the second copy is not a separate folder');
      });
    }
    if (!created) {
      skip('2-10', 'everything after create', 'step 1 failed');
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
    });
    const migrated = await step('2a', 'migrate a fresh database', async () => {
      cliOk(['migrate'], root);
    });

    const ok2 = await step('2b', 'next build; no server code in the browser bundle', async () => {
      nextBuild();
      const staticDir = join(webDir, '.next/static');
      check(existsSync(staticDir), `no ${staticDir} after the build`);
      const files = await filesUnder(staticDir);
      const text = new Map<string, string>();
      for (const f of files) {
        if (/\.(js|css|json|map|html|txt)$/.test(f)) text.set(f, await readFile(f, 'utf8'));
      }
      check(text.size > 0, 'no scannable files under .next/static');
      const p = collect();
      for (const needle of [MARKER, 'drizzle-orm', '@stack/db']) {
        p.soft(`"${needle}" in the browser bundle`, () => {
          const hits = [...text]
            .filter(([, c]) => c.includes(needle))
            .map(([f]) => f.replace(staticDir, ''));
          check(hits.length === 0, `found in ${hits.slice(0, 5).join(', ')}`);
        });
      }
      p.soft('stylesheet', () => {
        const css = [...text]
          .filter(([f]) => f.endsWith('.css'))
          .map(([, c]) => c)
          .join('\n');
        // A class only the UI package uses, one only a module uses, and the colour scheme switch.
        for (const needle of ['.bg-sidebar', '.tracking-tighter', 'color-scheme:dark']) {
          check(css.includes(needle), `the stylesheet has no ${needle}`);
        }
      });
      p.done();
      return `${files.length} static files scanned`;
    });

    if (!migrated || !ok2) {
      skip('3-10', 'running the app', 'migrate or build failed');
      return { tag, outcomes };
    }

    const up = await step(
      '3',
      'api and web start (template start script); signed out is sent to sign-in',
      async () => {
        await startApi();
        await startWeb();
        const home = await page(`${web}/`);
        check(
          home.status === 307 || home.status === 302 || home.status === 303,
          `GET / signed out returned ${home.status}, expected a redirect`
        );
        check(
          home.location !== null && /\/welcome-signin\?next=%2F$/.test(home.location),
          `redirect location was ${String(home.location)}, expected /welcome-signin?next=%2F`
        );
        const deep = await page(`${web}/items`);
        check(
          deep.location !== null && /\/welcome-signin\?next=%2Fitems$/.test(deep.location),
          `GET /items signed out redirected to ${String(deep.location)}, expected next=%2Fitems`
        );
        // A page that loads data from the api runs its call even though the layout redirects.
        const data = await page(`${web}/private`);
        check(
          data.location !== null && /\/welcome-signin\?next=%2Fprivate$/.test(data.location),
          `GET /private signed out redirected to ${String(data.location)}, expected next=%2Fprivate`
        );
        const signin = await page(`${web}/welcome-signin`);
        check(signin.status === 200, `sign-in page returned ${signin.status}`);
        check(
          signin.html.includes('Test sign-in'),
          'sign-in page does not show its title from the message catalog'
        );
        check(
          !signin.html.includes('aria-label="Main navigation"') && !/<aside\b/.test(signin.html),
          'sign-in page is rendered with the navigation frame; it should use the auth layout'
        );
        check(
          !signin.html.includes('>testid.signin.title<'),
          'sign-in page shows a raw message key'
        );
        await sleep(300);
        const logged = errorLines(webProc?.output() ?? '');
        check(
          logged.length === 0,
          `the web server logged errors while serving signed-out visitors:\n${logged.join('\n')}`
        );
      }
    );
    if (!up) {
      skip('4-10', 'signed-in behaviour', 'start failed');
      return { tag, outcomes };
    }

    await step(
      '4',
      'member: frame, nav label from the catalog, no admin label, both fills',
      async () => {
        const r = await page(`${web}/`, MEMBER);
        check(r.status === 200, `GET / as member returned ${r.status}\n${r.html.slice(0, 600)}`);
        const p = collect();
        p.soft('demo nav label', () => {
          check(r.html.includes('Demo items'), 'the nav label "Demo items" is not in the page');
          check(!r.html.includes('>demo.nav.items<'), 'the nav shows the raw key demo.nav.items');
        });
        p.soft('admin label hidden', () => {
          check(
            !r.html.includes('Restricted tools'),
            'the admin-only nav label "Restricted tools" is in the page'
          );
          check(
            !r.html.includes('demo.nav.admin'),
            'the admin-only key demo.nav.admin is in the page'
          );
        });
        p.soft('dashboard.cards fill', () =>
          check(r.html.includes('Demo summary card'), 'the dashboard.cards fill is not rendered')
        );
        p.soft('shell.header fill', () => {
          check(r.html.includes('Demo header badge'), 'the shell.header fill is not rendered');
          check(!ADMIN_BADGE.test(r.html), 'the header fill shows the admin text to a member');
        });
        p.soft('frame', () => {
          check(/<aside\b/.test(r.html), 'no sidebar in the app frame');
          check(
            r.html.includes('aria-label="Main navigation"'),
            'the navigation has no accessible name'
          );
          check(
            r.html.includes('Mia Member') || r.html.includes('>MM<'),
            'the user menu does not show the user'
          );
        });
        p.done();
      }
    );

    await step('5', 'owner ("*"): the admin nav label and page are available', async () => {
      const r = await page(`${web}/`, OWNER);
      check(r.status === 200, `GET / as owner returned ${r.status}`);
      const p = collect();
      p.soft('label', () =>
        check(r.html.includes('Restricted tools'), 'the owner does not see "Restricted tools"')
      );
      p.soft('header', () =>
        check(ADMIN_BADGE.test(r.html), 'the header fill does not know the owner is an admin')
      );
      await p.softAsync('admin page', async () => {
        const a = await page(`${web}/admin`, OWNER);
        check(
          a.status === 200 && a.html.includes(MARKER),
          `GET /admin as owner: ${a.status}, secret ${a.html.includes(MARKER) ? 'shown' : 'missing'}`
        );
      });
      await p.softAsync('api permission', async () => {
        const denied = await json(`${web}/api/demo/secret`, { headers: { cookie: MEMBER } });
        check(
          denied.status === 403,
          `member GET /api/demo/secret returned ${denied.status}, expected 403`
        );
        const ok = await json(`${web}/api/demo/secret`, { headers: { cookie: OWNER } });
        check(ok.status === 200, `owner GET /api/demo/secret returned ${ok.status}`);
      });
      p.done();
    });

    await step(
      '6',
      '/items renders rows loaded through the server client, inside the frame',
      async () => {
        await seed(dialect, db, ['First demo row', 'Second demo row']);
        const r = await page(`${web}/items`, MEMBER);
        check(r.status === 200, `GET /items returned ${r.status}\n${r.html.slice(0, 600)}`);
        const p = collect();
        p.soft('rows', () => {
          check(
            r.html.includes('First demo row') && r.html.includes('Second demo row'),
            'seeded rows are not rendered'
          );
        });
        p.soft('frame', () =>
          check(/<aside\b/.test(r.html), 'the page is not inside the app frame')
        );
        p.soft('slot fill from another module', () =>
          check(
            r.html.includes('Footer note added by another module.'),
            'the demo.items-footer slot did not render the fill that testid declares'
          )
        );
        p.done();
      }
    );

    await step('7', '/settings lists the panel under Personal; the panel renders', async () => {
      const s = await page(`${web}/settings`, MEMBER);
      check(s.status === 200, `GET /settings returned ${s.status}`);
      const p = collect();
      p.soft('group', () => {
        check(
          /Personal<\/h2>[\s\S]*?Demo preferences/.test(s.html),
          'Demo preferences is not listed under the Personal group'
        );
        check(
          !s.html.includes('Organisation</h2>'),
          'an Organisation group is shown with no organisation'
        );
      });
      await p.softAsync('panel page', async () => {
        const d = await page(`${web}/settings/demo`, MEMBER);
        check(d.status === 200, `GET /settings/demo returned ${d.status}`);
        check(d.html.includes('Demo preferences page'), 'the panel page title is missing');
        check(d.html.includes('Send me demo notifications'), 'the client form did not render');
        check(/Personal<\/h2>/.test(d.html), 'the panel page has no settings side list');
      });
      p.done();
    });

    await step('9', '/api/demo/items through the web server returns the api envelope', async () => {
      const direct = await json(`${api}/api/demo/items`, { headers: { cookie: MEMBER } });
      const viaWeb = await json(`${web}/api/demo/items`, { headers: { cookie: MEMBER } });
      check(viaWeb.status === 200, `via web: ${viaWeb.status} ${JSON.stringify(viaWeb.body)}`);
      check(
        JSON.stringify(viaWeb.body) === JSON.stringify(direct.body),
        `rewrite differs from the api: ${JSON.stringify(viaWeb.body)} vs ${JSON.stringify(direct.body)}`
      );
      const body = viaWeb.body as { success?: boolean; data?: { title: string }[] };
      check(
        body.success === true && body.data?.length === 2,
        `unexpected envelope ${JSON.stringify(body)}`
      );
    });

    await step(
      '9b',
      'in a real browser: client-side navigation, refresh, isolation, schemes',
      async () => {
        const env: BrowserEnv = {
          browser,
          web,
          webDir,
          problems: [],
          expected: [],
          allow: [],
          contexts: [] as BrowserContext[],
          webLog: () => webProc?.output() ?? '',
        };
        const p = collect();
        const notes: string[] = [];
        try {
          for (const c of browserChecks) {
            const t0 = Date.now();
            await p.softAsync(`${c.id} ${c.name}`, async () => {
              const note = await c.run(env);
              notes.push(
                `${c.id} ${((Date.now() - t0) / 1000).toFixed(1)}s${note ? ` (${note})` : ''}`
              );
            });
          }
        } finally {
          for (const c of env.contexts) await c.close().catch(() => undefined);
        }
        p.done();
        return notes.join(', ');
      }
    );

    await step('8', 'a project override in messages/en.json replaces the module text', async () => {
      await stopWeb();
      const file = join(webDir, 'messages/en.json');
      const messages = JSON.parse(await readFile(file, 'utf8')) as Record<string, string>;
      messages['demo.nav.items'] = 'Things (project wording)';
      await writeFile(file, `${JSON.stringify(messages, null, 2)}\n`);
      nextBuild();
      await startWeb();
      const r = await page(`${web}/`, MEMBER);
      check(r.status === 200, `GET / returned ${r.status}`);
      check(r.html.includes('Things (project wording)'), 'the override text is not rendered');
      check(
        !r.html.includes('Demo items'),
        'the module wording still appears next to the override'
      );
    });

    await step(
      '10',
      'remove demo + gen: apps/web typechecks, builds, and the pages are gone',
      async () => {
        await stopWeb();
        if (apiProc) await terminate(apiProc, 'api');
        apiProc = undefined;
        cliOk(['remove', 'demo'], root);
        cliOk(['gen'], root);
        const p = collect();
        p.soft('gen --check', () => {
          const g = cliOk(['gen', '--check'], root);
          check(/nothing to do/i.test(g), `gen --check reported work:\n${g}`);
        });
        // The build left route types for the removed pages behind; the script regenerates them.
        p.soft('typecheck apps/web', () => sh(pm, ['run', 'typecheck'], webDir));
        p.soft('tsc apps/api', () => sh(bin(root, 'apps/api', 'tsc'), ['--noEmit'], apiDir));
        p.soft('files', () => {
          check(!existsSync(join(root, 'modules/demo')), 'modules/demo still exists');
          check(
            !existsSync(join(webDir, 'app/(app)/(modules)/items')),
            'the /items page stub is still there'
          );
          check(
            existsSync(join(webDir, 'app/(auth)/(modules)/welcome-signin')),
            'the testid page stub is gone'
          );
        });
        p.done();
        nextBuild();
        await startApi();
        await startWeb();
        const gone = await page(`${web}/items`, MEMBER);
        check(gone.status === 404, `GET /items after remove returned ${gone.status}, expected 404`);
        const home = await page(`${web}/`, MEMBER);
        check(home.status === 200, `GET / after remove returned ${home.status}`);
        check(
          // The project's override text stays in its own catalog; what must go is the rendered UI.
          !home.html.includes('href="/items"') && !home.html.includes('Demo summary card'),
          'demo UI still rendered after remove'
        );
        check(
          existsSync(join(webDir, '.next/standalone/apps/web/server.js')),
          'no standalone server after the rebuild'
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
const registry = await buildRegistryWithFixtures();
const browser = await chromium.launch();
temp.onCleanup(() => browser.close());
const results: Awaited<ReturnType<typeof runCombination>>[] = [];
let slot = 0;
for (const pm of pms) {
  for (const dialect of dialects) {
    const t0 = Date.now();
    try {
      results.push(await runCombination(dialect, pm, slot++, registry, browser));
    } catch (err) {
      console.log(`  FAIL unexpected error: ${(err as Error).stack}`);
      results.push({
        tag: `${pm}/${dialect}`,
        outcomes: [{ step: 'run', ok: false, ms: Date.now() - t0, detail: String(err) }],
      });
    }
  }
}

await browser.close().catch(() => undefined);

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
