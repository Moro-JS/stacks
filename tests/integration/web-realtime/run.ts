// Run with: npx tsx tests/integration/web-realtime/run.ts --pm pnpm|npm|all --dialect postgres|mysql|all
// Needs the compose databases and Redis from tests/integration/compose.yaml and a current dist/.
//
// Creates a real project through the CLI with the realtime module and the pubsub-redis provider
// from this repository plus two fixture modules (`testid`, identity from a cookie; `ticker`, a page
// that lists what arrives through `useRealtime`, routes that publish, and a queue job that
// publishes from the worker). Installs with the real package manager, migrates, builds the
// Next.js app and starts TWO api processes, one worker and the web app, then drives headless
// Chromium through what a person would see. Ports 37300-37349, databases ws_webrealtime_*.
//
// `--reuse <project root>` (one combination only) skips create, install and build and reuses the
// project a previous failed run kept with --keep; for working on the scenarios.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import WebSocket from 'ws';
import { createProject } from '../../../src/cli/index.js';
import { beginRun } from '../_lib/temp.js';
import {
  CLIENT,
  MORO,
  REPO,
  bin,
  check,
  cli,
  cliOk,
  dropDatabase,
  killGroup,
  postJson,
  resetDatabase,
  setEnv,
  sh,
  sleep,
  start,
  stripAnsi,
  targets,
  terminate,
  waitFor,
  type Dialect,
  type Pm,
  type Running,
} from '../cli-project/lib.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const temp = beginRun('webrealtime');
const REDIS_URL = 'redis://127.0.0.1:56379';

function listArg<T extends string>(flag: string, all: T[]): T[] {
  const i = process.argv.indexOf(flag);
  const v = i >= 0 ? process.argv[i + 1] : 'all';
  if (v === 'all') return all;
  if ((all as string[]).includes(v)) return [v as T];
  throw new Error(`Usage: ${flag} ${all.join('|')}|all`);
}

/**
 * The registry the proof installs from: the real providers, the real realtime module and this
 * folder's fixtures. The ticker's web package imports the realtime web package, and the manifest
 * can only spell that dependency one way per package manager (`workspace:*` for pnpm, `*` for
 * npm), so there is one registry per package manager.
 */
async function buildRegistry(pm: Pm): Promise<string> {
  const { buildRegistry: build } = await import('../../../src/cli/registry/build.js');
  const root = temp.dir(`registry-${pm}`);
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
  await cp(join(REPO, 'registry/modules/realtime'), join(from, 'modules/realtime'), {
    recursive: true,
    filter: skip,
  });
  await cp(join(HERE, 'fixtures/modules'), join(from, 'modules'), { recursive: true });
  const manifest = join(from, 'modules/ticker/module.json');
  const json = JSON.parse(await readFile(manifest, 'utf8'));
  json.dependencies.web['@modules/realtime-web'] = pm === 'pnpm' ? 'workspace:*' : '*';
  await writeFile(manifest, `${JSON.stringify(json, null, 2)}\n`);
  const out = join(root, 'registry');
  await build({ from, out });
  return out;
}

interface Outcome {
  step: string;
  ok: boolean;
  ms: number;
  detail: string;
}

const origin = (port: number): string => `http://127.0.0.1:${port}`;
const cookieValue = (id: string, email: string, name: string): string =>
  encodeURIComponent(`${id}|${email}|${name}|user`);
const ALICE = { id: 'u-alice', cookie: cookieValue('u-alice', 'alice@example.test', 'Alice') };
const BOB = { id: 'u-bob', cookie: cookieValue('u-bob', 'bob@example.test', 'Bob') };

// Installed in every page before its own scripts: records the sockets the page opens and every
// frame in either direction, so the proof can see joins, leaves and what was delivered.
const SPY = `(() => {
  const Native = window.WebSocket;
  const log = (window.__ws = { sockets: [], frames: [], statuses: [], closed: [] });
  window.WebSocket = new Proxy(Native, {
    construct(target, args) {
      const ws = new target(...args);
      const sock = log.sockets.length;
      log.sockets.push(String(args[0]));
      const send = ws.send.bind(ws);
      ws.send = data => {
        log.frames.push({ dir: 'out', sock, data: String(data) });
        return send(data);
      };
      ws.addEventListener('close', () => log.closed.push(sock));
      ws.addEventListener('message', e => log.frames.push({ dir: 'in', sock, data: String(e.data) }));
      return ws;
    },
  });
  let last = null;
  setInterval(() => {
    const el = document.querySelector('[data-testid="status"]');
    const text = el ? el.textContent : null;
    if (text && text !== last) {
      last = text;
      log.statuses.push(text);
    }
  }, 20);
})();`;

interface Spy {
  sockets: string[];
  frames: { dir: 'in' | 'out'; sock: number; data: string }[];
  statuses: string[];
  closed: number[];
}

interface User {
  context: BrowserContext;
  page: Page;
}

async function runCombination(
  dialect: Dialect,
  pm: Pm,
  slot: number,
  registry: string,
  browser: Browser,
  reuse: string | undefined
) {
  const outcomes: Outcome[] = [];
  const base = 37300 + slot * 10;
  const ports = { api1: base, api2: base + 1, worker: base + 2, web: base + 3 };
  const api1 = origin(ports.api1);
  const api2 = origin(ports.api2);
  const web = origin(ports.web);
  const tag = `${pm}/${dialect}`;
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const db = `ws_webrealtime_${pm}_${dialect}`;
  temp.onCleanup(() => dropDatabase(dialect, db));
  const prefix = `webrealtime:${stamp}:`;
  // Copied into the repository's failures folder when the run fails; see temp.finish.
  const failDir = temp.dir('failures', `${pm}-${dialect}`);
  const running: Running[] = [];
  const procs: Partial<Record<'api1' | 'api2' | 'worker' | 'web', Running>> = {};
  const users: User[] = [];
  const consoleProblems: string[] = [];
  let root = reuse ?? '';
  let webDir = '';
  let apiDir = '';
  let created = false;
  let counter = 0;
  const token = (label: string): string => `${label}-${stamp}-${++counter}`;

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
      let msg = err instanceof Error ? err.message : String(err);
      const saved = await saveFailure(id).catch(() => '');
      if (saved) msg += `\n[saved ${saved}]`;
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

  /** A screenshot and the HTML of every open page, so a failure can be looked at afterwards. */
  const saveFailure = async (id: string): Promise<string> => {
    if (users.length === 0) return '';
    await mkdir(failDir, { recursive: true });
    for (const [name, proc] of Object.entries(procs)) {
      if (proc) await writeFile(join(failDir, `${name}.log`), stripAnsi(proc.output()));
    }
    for (const [i, u] of users.entries()) {
      if (u.page.isClosed()) continue;
      const name = `${id}-page${i}`;
      await u.page.screenshot({ path: join(failDir, `${name}.png`), fullPage: true });
      await writeFile(join(failDir, `${name}.html`), await u.page.content());
    }
    return failDir;
  };

  // Each check runs even when an earlier one fails, so one defect does not hide the others.
  const collect = () => {
    const problems: string[] = [];
    return {
      async soft(what: string, fn: () => void | Promise<void>) {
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

  const nextBuild = (): void => {
    try {
      execFileSync(bin(root, 'apps/web', 'next'), ['build'], {
        cwd: webDir,
        encoding: 'utf8',
        stdio: 'pipe',
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, API_INTERNAL_URL: api1, NEXT_TELEMETRY_DISABLED: '1' },
      });
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string };
      throw new Error(`next build failed in ${webDir}\n${e.stdout ?? ''}\n${e.stderr ?? ''}`);
    }
  };

  const tsx = (): string => bin(root, 'apps/api', 'tsx');
  const startApi = async (which: 'api1' | 'api2'): Promise<void> => {
    const proc = start(tsx(), ['--env-file=../../.env', 'src/api.ts'], apiDir, {
      PORT: String(ports[which]),
    });
    running.push(proc);
    procs[which] = proc;
    await waitFor(`${origin(ports[which])}/health/ready`, proc, which);
  };
  const startWorker = async (): Promise<void> => {
    const proc = start(tsx(), ['--env-file=../../.env', 'src/worker.ts'], apiDir, {
      HEALTH_PORT: String(ports.worker),
    });
    running.push(proc);
    procs.worker = proc;
    await waitFor(`${origin(ports.worker)}/health`, proc, 'worker');
  };
  const startWeb = async (): Promise<void> => {
    // The template's own start script: it runs the standalone server `next build` wrote.
    const proc = start(pm, ['run', 'start'], webDir, {
      API_INTERNAL_URL: api1,
      NEXT_TELEMETRY_DISABLED: '1',
      WEB_PORT: String(ports.web),
      WEB_HOST: '127.0.0.1',
    });
    running.push(proc);
    procs.web = proc;
    await waitFor(`${web}/welcome-signin`, proc, 'web');
  };
  const stopAll = async (): Promise<void> => {
    for (const name of ['api1', 'api2', 'worker'] as const) {
      const p = procs[name];
      if (p && !p.exited()) await terminate(p, name);
      procs[name] = undefined;
    }
  };

  // ---- browsers --------------------------------------------------------------------------

  const newUser = async (who?: { cookie: string }): Promise<User> => {
    const context = await browser.newContext();
    if (who) {
      await context.addCookies([{ name: 'test_user', value: who.cookie, url: web }]);
    }
    await context.addInitScript(SPY);
    const page = await context.newPage();
    const user = { context, page };
    users.push(user);
    page.on('pageerror', e => consoleProblems.push(`uncaught: ${e.message}`));
    page.on('console', m => {
      const text = m.text();
      if (m.type() !== 'error' && !(m.type() === 'warning' && /hydrat/i.test(text))) return;
      // The browser logs a refused or dropped WebSocket as an error of its own; the restart
      // check expects those, and what the page does about them is checked separately.
      if (/WebSocket connection to/.test(text)) return;
      consoleProblems.push(`${m.type()}: ${text}`);
    });
    return user;
  };
  const spy = (page: Page): Promise<Spy> => page.evaluate(() => (window as any).__ws as Spy);
  const status = (page: Page): Promise<string | null> =>
    page.locator('[data-testid="status"]').textContent();
  const waitStatus = async (page: Page, want: string, ms = 20_000): Promise<void> => {
    try {
      await page.waitForFunction(
        w => document.querySelector('[data-testid="status"]')?.textContent === w,
        want,
        { timeout: ms }
      );
    } catch {
      throw new Error(`status never became "${want}" (it is "${await status(page)}")`);
    }
  };
  const items = (page: Page): Promise<string[]> =>
    page.locator('[data-testid="events"] li').allTextContents();
  const count = async (page: Page, text: string): Promise<number> =>
    (await items(page)).filter(t => t.includes(text)).length;
  const waitItem = async (page: Page, text: string, ms = 10_000): Promise<void> => {
    const end = Date.now() + ms;
    while ((await count(page, text)) === 0) {
      check(
        Date.now() < end,
        `"${text}" never appeared. The list holds: ${(await items(page)).join(' | ') || '(nothing)'}`
      );
      await sleep(50);
    }
  };
  /** Appears, and then does not appear a second time. */
  const expectOnce = async (page: Page, text: string): Promise<void> => {
    await waitItem(page, text);
    await sleep(700);
    const n = await count(page, text);
    check(n === 1, `"${text}" appeared ${n} times, expected exactly once`);
  };
  const expectNever = async (page: Page, text: string, ms = 1200): Promise<void> => {
    await sleep(ms);
    const n = await count(page, text);
    check(n === 0, `"${text}" appeared ${n} time(s) on a page that should not receive it`);
  };
  const publish = async (api: string, room: string, text: string): Promise<void> => {
    const r = await postJson(`${api}/api/ticker/publish`, { room, event: 'note', data: { text } });
    check(
      r.status === 200,
      `publish through ${api} returned ${r.status} ${JSON.stringify(r.body)}`
    );
  };
  const enqueue = async (room: string, text: string): Promise<void> => {
    const r = await postJson(`${api1}/api/ticker/enqueue`, { room, event: 'note', data: { text } });
    check(r.status === 200, `enqueue returned ${r.status} ${JSON.stringify(r.body)}`);
  };

  /** A socket with no browser: what a script or another client would do. */
  const rawSocket = (
    url: string,
    cookie?: string
  ): Promise<{ status: number | null; opened: boolean; ws: WebSocket; frames: any[] }> =>
    new Promise(resolve => {
      const ws = new WebSocket(url, { headers: cookie ? { cookie: `test_user=${cookie}` } : {} });
      const frames: any[] = [];
      const result = { status: null as number | null, opened: false, ws, frames };
      ws.on('unexpected-response', (_req, res) => {
        result.status = res.statusCode ?? 0;
        res.resume();
        resolve(result);
      });
      ws.on('open', () => {
        result.opened = true;
        resolve(result);
      });
      ws.on('message', data => frames.push(JSON.parse(String(data))));
      ws.on('error', () => {
        if (!result.opened && result.status === null) resolve(result);
      });
    });
  const frameOf = async (frames: any[], event: string, room: string, ms = 5000): Promise<any> => {
    const end = Date.now() + ms;
    for (;;) {
      const f = frames.find(x => x.event === event && x.data?.room === room);
      if (f) return f;
      check(Date.now() < end, `no "${event}" frame for ${room}; got ${JSON.stringify(frames)}`);
      await sleep(25);
    }
  };

  // ---- the run ---------------------------------------------------------------------------

  console.log(`\n[${tag}] redis prefix ${prefix}`);
  try {
    await step('1', 'create, install, gen --check, tsc in apps/api and apps/web', async () => {
      const t0 = Date.now();
      let installMs = 0;
      if (!reuse) {
        const parent = temp.dir(`${pm}-${dialect}`);
        await mkdir(parent, { recursive: true });
        console.log(`  working in ${parent}`);
        const r = await createProject({
          name: 'rtproj',
          database: dialect,
          packageManager: pm,
          registry,
          modules: ['realtime', 'ticker', 'testid', 'pubsub-redis'],
          link: true,
          linkMoro: MORO,
          linkClient: CLIENT,
          cwd: parent,
        });
        root = r.root;
        installMs = r.install?.ms ?? 0;
        check(r.install, 'create did not run the package manager');
      }
      webDir = join(root, 'apps/web');
      apiDir = join(root, 'apps/api');
      created = true;
      const p = collect();
      await p.soft('installed modules', () => {
        for (const m of ['realtime', 'ticker', 'testid', 'pubsub-redis', 'queue-db']) {
          check(existsSync(join(root, 'modules', m)), `modules/${m} was not installed`);
        }
      });
      await p.soft('the redis package is installed through the package manager', () => {
        const out = execFileSync(
          'node',
          ['-e', "import('redis').then(m => console.log(typeof m.createClient))"],
          { cwd: join(root, 'modules/pubsub-redis/server'), encoding: 'utf8' }
        );
        check(out.trim() === 'function', `import('redis') from the provider gave "${out.trim()}"`);
      });
      await p.soft('gen --check', () => {
        const g = cliOk(['gen', '--check'], root);
        check(/nothing to do/i.test(g), `gen --check reported work:\n${g}`);
      });
      await p.soft(
        'tsc apps/api',
        () => void sh(bin(root, 'apps/api', 'tsc'), ['--noEmit'], apiDir)
      );
      await p.soft(
        'tsc apps/web',
        () => void sh(bin(root, 'apps/web', 'tsc'), ['--noEmit'], webDir)
      );
      p.done();
      return `${((Date.now() - t0) / 1000).toFixed(1)}s total, ${pm} install ${(installMs / 1000).toFixed(1)}s`;
    });
    if (!created) {
      skip('2-10', 'everything after create', 'step 1 failed');
      return { tag, outcomes };
    }

    await resetDatabase(dialect, db);
    await setEnv(root, {
      DATABASE_URL: targets[dialect].url(db),
      REDIS_URL,
      PUBSUB_PREFIX: prefix,
      PORT: String(ports.api1),
      HEALTH_PORT: String(ports.worker),
      API_INTERNAL_URL: api1,
    });
    const migrated = await step('2a', 'migrate a fresh database', async () => {
      cliOk(['migrate'], root);
    });
    const built = await step('2b', 'next build', async () => {
      if (!reuse) nextBuild();
      check(
        existsSync(join(webDir, '.next/standalone/apps/web/server.js')),
        'no standalone server'
      );
    });
    if (!migrated || !built) {
      skip('3-10', 'running the app', 'migrate or build failed');
      return { tag, outcomes };
    }

    const up = await step('3', 'two api processes, one worker and the web app start', async () => {
      await startApi('api1');
      await startApi('api2');
      await startWorker();
      await startWeb();
      const p = collect();
      await p.soft('api 2 is a different process', () => {
        check(procs.api1!.child.pid !== procs.api2!.child.pid, 'api 1 and api 2 share a pid');
      });
      p.done();
    });
    if (!up) {
      skip('B1-B9', 'browser checks', 'start failed');
      return { tag, outcomes };
    }

    // Shared by the checks below: Alice, signed in, on the ticker page.
    let alice: User | undefined;
    const aliceRoom = `user:${ALICE.id}`;

    await step('B1', 'signed in, the ticker page shows the status open', async () => {
      alice = await newUser(ALICE);
      const res = await alice.page.goto(`${web}/ticker`);
      check(res?.status() === 200, `GET /ticker returned ${res?.status()}`);
      await waitStatus(alice.page, 'open');
      const s = await spy(alice.page);
      check(s.sockets.length === 1, `the page opened ${s.sockets.length} sockets, expected 1`);
      const url = new URL(s.sockets[0]!);
      check(
        url.host === `127.0.0.1:${ports.web}` && url.pathname === '/api/realtime',
        `the socket went to ${s.sockets[0]}, expected the web origin at /api/realtime`
      );
      const joins = s.frames.filter(f => f.dir === 'out' && JSON.parse(f.data).event === 'join');
      const rooms = joins.map(f => JSON.parse(f.data).data.room).sort();
      check(
        JSON.stringify(rooms) === JSON.stringify(['ticker:all', aliceRoom]),
        `joins were ${JSON.stringify(rooms)}: one per room expected, however many components listen`
      );
    });
    if (!alice) {
      skip('B2-B9', 'browser checks', 'B1 failed');
      return { tag, outcomes };
    }
    const a = alice.page;

    await step(
      'B2',
      'events from api 1, api 2 and the worker each appear exactly once',
      async () => {
        const t = { one: token('via-api1'), two: token('via-api2'), job: token('via-worker') };
        const t2 = { one: token('all-api1'), two: token('all-api2'), job: token('all-worker') };
        const p = collect();
        // The socket is held by api 1 (the web app's api address); api 2 holds none.
        await publish(api1, aliceRoom, t.one);
        await publish(api2, aliceRoom, t.two);
        await enqueue(aliceRoom, t.job);
        await publish(api1, 'ticker:all', t2.one);
        await publish(api2, 'ticker:all', t2.two);
        await enqueue('ticker:all', t2.job);
        for (const text of [...Object.values(t), ...Object.values(t2)]) {
          await p.soft(text, () => expectOnce(a, text));
        }
        await p.soft('second listener', async () => {
          const second = await a.locator('[data-testid="second"]').textContent();
          check(
            second === '3',
            `the second listener on the user room heard ${second} events, expected 3`
          );
        });
        p.done();
      }
    );

    let bob: User | undefined;
    await step('B3', "a second user gets ticker:all but not the first user's events", async () => {
      bob = await newUser(BOB);
      await bob.page.goto(`${web}/ticker`);
      await waitStatus(bob.page, 'open');
      const mine = token('alice-only');
      const shared = token('everyone');
      const bobs = token('bob-only');
      await publish(api2, aliceRoom, mine);
      await publish(api2, 'ticker:all', shared);
      await publish(api1, `user:${BOB.id}`, bobs);
      const p = collect();
      await p.soft('alice hears her own and the shared room', async () => {
        await expectOnce(a, mine);
        await expectOnce(a, shared);
        await expectNever(a, bobs, 300);
      });
      await p.soft('bob hears the shared room and his own', async () => {
        await expectOnce(bob!.page, shared);
        await expectOnce(bob!.page, bobs);
        await expectNever(bob!.page, mine, 300);
      });
      p.done();
    });

    await step(
      'B4',
      "a socket without a session is refused at the upgrade; another user's room is refused",
      async () => {
        const p = collect();
        for (const target of [
          `ws://127.0.0.1:${ports.api1}/api/realtime`,
          `ws://127.0.0.1:${ports.api2}/api/realtime`,
          `ws://127.0.0.1:${ports.web}/api/realtime`,
        ]) {
          await p.soft(`anonymous ${target}`, async () => {
            const s = await rawSocket(target);
            check(s.status === 401, `the upgrade got HTTP ${s.status}, expected 401`);
            check(!s.opened, 'the socket opened');
            await sleep(200);
            check(!s.opened, 'the socket opened after the refusal');
          });
          await p.soft(`forged cookie ${target}`, async () => {
            const s = await rawSocket(target, 'not-a-session');
            check(s.status === 401 && !s.opened, `status ${s.status}, opened ${s.opened}`);
          });
        }
        await p.soft("a joined socket asking for another user's room", async () => {
          const s = await rawSocket(`ws://127.0.0.1:${ports.api2}/api/realtime`, BOB.cookie);
          check(s.opened, `a signed-in socket was refused with ${s.status}`);
          s.ws.send(JSON.stringify({ event: 'join', data: { room: `user:${BOB.id}` } }));
          s.ws.send(JSON.stringify({ event: 'join', data: { room: aliceRoom } }));
          s.ws.send(JSON.stringify({ event: 'join', data: { room: 'nope:1' } }));
          s.ws.send(JSON.stringify({ event: 'join', data: { room: 'ticker:all' } }));
          await frameOf(s.frames, 'joined', `user:${BOB.id}`);
          await frameOf(s.frames, 'refused', aliceRoom);
          await frameOf(s.frames, 'refused', 'nope:1');
          await frameOf(s.frames, 'joined', 'ticker:all');
          const leak = token('must-not-leak');
          await publish(api1, aliceRoom, leak);
          await sleep(500);
          check(
            !s.frames.some(f => f.event === 'message' && JSON.stringify(f).includes(leak)),
            "the refused socket received the room's message"
          );
          s.ws.close();
        });
        p.done();
      }
    );

    await step(
      'B5',
      'restarting the api the browser is connected to: status changes, rooms come back',
      async () => {
        const before = (await spy(a)).statuses.length;
        await terminate(procs.api1!, 'api 1');
        procs.api1 = undefined;
        await sleep(300);
        const down = (await spy(a)).statuses.slice(before);
        check(
          down.length > 0 && down.every(s => s !== 'open'),
          `after api 1 stopped the page showed ${JSON.stringify(down)}, expected it to leave "open"`
        );
        await startApi('api1');
        await waitStatus(a, 'open', 45_000);
        const s = await spy(a);
        check(
          s.sockets.length >= 2,
          `the page used ${s.sockets.length} socket(s); a reconnect makes a new one`
        );
        const last = s.sockets.length - 1;
        const rejoined = s.frames
          .filter(f => f.sock === last && f.dir === 'out' && JSON.parse(f.data).event === 'join')
          .map(f => JSON.parse(f.data).data.room)
          .sort();
        check(
          JSON.stringify(rejoined) === JSON.stringify(['ticker:all', aliceRoom]),
          `after the reconnect the page joined ${JSON.stringify(rejoined)}, expected both rooms once`
        );
        const p = collect();
        const viaTwo = token('after-restart-api2');
        const viaOne = token('after-restart-api1');
        const viaJob = token('after-restart-worker');
        await publish(api2, aliceRoom, viaTwo);
        await publish(api1, 'ticker:all', viaOne);
        await enqueue(aliceRoom, viaJob);
        for (const text of [viaTwo, viaOne, viaJob]) await p.soft(text, () => expectOnce(a, text));
        p.done();
        return `status went ${JSON.stringify([...new Set((await spy(a)).statuses.slice(before))])}`;
      }
    );

    await step(
      'B6',
      'navigating away and back leaves no duplicate subscriptions and no joined rooms',
      async () => {
        const p = collect();
        for (let round = 1; round <= 3; round++) {
          await a.getByRole('link', { name: 'Go to the quiet page' }).click();
          await a.getByTestId('quiet').waitFor();
          const during = token(`while-away-${round}`);
          const mark = (await spy(a)).frames.length;
          await publish(api2, aliceRoom, during);
          await publish(api2, 'ticker:all', during);
          await sleep(400);
          const s = await spy(a);
          await p.soft(`round ${round}: rooms left`, () => {
            const sent = s.frames.filter(f => f.dir === 'out').map(f => JSON.parse(f.data));
            for (const room of [aliceRoom, 'ticker:all']) {
              check(
                sent.some(f => f.event === 'leave' && f.data.room === room),
                `no leave was sent for ${room} when the page unmounted`
              );
            }
          });
          await p.soft(`round ${round}: nothing delivered while away`, () => {
            const got = s.frames.slice(mark).filter(f => f.dir === 'in' && f.data.includes(during));
            check(
              got.length === 0,
              `the quiet page received ${got.length} message(s) for rooms it left`
            );
          });
          await a.getByRole('link', { name: 'Back to the ticker' }).click();
          await waitStatus(a, 'open');
        }
        const after = token('after-navigation');
        await publish(api2, aliceRoom, after);
        await publish(api1, 'ticker:all', after);
        await p.soft('each event once after three round trips', async () => {
          await waitItem(a, after);
          await sleep(700);
          const n = await count(a, after);
          check(n === 2, `"${after}" appeared ${n} times, expected 2 (one per room)`);
          const second = await a.locator('[data-testid="second"]').textContent();
          check(second === '1', `the second listener heard ${second} events, expected 1`);
        });
        await p.soft('a page that does not use the hook opens no socket', async () => {
          const quiet = await newUser(ALICE);
          await quiet.page.goto(`${web}/quiet`);
          await quiet.page.getByTestId('quiet').waitFor();
          await sleep(1500);
          const s = await spy(quiet.page);
          check(s.sockets.length === 0, `the quiet page opened ${s.sockets.length} socket(s)`);
        });
        p.done();
      }
    );

    await step(
      'B6b',
      'clicking between pages keeps the document and the shared socket; leaving the hook closes it',
      async () => {
        const p = collect();
        await a.evaluate(() => ((window as any).__marker = 'kept'));
        const before = await spy(a);
        const socketsBefore = before.sockets.length;
        const mark = before.frames.length;
        await a.getByRole('link', { name: 'Go to the second ticker page' }).click();
        await a.getByTestId('more').waitFor();
        await waitStatus(a, 'open');
        await sleep(1500);
        await p.soft('hook page to hook page: no reload, no reconnect, own room kept', async () => {
          check(
            (await a.evaluate(() => (window as any).__marker)) === 'kept',
            'the document was reloaded'
          );
          const s = await spy(a);
          check(
            s.sockets.length === socketsBefore && s.closed.length === before.closed.length,
            `the socket was replaced: ${s.sockets.length} opened (was ${socketsBefore}), ${s.closed.length} closed`
          );
          const sent = s.frames
            .slice(mark)
            .filter(f => f.dir === 'out')
            .map(f => JSON.parse(f.data));
          check(
            !sent.some(f => f.data?.room === aliceRoom),
            `the shared room was left or joined again: ${JSON.stringify(sent)}`
          );
          check(
            sent.some(f => f.event === 'leave' && f.data.room === 'ticker:all'),
            'the room only the first page listened to was not left'
          );
          await publish(api2, aliceRoom, token('on-second-page'));
          await a.waitForFunction(
            () => document.querySelector('[data-testid="more-count"]')?.textContent === '1'
          );
        });
        await a.getByRole('link', { name: 'Go to the quiet page' }).click();
        await a.getByTestId('quiet').waitFor();
        await p.soft('a server page reached by a link renders with the session', async () => {
          const who = await a.getByTestId('quiet-user').textContent();
          check(who === 'Alice', `the quiet page shows "${who}", expected Alice`);
        });
        await sleep(2000);
        await p.soft('a page without the hook: the socket closes, no reload', async () => {
          const s = await spy(a);
          check(
            s.sockets.length === socketsBefore && s.closed.length === before.closed.length + 1,
            `${s.sockets.length} socket(s) opened, ${s.closed.length} closed; expected the one socket closed`
          );
          check(
            (await a.evaluate(() => (window as any).__marker)) === 'kept',
            'the document was reloaded'
          );
        });
        await a.getByRole('link', { name: 'Home' }).click();
        await a.waitForURL(`${web}/`);
        await p.soft('another shell page renders after the clicks', async () => {
          await a.getByText('Alice').first().waitFor({ timeout: 10_000 });
          check(
            (await a.evaluate(() => (window as any).__marker)) === 'kept',
            'the document was reloaded going home'
          );
        });
        // Back to the ticker for the steps after this one.
        for (let i = 0; i < 3; i++) await a.goBack();
        await waitStatus(a, 'open');
        p.done();
      }
    );

    await step('B7', 'signed out, no socket is opened', async () => {
      const p = collect();
      const visitor = await newUser();
      await p.soft('the hook on a page a signed-out visitor can reach', async () => {
        await visitor.page.goto(`${web}/ticker-open`);
        await waitStatus(visitor.page, 'closed');
        await sleep(2000);
        const s = await spy(visitor.page);
        check(s.sockets.length === 0, `a signed-out page opened ${s.sockets.length} socket(s)`);
        check(
          (await status(visitor.page)) === 'closed',
          `status is "${await status(visitor.page)}", expected closed`
        );
      });
      await p.soft('the app layout sends a signed-out visitor to sign in', async () => {
        const other = await newUser();
        await other.page.goto(`${web}/ticker`);
        await sleep(1000);
        check(
          other.page.url().includes('/welcome-signin'),
          `signed-out /ticker ended at ${other.page.url()}`
        );
        const s = await spy(other.page);
        check(s.sockets.length === 0, `the sign-in page opened ${s.sockets.length} socket(s)`);
      });
      p.done();
    });

    await step(
      'B8',
      'without the pub/sub provider: no delivery across processes, one warning, doctor says so',
      async () => {
        const p = collect();
        const doctorWith = cli(['doctor', '--replicas'], root);
        await p.soft('doctor --replicas passes the realtime check with pubsub-redis', () => {
          const out = stripAnsi(doctorWith.out + doctorWith.err);
          check(/^pass\s+Realtime has a backplane/m.test(out), `doctor --replicas said:\n${out}`);
        });
        await stopAll();
        cliOk(['remove', 'pubsub-redis'], root);
        cliOk(['gen'], root);
        await startApi('api1');
        await startApi('api2');
        await startWorker();
        const fresh = await newUser(ALICE);
        await fresh.page.goto(`${web}/ticker`);
        await waitStatus(fresh.page, 'open');
        const lost = token('other-pod');
        const local = token('same-pod');
        const dropped = token('worker-dropped');
        await publish(api2, aliceRoom, lost);
        await publish(api1, aliceRoom, local);
        await enqueue(aliceRoom, dropped);
        await enqueue(aliceRoom, `${dropped}-again`);
        await p.soft('the publish on the pod that holds the socket arrives', () =>
          expectOnce(fresh.page, local)
        );
        await p.soft('the publish on the other pod does not', () =>
          expectNever(fresh.page, lost, 800)
        );
        await p.soft("the worker's publishes are dropped", () =>
          expectNever(fresh.page, dropped, 800)
        );
        await p.soft('the worker warns once', async () => {
          // The queue polls, so the jobs take a moment; wait for the first warning, then long
          // enough for a second one to show if there were going to be one.
          const warned = () =>
            stripAnsi(procs.worker!.output())
              .split('\n')
              .filter(l => l.includes('needs a pubsub provider')).length;
          for (let i = 0; i < 200 && warned() === 0; i++) await sleep(100);
          await sleep(7000);
          const out = stripAnsi(procs.worker!.output());
          const warnings = out.split('\n').filter(l => l.includes('needs a pubsub provider'));
          check(
            warnings.length === 1,
            `the worker logged ${warnings.length} warnings, expected 1:\n${warnings.join('\n')}`
          );
        });
        await p.soft('doctor --replicas reports the missing backplane', () => {
          const d = cli(['doctor', '--replicas'], root);
          const out = stripAnsi(d.out + d.err);
          check(d.code !== 0, `doctor --replicas exited ${d.code}:\n${out}`);
          check(/^FAIL\s+Realtime has a backplane/m.test(out), `doctor --replicas said:\n${out}`);
        });
        p.done();
      }
    );

    await step(
      'B9',
      'no uncaught errors or hydration warnings; tsc and gen --check are clean',
      async () => {
        const p = collect();
        await p.soft('browser console', () => {
          check(consoleProblems.length === 0, consoleProblems.join('\n'));
        });
        await p.soft('gen --check', () => {
          const g = cliOk(['gen', '--check'], root);
          check(/nothing to do/i.test(g), `gen --check reported work:\n${g}`);
        });
        await p.soft(
          'tsc apps/api',
          () => void sh(bin(root, 'apps/api', 'tsc'), ['--noEmit'], apiDir)
        );
        await p.soft(
          'tsc apps/web',
          () => void sh(bin(root, 'apps/web', 'tsc'), ['--noEmit'], webDir)
        );
        p.done();
      }
    );
  } finally {
    for (const u of users) await u.context.close().catch(() => undefined);
    for (const p of running) killGroup(p);
  }
  return { tag, outcomes };
}

const pms = listArg<Pm>('--pm', ['pnpm', 'npm']);
const dialects = listArg<Dialect>('--dialect', ['postgres', 'mysql']);
const reuseAt = process.argv.indexOf('--reuse');
const reuse = reuseAt >= 0 ? process.argv[reuseAt + 1] : undefined;
const registries = new Map<Pm, string>();
if (!reuse) for (const pm of pms) registries.set(pm, await buildRegistry(pm));
const browser = await chromium.launch();
temp.onCleanup(() => browser.close());
const results: Awaited<ReturnType<typeof runCombination>>[] = [];
let slot = 0;
for (const pm of pms) {
  for (const dialect of dialects) {
    const t0 = Date.now();
    try {
      results.push(
        await runCombination(dialect, pm, slot++, registries.get(pm) ?? '', browser, reuse)
      );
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
await temp.finish(failedRun, [temp.dir('failures')]);
process.exit(failedRun ? 1 : 0);
