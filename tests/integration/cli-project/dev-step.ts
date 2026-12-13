// Step 8: `dev --no-services` through the bin: all three units answer, lines are prefixed, SIGINT stops it.
import { join } from 'node:path';
import { chromium } from 'playwright';
import {
  check,
  processesMentioning,
  setEnv,
  sleep,
  start,
  stripAnsi,
  databaseEnv,
  waitFor,
  BIN,
  type Dialect,
  type Running,
} from './lib.js';

interface Args {
  root: string;
  dialect: Dialect;
  db: string;
  ports: { devApi: number; devHealth: number; devWeb: number };
  keep: (r: Running) => Running;
}

/**
 * Opens the dev web app in Chromium and returns every console error, console warning and page
 * error. Dev-only React warnings (hydration, store snapshots) never show in a production build.
 */
export async function browserProblems(url: string): Promise<string[]> {
  const problems: string[] = [];
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(60_000);
    page.on('console', m => {
      if (m.type() === 'error' || m.type() === 'warning') {
        problems.push(`console.${m.type()}: ${m.text()} (${m.location().url})`);
      }
    });
    page.on('pageerror', e => problems.push(`pageerror: ${e.message}`));
    await page.goto(url, { waitUntil: 'load' });
    await page.waitForLoadState('networkidle').catch(() => undefined);
    // Hydration finishes, and React reports its dev warnings, after the load event.
    await sleep(2000);
  } finally {
    await browser.close();
  }
  return problems;
}

export async function runDev(a: Args): Promise<string> {
  await setEnv(a.root, {
    ...databaseEnv(a.dialect, a.db),
    PORT: String(a.ports.devApi),
    HEALTH_PORT: String(a.ports.devHealth),
    APP_URL: `http://localhost:${a.ports.devWeb}`,
    API_INTERNAL_URL: `http://localhost:${a.ports.devApi}`,
  });
  const dev = a.keep(start('node', [BIN, 'dev', '--no-services'], a.root, { NO_COLOR: '1' }));
  try {
    await waitFor(`http://127.0.0.1:${a.ports.devApi}/health/ready`, dev, 'dev api', 600);
    await waitFor(`http://127.0.0.1:${a.ports.devHealth}/health`, dev, 'dev worker', 600);
    await waitFor(`http://127.0.0.1:${a.ports.devWeb}/`, dev, 'dev web', 900);
  } catch (err) {
    dev.child.kill('SIGINT');
    throw err;
  }
  const text = stripAnsi(dev.output());
  for (const unit of ['api', 'worker', 'web']) {
    check(
      new RegExp(`^${unit}\\s*\\| `, 'm').test(text),
      `no output line is prefixed with "${unit}". Output:\n${text.slice(0, 3000)}`
    );
  }
  const unprefixed = text
    .split('\n')
    .filter(l => l.trim() !== '' && !/^(api|worker|web|dev)\s*\| /.test(l));
  check(
    unprefixed.length === 0,
    `lines without a unit prefix:\n${unprefixed.slice(0, 10).join('\n')}`
  );

  let problems: string[] = [];
  try {
    problems = await browserProblems(`http://localhost:${a.ports.devWeb}/`);
  } catch (err) {
    dev.child.kill('SIGINT');
    throw err;
  }
  if (problems.length > 0) {
    dev.child.kill('SIGINT');
    check(false, `the dev web app logged problems in the browser:\n${problems.join('\n')}`);
  }

  dev.child.kill('SIGINT');
  const t0 = Date.now();
  while (!dev.exited() && Date.now() - t0 < 30_000) await sleep(100);
  const e = dev.exited();
  check(e, `dev still running 30s after SIGINT. Output:\n${stripAnsi(dev.output()).slice(-2000)}`);
  check(
    e.code === 0,
    `dev exited with ${JSON.stringify(e)} after SIGINT. Output:\n${stripAnsi(dev.output()).slice(-2000)}`
  );
  await sleep(500);
  const left = processesMentioning(join(a.root, 'apps'));
  check(left.length === 0, `child processes left after dev exited:\n${left.join('\n')}`);
  return `exit 0 in ${Date.now() - t0}ms`;
}
