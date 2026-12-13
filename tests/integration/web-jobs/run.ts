// Run with: npx tsx tests/integration/web-jobs/run.ts --pm pnpm|npm|all --dialect postgres|mysql|sqlite|all|every
// `all` is postgres and mysql, which need the compose databases from tests/integration/compose.yaml;
// `sqlite` needs no server; `every` is all three. Needs a current dist/ and a Chromium
// for the `playwright` package (npx playwright install chromium).
//
// Proves the job administration page in a real browser. It creates a project through the CLI's
// public functions with three fixture modules (`testid`, identity from a cookie; `testorg`, an
// organisation role from a cookie; `flaky`, a job that fails or succeeds on request), installs with
// the real package manager, builds the Next.js app, starts api, worker and web, and drives
// /settings/jobs as an operator (both permissions), a viewer (read only), a member (neither) and
// an organisation owner whose platform role is `user` (neither: the jobs permissions are
// platform-wide). Ports 37170-37199; databases ws_webjobs_*.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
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
  json,
  killGroup,
  databaseEnv,
  dialectArg,
  dropDatabase,
  resetDatabase,
  setEnv,
  sh,
  sleep,
  start,
  useSqliteFile,
  waitFor,
  type Dialect,
  type Pm,
  type Running,
} from '../cli-project/lib.js';

const HERE = dirname(fileURLToPath(import.meta.url));

const temp = beginRun('webjobs');

function listArg<T extends string>(flag: string, all: T[]): T[] {
  const i = process.argv.indexOf(flag);
  const v = i >= 0 ? process.argv[i + 1] : 'all';
  if (v === 'all') return all;
  if ((all as string[]).includes(v)) return [v as T];
  throw new Error(`Usage: ${flag} ${all.join('|')}|all`);
}

/** The registry the proof installs from: the real providers, the identity fixture and `flaky`. */
async function buildRegistryWithFixtures(): Promise<string> {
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
  await cp(
    join(REPO, 'tests/integration/web-shell/fixtures/modules/testid'),
    join(from, 'modules/testid'),
    { recursive: true }
  );
  await cp(join(HERE, 'fixtures/modules/flaky'), join(from, 'modules/flaky'), { recursive: true });
  await cp(join(HERE, 'fixtures/modules/testorg'), join(from, 'modules/testorg'), {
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
const cookieFor = (id: string, email: string, name: string, role: string): string =>
  `test_user=${encodeURIComponent(`${id}|${email}|${name}|${role}`)}`;
const OPERATOR = cookieFor('u-operator', 'ola@example.test', 'Ola Operator', 'operator');
const VIEWER = cookieFor('u-viewer', 'vic@example.test', 'Vic Viewer', 'viewer');
const MEMBER = cookieFor('u-member', 'mia@example.test', 'Mia Member', 'member');
// An organisation owner (the `owner` role holds '*') whose platform role is the default `user`.
const ORG_OWNER = [
  cookieFor('u-owner', 'olga@example.test', 'Olga Owner', 'user'),
  'test_org=owner',
].join('; ');

// The module's own `defaultRoles` already give the operator both permissions; the proof adds
// only the read-only viewer it also needs, on top of the base template's `owner: ['*']`.
const ROLES = `// Role name -> permissions it holds.
import { defineRoles } from '@morojs/stacks/kit';
import { moduleRoles } from './roles.gen.js';

export const roles = defineRoles(moduleRoles, {
  owner: ['*'],
  viewer: ['jobs:read'],
});
`;

const FAILING = ['f-ruby', 'f-opal', 'f-jade'];
const SUCCEEDING = ['ok-ash', 'ok-elm'];
const DELAYED = 'later-oak';
const PADDING = 'p'.repeat(400);

async function runCombination(
  dialect: Dialect,
  pm: Pm,
  slot: number,
  registry: string,
  browser: Browser
) {
  const outcomes: Outcome[] = [];
  const base = 37170 + slot * 8;
  const ports = { api: base, health: base + 1, web: base + 2, workerHealth: base + 3 };
  const api = origin(ports.api);
  const web = origin(ports.web);
  const tag = `${pm}/${dialect}`;
  const parent = temp.dir(`${pm}-${dialect}`);
  await mkdir(parent, { recursive: true });
  const db = `ws_webjobs_${pm}_${dialect}`;
  temp.onCleanup(() => dropDatabase(dialect, db));
  const running: Running[] = [];
  let root = '';
  let webDir = '';
  let apiDir = '';
  let created = false;
  let workerProc: Running | undefined;
  const apiEnv = { API_INTERNAL_URL: api, NEXT_TELEMETRY_DISABLED: '1' };
  const contexts: BrowserContext[] = [];
  const watched: { page: Page; problems: string[] }[] = [];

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
      // What the browser was showing helps more than the timeout that followed.
      for (const w of watched.slice(-1)) {
        const seen = await w.page
          .evaluate(() => `${location.href}\n${document.body.innerText.slice(0, 700)}`)
          .catch(() => '');
        msg += `\n--- page ${seen}\n--- browser problems: ${w.problems.join(' | ') || 'none'}`;
      }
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

  /** A browser signed in as `cookie`, with every console error, warning and page error recorded. */
  const signedIn = async (cookie: string) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    contexts.push(context);
    // A caller may need several cookies (`a=1; b=2`).
    await context.addCookies(
      cookie.split('; ').map(pair => ({
        name: pair.slice(0, pair.indexOf('=')),
        value: pair.slice(pair.indexOf('=') + 1),
        url: web,
      }))
    );
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const problems: string[] = [];
    page.on('console', m => {
      if (m.type() === 'error' || m.type() === 'warning')
        problems.push(`console.${m.type()}: ${m.text()}`);
    });
    page.on('pageerror', e => problems.push(`pageerror: ${e.message}`));
    watched.push({ page, problems });
    return { context, page, problems };
  };

  /** One h1, labelled controls, named buttons: what a screen reader needs from the page. */
  const accessibility = async (page: Page) => {
    // A string, not a function: the test runner's transform adds helpers the page does not have.
    const found = (await page.evaluate(`(() => {
      const visible = el => !el.closest('[aria-hidden="true"]') && el.offsetParent !== null;
      const unlabeled = [...document.querySelectorAll('input,select,textarea,[role="combobox"]')]
        .filter(el => visible(el) && el.type !== 'hidden')
        .filter(el => !(el.labels && el.labels.length > 0) && !el.getAttribute('aria-label') && !el.getAttribute('aria-labelledby'))
        .map(el => el.outerHTML.slice(0, 140));
      const unnamed = [...document.querySelectorAll('button,a[href]')]
        .filter(visible)
        .filter(el => !(el.textContent || '').trim() && !el.getAttribute('aria-label') && !el.getAttribute('aria-labelledby') && !el.getAttribute('title'))
        .map(el => el.outerHTML.slice(0, 140));
      return { h1: document.querySelectorAll('h1').length, unlabeled, unnamed };
    })()`)) as { h1: number; unlabeled: string[]; unnamed: string[] };
    check(found.h1 === 1, `expected one h1, found ${found.h1}`);
    check(found.unlabeled.length === 0, `controls without a label:\n${found.unlabeled.join('\n')}`);
    check(
      found.unnamed.length === 0,
      `buttons or links without a name:\n${found.unnamed.join('\n')}`
    );
  };

  const until = async <T>(
    what: string,
    fn: () => Promise<T | undefined | false> | T | undefined | false,
    ms = 20_000
  ): Promise<T> => {
    const deadline = Date.now() + ms;
    for (;;) {
      const found = await fn();
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await sleep(150);
    }
  };

  /** Loads a page and waits for hydration, so the first click is not lost to a page still booting. */
  const visit = async (page: Page, url: string): Promise<void> => {
    await page.goto(url);
    await page.waitForLoadState('networkidle');
  };

  const admin = (path: string, cookie: string, init: RequestInit = {}) =>
    json(`${web}/api/queue-db${path}`, { ...init, headers: { ...(init.headers ?? {}), cookie } });
  const flaky = (method: string, path: string, body?: unknown) =>
    json(`${api}/api/flaky${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const enqueue = (label: string, outcome: 'fail' | 'ok', delaySeconds = 0) =>
    flaky('POST', '/enqueue', {
      label,
      outcome,
      delaySeconds,
      note: `n-${label}`,
      padding: PADDING,
      customer: { email: `${label}@example.test` },
    });
  const listAll = async (query = '') => {
    const r = await admin(`/jobs?limit=200${query}`, OPERATOR);
    check(r.status === 200, `listJobs ${r.status} ${JSON.stringify(r.body)}`);
    return (
      r.body as {
        data: { jobs: { id: string; name: string; status: string; payloadPreview: string }[] };
      }
    ).data.jobs;
  };
  const jobOf = async (label: string) => {
    const found = (await listAll('&name=flaky.')).find(j =>
      j.payloadPreview.includes(`"${label}"`)
    );
    check(found, `no flaky job labelled ${label}`);
    return found;
  };
  const rowOf = (page: Page, label: string): Locator =>
    page.getByRole('row').filter({ hasText: label });
  const text = async (l: Locator) => ((await l.textContent()) ?? '').trim();
  const stat = (page: Page, key: string) => text(page.locator(`[data-stat="${key}"] [data-value]`));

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

  const startApi = async (): Promise<void> => {
    const proc = start(
      bin(root, 'apps/api', 'tsx'),
      ['--env-file=../../.env', 'src/api.ts'],
      apiDir,
      { PORT: String(ports.api) }
    );
    running.push(proc);
    await waitFor(`${api}/health/ready`, proc, 'api');
  };
  const startWorker = async (): Promise<void> => {
    workerProc = start(
      bin(root, 'apps/api', 'tsx'),
      ['--env-file=../../.env', 'src/worker.ts'],
      apiDir,
      {
        HEALTH_PORT: String(ports.workerHealth),
      }
    );
    running.push(workerProc);
    await waitFor(`${origin(ports.workerHealth)}/health`, workerProc, 'worker');
  };
  const startWeb = async (): Promise<void> => {
    const proc = start(pm, ['run', 'start'], webDir, {
      ...apiEnv,
      WEB_PORT: String(ports.web),
      WEB_HOST: '127.0.0.1',
    });
    running.push(proc);
    await waitFor(`${web}/welcome-signin`, proc, 'web');
  };

  console.log(`\n[${tag}] working in ${parent}`);
  try {
    await step('1', 'create, install, gen --check, tsc in apps/api and apps/web', async () => {
      const t0 = Date.now();
      const r = await createProject({
        name: 'jobsproj',
        database: dialect,
        packageManager: pm,
        registry,
        modules: ['flaky', 'testid', 'testorg'],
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
      // The role map is the project's own file; the operator's grants come from the module's defaults.
      await writeFile(join(apiDir, 'src/roles.ts'), ROLES);
      const p = collect();
      p.soft('operator defaults', () => {
        const gen = readFileSync(join(apiDir, 'src/roles.gen.ts'), 'utf8');
        check(
          /operator[\s\S]*jobs:manage[\s\S]*jobs:read|operator[\s\S]*jobs:read[\s\S]*jobs:manage/.test(
            gen
          ),
          `roles.gen.ts does not give the operator the jobs permissions:\n${gen}`
        );
      });
      p.soft('gen --check', () => {
        const g = cliOk(['gen', '--check'], root);
        check(/nothing to do/i.test(g), `gen --check reported work:\n${g}`);
      });
      p.soft('tsc apps/api', () => sh(bin(root, 'apps/api', 'tsc'), ['--noEmit'], apiDir));
      p.soft('tsc apps/web', () => sh(bin(root, 'apps/web', 'tsc'), ['--noEmit'], webDir));
      p.soft('queue-db web files', () => {
        check(
          existsSync(join(root, 'modules/queue-db/web/register.ts')),
          'queue-db has no web package'
        );
        check(
          existsSync(join(webDir, 'app/(app)/(modules)/settings/jobs/page.tsx')),
          'gen wrote no page for /settings/jobs'
        );
      });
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
    });
    const migrated = await step('2a', 'migrate a fresh database', async () => {
      cliOk(['migrate'], root);
    });

    const builtOk = await step(
      '2b',
      'next build; no server code in the browser bundle',
      async () => {
        nextBuild();
        const staticDir = join(webDir, '.next/static');
        check(existsSync(staticDir), `no ${staticDir} after the build`);
        const files = (await filesUnder(staticDir)).filter(f =>
          /\.(js|css|json|map|html|txt)$/.test(f)
        );
        check(files.length > 0, 'no scannable files under .next/static');
        const hits: string[] = [];
        for (const f of files) {
          const content = await readFile(f, 'utf8');
          for (const needle of ['drizzle-orm', '@stack/db', 'queue_db_jobs']) {
            if (content.includes(needle)) hits.push(`${needle} in ${f.replace(staticDir, '')}`);
          }
        }
        check(
          hits.length === 0,
          `server code in the browser bundle:\n${hits.slice(0, 5).join('\n')}`
        );
        return `${files.length} static files scanned`;
      }
    );
    if (!migrated || !builtOk) {
      skip('3-9', 'running the app', 'migrate or build failed');
      return { tag, outcomes };
    }

    const up = await step(
      '3',
      'api and web start; the empty state is designed; signed out is sent to sign-in',
      async () => {
        // No worker yet, so the table is empty: nothing has enqueued the hourly cleanup either.
        await startApi();
        await startWeb();
        const signedOut = await fetch(`${web}/settings/jobs`, { redirect: 'manual' });
        const location = signedOut.headers.get('location') ?? '';
        check(
          signedOut.status >= 300 &&
            signedOut.status < 400 &&
            /\/welcome-signin\?next=/.test(location),
          `GET /settings/jobs signed out: ${signedOut.status} ${location}`
        );
        const { page, problems } = await signedIn(OPERATOR);
        await visit(page, `${web}/settings/jobs`);
        await page.getByRole('heading', { level: 1, name: 'Background jobs' }).waitFor();
        const p = collect();
        await p.softAsync('empty state', async () => {
          await page
            .getByRole('heading', { name: 'No background jobs' })
            .waitFor({ timeout: 5000 });
          check((await page.getByRole('table').count()) === 0, 'a table is shown with no jobs');
        });
        await p.softAsync('zero stats', async () => {
          for (const key of ['pending', 'active', 'done', 'failed']) {
            check((await stat(page, key)) === '0', `${key} card shows ${await stat(page, key)}`);
          }
          check(
            (await text(page.locator('[data-stat="oldest"]'))).includes('Nothing waiting'),
            'the wait card is wrong'
          );
        });
        await p.softAsync('accessibility', () => accessibility(page));
        p.soft('console', () => check(problems.length === 0, problems.join('\n')));
        p.done();
      }
    );
    if (!up) {
      skip('4-9', 'jobs and browser flows', 'start failed');
      return { tag, outcomes };
    }

    const seeded = await step(
      '4',
      'a worker runs failing and succeeding jobs; the api reports them',
      async () => {
        await startWorker();
        for (const label of FAILING)
          check((await enqueue(label, 'fail')).status === 200, `enqueue ${label}`);
        for (const label of SUCCEEDING)
          check((await enqueue(label, 'ok')).status === 200, `enqueue ${label}`);
        check((await enqueue(DELAYED, 'ok', 3600)).status === 200, 'enqueue the delayed job');
        const stats = await until('the worker to settle the jobs', async () => {
          const r = await admin('/stats', OPERATOR);
          const d = (r.body as { data?: { counts: Record<string, number> } }).data;
          return d &&
            d.counts.failed === FAILING.length &&
            d.counts.pending === 1 &&
            d.counts.active === 0
            ? d
            : undefined;
        });
        check(stats.counts.done >= SUCCEEDING.length, `done ${stats.counts.done}`);
      }
    );
    if (!seeded) {
      skip('5-9', 'browser flows', 'jobs were not seeded');
      return { tag, outcomes };
    }

    const operator = await signedIn(OPERATOR);
    const op = operator.page;

    await step(
      '5',
      'operator: settings lists the panel; stats and rows are right; relative times',
      async () => {
        await visit(op, `${web}/settings`);
        await op
          .getByRole('link', { name: /Background jobs/ })
          .first()
          .waitFor();
        await visit(op, `${web}/settings/jobs?name=flaky.`);
        await op.getByRole('heading', { level: 1, name: 'Background jobs' }).waitFor();
        const p = collect();
        const truth = (
          (await admin('/stats', OPERATOR)).body as { data: { counts: Record<string, number> } }
        ).data.counts;
        await p.softAsync('stat cards', async () => {
          for (const key of ['pending', 'active', 'done', 'failed']) {
            check(
              (await stat(op, key)) === String(truth[key]),
              `${key}: card ${await stat(op, key)}, api ${truth[key]}`
            );
          }
          check(
            (await stat(op, 'failed')) === String(FAILING.length),
            'the failed card is not the failed jobs'
          );
          check((await stat(op, 'oldest')) === '-', 'a job that is not due yet counts as waiting');
          const chips = await text(op.locator('section[aria-label="Queue summary"]'));
          check(/flaky\.task \(3\)/.test(chips), `no failed-by-name chip for flaky.task: ${chips}`);
        });
        await p.softAsync('rows', async () => {
          const all = [...FAILING, ...SUCCEEDING, DELAYED];
          for (const label of all) {
            check(
              (await rowOf(op, label).count()) === 1,
              `row for ${label}: ${await rowOf(op, label).count()}`
            );
          }
          check((await op.getByRole('row').count()) === all.length + 1, 'the table has other rows');
          const failedRow = await text(rowOf(op, FAILING[0]!));
          check(
            /Failed/.test(failedRow) && /flaky\.task/.test(failedRow) && /0?1 \/ 1/.test(failedRow),
            `row: ${failedRow}`
          );
          check(/flaky: forced failure/.test(failedRow), 'the failed row shows no error excerpt');
          check(!failedRow.includes(PADDING), 'the row carries the whole payload');
          check(
            /Done/.test(await text(rowOf(op, SUCCEEDING[0]!))),
            'the succeeding row is not Done'
          );
          check(/Pending/.test(await text(rowOf(op, DELAYED))), 'the delayed row is not Pending');
        });
        await p.softAsync('relative times', async () => {
          await until(
            'relative times',
            async () => {
              const times = await op.locator('tbody time').allTextContents();
              return (
                times.length > 0 && times.every(x => /ago|in \d|now|yesterday|tomorrow/.test(x))
              );
            },
            5000
          );
          const delayed = await text(rowOf(op, DELAYED).locator('time').nth(1));
          check(/^in \d+ (minutes?|hours?)$/.test(delayed), `the delayed job runs "${delayed}"`);
        });
        await p.softAsync('actions are shown', async () => {
          check(
            (await rowOf(op, FAILING[0]!)
              .getByRole('button', { name: /^Retry / })
              .count()) === 1,
            'no Retry on a failed row'
          );
          check(
            (await rowOf(op, FAILING[0]!)
              .getByRole('button', { name: /^Delete / })
              .count()) === 1,
            'no Delete'
          );
          check(
            (await rowOf(op, SUCCEEDING[0]!)
              .getByRole('button', { name: /^Retry / })
              .count()) === 0,
            'Retry on a done row'
          );
        });
        await p.softAsync('accessibility', () => accessibility(op));
        p.done();
      }
    );

    await step('6', 'operator: filter by status and by name prefix through the form', async () => {
      await visit(op, `${web}/settings/jobs`);
      await op.getByRole('heading', { level: 1 }).waitFor();
      const p = collect();
      await p.softAsync('status', async () => {
        await op.getByRole('combobox', { name: 'Status' }).click();
        await op.getByRole('option', { name: 'Failed' }).click();
        await op.getByRole('button', { name: 'Apply filters' }).click();
        await op.waitForURL(/status=failed/);
        await until(
          'only failed rows',
          async () => (await op.locator('tbody tr').count()) === FAILING.length
        );
        const badges = await op.locator('tbody tr td:nth-child(2)').allTextContents();
        check(
          badges.every(b => b.trim() === 'Failed'),
          `statuses: ${badges.join(',')}`
        );
        check(
          (await op.getByRole('combobox', { name: 'Status' }).textContent())?.includes('Failed') ===
            true,
          'the select forgot its value'
        );
      });
      await p.softAsync('name prefix', async () => {
        await op.getByLabel('Job name starts with').fill('flaky.');
        await op.getByRole('button', { name: 'Apply filters' }).click();
        await op.waitForURL(/name=flaky\./);
        check(
          (await op.locator('tbody tr').count()) === FAILING.length,
          'status and name did not combine'
        );
        await op.getByLabel('Job name starts with').fill('nosuch.');
        await op.getByRole('button', { name: 'Apply filters' }).click();
        await op
          .getByRole('heading', { name: 'No jobs match these filters' })
          .waitFor({ timeout: 10_000 });
        await op.getByRole('link', { name: 'Clear filters' }).click();
        await op.waitForURL(url => !url.search);
        await until(
          'every job again',
          async () => (await op.locator('tbody tr').count()) > FAILING.length
        );
      });
      p.done();
    });

    await step(
      '6b',
      'operator: moving between pages by link never reloads the document',
      async () => {
        await visit(op, `${web}/settings`);
        await op
          .getByRole('link', { name: /Background jobs/ })
          .first()
          .waitFor();
        const marked = (): Promise<boolean> =>
          op.evaluate(() => (window as any).__marker === 'kept');
        await op.evaluate(() => ((window as any).__marker = 'kept'));
        const p = collect();
        await p.softAsync('settings to the jobs page', async () => {
          await op
            .getByRole('link', { name: /Background jobs/ })
            .first()
            .click();
          await op.getByRole('heading', { level: 1, name: 'Background jobs' }).waitFor();
          await op.locator('[data-stat="failed"] [data-value]').waitFor();
          check(await marked(), 'the document was reloaded');
          check(
            (await stat(op, 'failed')) !== null && (await op.locator('tbody tr').count()) > 0,
            'the jobs page rendered without its stats or rows'
          );
        });
        await p.softAsync(
          'the filter form keeps the document and the back button works',
          async () => {
            await op.getByRole('combobox', { name: 'Status' }).click();
            await op.getByRole('option', { name: 'Failed' }).click();
            await op.getByRole('button', { name: 'Apply filters' }).click();
            await op.waitForURL(/status=failed/);
            await until(
              'only failed rows',
              async () => (await op.locator('tbody tr').count()) === FAILING.length
            );
            check(await marked(), 'applying the filter reloaded the document');
            await op.goBack();
            await op.waitForURL(url => !url.search);
            await until(
              'every job again',
              async () => (await op.locator('tbody tr').count()) > FAILING.length
            );
            check(await marked(), 'the back button reloaded the document');
          }
        );
        await p.softAsync('the failed-by badge and the clear link', async () => {
          await op
            .getByRole('link', { name: /^flaky\.\S* \(\d+\)$/ })
            .first()
            .click();
          await op.waitForURL(/status=failed&name=/);
          await until(
            'only failed rows',
            async () => (await op.locator('tbody tr').count()) === FAILING.length
          );
          await op.getByLabel('Job name starts with').fill('nosuch.');
          await op.getByRole('button', { name: 'Apply filters' }).click();
          await op.getByRole('link', { name: 'Clear filters' }).click();
          await op.waitForURL(url => !url.search);
          await until(
            'every job again',
            async () => (await op.locator('tbody tr').count()) > FAILING.length
          );
          check(await marked(), 'following the links reloaded the document');
        });
        p.done();
      }
    );

    await step(
      '7',
      'operator: a failed job opens in a dialog with its full error and payload',
      async () => {
        await visit(op, `${web}/settings/jobs?name=flaky.&status=failed`);
        await rowOf(op, FAILING[0]!).waitFor();
        await rowOf(op, FAILING[0]!)
          .getByRole('button', { name: /^Details of / })
          .click();
        const dialog = op.getByRole('dialog');
        await dialog.waitFor();
        const p = collect();
        await p.softAsync('content', async () => {
          await dialog.getByText('flaky: forced failure').first().waitFor({ timeout: 10_000 });
          const body = await text(dialog);
          check(body.includes(PADDING), 'the dialog does not show the whole payload');
          check(body.includes(`${FAILING[0]}@example.test`), 'the nested payload is missing');
          const payload = await text(dialog.locator('pre').last());
          const parsed = JSON.parse(payload) as { label?: string; customer?: { email?: string } };
          check(
            parsed.label === FAILING[0],
            `the payload is not formatted JSON of this job: ${payload.slice(0, 80)}`
          );
          check(payload.includes('\n  '), 'the payload is not indented');
        });
        await p.softAsync('selectable', async () => {
          const pre = dialog.locator('pre').first();
          check(
            (await pre.evaluate(el => getComputedStyle(el).userSelect)) !== 'none',
            'user-select is none'
          );
          await pre.click({ clickCount: 3 });
          const selected = (await op.evaluate(() => String(window.getSelection()))).trim();
          const shown = (await pre.textContent()) ?? '';
          check(
            selected.length > 0 && shown.includes(selected),
            `selection was "${selected.slice(0, 60)}"`
          );
        });
        await p.softAsync('accessibility', async () => {
          const name = await dialog.getAttribute('aria-labelledby');
          check(name, 'the dialog has no title');
          await op.keyboard.press('Escape');
          await dialog.waitFor({ state: 'detached' });
        });
        p.done();
      }
    );

    await step(
      '8',
      'operator: retry a failed job after the fixture is told to succeed',
      async () => {
        check((await flaky('POST', '/heal')).status === 200, 'could not heal the fixture');
        const target = await jobOf(FAILING[0]!);
        const row = rowOf(op, FAILING[0]!);
        await row.getByRole('button', { name: /^Retry / }).click();
        await op.getByText('The job is back in the queue.').waitFor({ timeout: 10_000 });
        await until('the worker to run the retried job', async () => {
          const r = await admin(`/jobs/${target.id}`, OPERATOR);
          const d = (r.body as { data?: { status: string; attempts: number } }).data;
          return d?.status === 'done' && d.attempts === 1 ? d : undefined;
        });
        // The page refreshes after the action: with the failed filter on, the row leaves the list.
        await row.waitFor({ state: 'detached', timeout: 10_000 });
        check(
          (await stat(op, 'failed')) === String(FAILING.length - 1),
          `failed card ${await stat(op, 'failed')}`
        );
        await visit(op, `${web}/settings/jobs?name=flaky.&status=done`);
        const done = rowOf(op, FAILING[0]!);
        await done.waitFor();
        check(/Done/.test(await text(done)), 'the retried job is not shown as done');
        check(operator.problems.length === 0, operator.problems.join('\n'));
      }
    );

    await step('9', 'operator: delete a failed job, with confirmation', async () => {
      await visit(op, `${web}/settings/jobs?name=flaky.&status=failed`);
      const target = await jobOf(FAILING[1]!);
      const row = rowOf(op, FAILING[1]!);
      await row.getByRole('button', { name: /^Delete / }).click();
      const dialog = op.getByRole('dialog');
      await dialog.getByRole('heading', { name: 'Delete this job?' }).waitFor();
      const p = collect();
      await p.softAsync('cancel keeps the job', async () => {
        await dialog.getByRole('button', { name: 'Cancel' }).click();
        await dialog.waitFor({ state: 'detached' });
        check((await row.count()) === 1, 'the row went away on cancel');
        check(
          (await admin(`/jobs/${target.id}`, OPERATOR)).status === 200,
          'the job was deleted on cancel'
        );
      });
      await p.softAsync('confirm deletes it', async () => {
        await row.getByRole('button', { name: /^Delete / }).click();
        await op.getByRole('dialog').getByRole('button', { name: 'Delete job' }).click();
        await op.getByText('The job was deleted.').waitFor({ timeout: 10_000 });
        await row.waitFor({ state: 'detached', timeout: 10_000 });
        check(
          (await admin(`/jobs/${target.id}`, OPERATOR)).status === 404,
          'the job is still in the database'
        );
      });
      p.soft('console', () => check(operator.problems.length === 0, operator.problems.join('\n')));
      p.done();
    });

    await step('10', 'operator: a long list loads more on request', async () => {
      const labels = Array.from({ length: 55 }, (_, i) => `bulk-${String(i).padStart(2, '0')}`);
      await Promise.all(labels.map(l => enqueue(l, 'ok')));
      await until('the bulk jobs to finish', async () => {
        const d = (
          (await admin('/stats', OPERATOR)).body as { data: { counts: Record<string, number> } }
        ).data.counts;
        return d.pending === 1 && d.active === 0;
      });
      await visit(op, `${web}/settings/jobs?name=flaky.`);
      await op.locator('tbody tr').first().waitFor();
      const p = collect();
      const total = (await listAll('&name=flaky.')).length;
      await p.softAsync('first page', async () => {
        check(
          (await op.locator('tbody tr').count()) === 50,
          `first page has ${await op.locator('tbody tr').count()} rows`
        );
        await op.getByRole('button', { name: 'Load more' }).waitFor();
      });
      await p.softAsync('load more', async () => {
        await op.getByRole('button', { name: 'Load more' }).click();
        await until(
          'the rest of the rows',
          async () => (await op.locator('tbody tr').count()) === total
        );
        await op.getByText('That is every job.').waitFor();
        check(
          (await op.getByRole('button', { name: 'Load more' }).count()) === 0,
          'Load more is still offered'
        );
        const ids = await op.locator('tbody tr td:first-child').allTextContents();
        check(ids.length === total, `${ids.length} rows for ${total} jobs`);
      });
      p.soft('console', () => check(operator.problems.length === 0, operator.problems.join('\n')));
      p.done();
    });

    await step(
      '11',
      'viewer: sees the page with no action controls; the api refuses manage routes',
      async () => {
        const viewer = await signedIn(VIEWER);
        const page = viewer.page;
        await visit(page, `${web}/settings`);
        await page
          .getByRole('link', { name: /Background jobs/ })
          .first()
          .waitFor();
        await visit(page, `${web}/settings/jobs?name=flaky.&status=failed`);
        await page.getByRole('heading', { level: 1, name: 'Background jobs' }).waitFor();
        const p = collect();
        await p.softAsync('read only', async () => {
          await rowOf(page, FAILING[2]!).waitFor();
          check(
            (await page.getByRole('button', { name: /^Details of / }).count()) > 0,
            'no Details buttons'
          );
          const actions = await page.getByRole('button', { name: /^(Retry|Delete) / }).count();
          check(actions === 0, `${actions} action buttons for a viewer`);
          check(
            (await stat(page, 'failed')) === String(FAILING.length - 2),
            'the stats are missing'
          );
        });
        await p.softAsync('detail still opens', async () => {
          await rowOf(page, FAILING[2]!)
            .getByRole('button', { name: /^Details of / })
            .click();
          await page
            .getByRole('dialog')
            .getByText('flaky: forced failure')
            .first()
            .waitFor({ timeout: 10_000 });
          await page.keyboard.press('Escape');
        });
        await p.softAsync('api', async () => {
          const target = await jobOf(FAILING[2]!);
          const retry = await admin(`/jobs/${target.id}/retry`, VIEWER, { method: 'POST' });
          check(retry.status === 403, `retry as viewer: ${retry.status}`);
          check(
            (retry.body as { code?: string }).code === 'forbidden',
            `retry body ${JSON.stringify(retry.body)}`
          );
          const del = await admin(`/jobs/${target.id}`, VIEWER, { method: 'DELETE' });
          check(del.status === 403, `delete as viewer: ${del.status}`);
          const still = await admin(`/jobs/${target.id}`, VIEWER);
          check(
            still.status === 200 &&
              (still.body as { data: { status: string } }).data.status === 'failed',
            'the job changed'
          );
          check((await admin('/stats', VIEWER)).status === 200, 'a viewer cannot read stats');
        });
        await p.softAsync('accessibility', () => accessibility(page));
        p.soft('console', () => check(viewer.problems.length === 0, viewer.problems.join('\n')));
        p.done();
      }
    );

    await step(
      '12',
      'member (neither permission): no panel, no data on the page, api refuses',
      async () => {
        const member = await signedIn(MEMBER);
        const page = member.page;
        await visit(page, `${web}/settings`);
        await page.getByRole('heading', { level: 1 }).waitFor();
        const p = collect();
        await p.softAsync('panel absent', async () => {
          const html = await page.content();
          check(!html.includes('/settings/jobs'), 'the settings page links to the jobs panel');
          check(
            !html.includes('queue-db.settings.jobs'),
            'the panel label is in the message catalog sent to the browser'
          );
          check(
            (await page.getByRole('link', { name: 'Background jobs' }).count()) === 0,
            'the settings page lists the panel'
          );
        });
        await p.softAsync('page shows no data', async () => {
          await visit(page, `${web}/settings/jobs`);
          await page.getByRole('heading', { level: 1 }).waitFor();
          await page.getByText('You cannot view background jobs').waitFor();
          const html = await page.content();
          for (const needle of [
            'flaky.task',
            FAILING[0]!,
            'bulk-00',
            'forced failure',
            `${FAILING[2]}@example.test`,
          ]) {
            check(!html.includes(needle), `the page contains "${needle}"`);
          }
          check((await page.getByRole('table').count()) === 0, 'a table is shown');
          check((await page.locator('[data-stat]').count()) === 0, 'stat cards are shown');
        });
        await p.softAsync('api', async () => {
          for (const [method, path] of [
            ['GET', '/stats'],
            ['GET', '/jobs'],
          ]) {
            const r = await admin(path!, MEMBER, { method });
            check(r.status === 403, `${method} ${path} as member: ${r.status}`);
          }
          const anon = await json(`${web}/api/queue-db/jobs`);
          check(anon.status === 401, `anonymous GET /jobs: ${anon.status}`);
        });
        await p.softAsync('accessibility', () => accessibility(page));
        p.soft('console', () => check(member.problems.length === 0, member.problems.join('\n')));
        p.done();
      }
    );

    await step(
      '13',
      'organisation owner without the platform role: no panel, no data, api refuses',
      async () => {
        const owner = await signedIn(ORG_OWNER);
        const page = owner.page;
        const p = collect();
        await p.softAsync('session', async () => {
          const r = await json(`${web}/api/stack/session`, { headers: { cookie: ORG_OWNER } });
          const data = (r.body as any).data;
          check(
            data.org?.role === 'owner',
            `the caller is not an organisation owner: ${JSON.stringify(data)}`
          );
          check(
            !data.permissions.includes('jobs:read') && !data.permissions.includes('*'),
            `the session grants platform permissions: ${JSON.stringify(data.permissions)}`
          );
        });
        await visit(page, `${web}/settings`);
        await page.getByRole('heading', { level: 1 }).waitFor();
        await p.softAsync('panel absent', async () => {
          const html = await page.content();
          check(!html.includes('/settings/jobs'), 'the settings page links to the jobs panel');
        });
        await p.softAsync('page shows no data', async () => {
          await visit(page, `${web}/settings/jobs`);
          await page.getByRole('heading', { level: 1 }).waitFor();
          await page.getByText('You cannot view background jobs').waitFor();
          check((await page.getByRole('table').count()) === 0, 'a table is shown');
        });
        await p.softAsync('api', async () => {
          for (const [method, path] of [
            ['GET', '/stats'],
            ['GET', '/jobs'],
          ]) {
            const r = await admin(path!, ORG_OWNER, { method });
            check(r.status === 403, `${method} ${path} as organisation owner: ${r.status}`);
          }
        });
        p.soft('console', () => check(owner.problems.length === 0, owner.problems.join('\n')));
        p.done();
      }
    );
  } finally {
    for (const c of contexts) await c.close().catch(() => {});
    for (const p of running) killGroup(p);
  }
  return { tag, outcomes };
}

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await filesUnder(full)));
    else out.push(full);
  }
  return out;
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
await browser.close();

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
