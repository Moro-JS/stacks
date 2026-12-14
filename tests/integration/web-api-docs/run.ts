// Run with: npx tsx tests/integration/web-api-docs/run.ts [--pm pnpm|npm]
// Creates a real SQLite project with auth, tenancy and api-docs through the CLI, builds the
// Next.js app, starts api, worker and web and drives Chromium: what a signed-out visitor gets from
// the page and from the JSON with `access` left at its default (public outside production), that
// the page lists the routes of the installed modules under their titles, that the OpenAPI link
// returns a valid 3.1 document, and that nothing logs an error. Ports 37350-37399.
import type { Page } from 'playwright';
import { beginRun } from '../_lib/temp.js';
import { check, norm, register, startProject, type Proof } from '../_lib/web-proof.js';
import type { Pm } from '../cli-project/lib.js';

const temp = beginRun('webapidocs');
const pmFlag = process.argv.indexOf('--pm');
const pm = (pmFlag >= 0 ? process.argv[pmFlag + 1] : 'pnpm') as Pm;

const outcomes: { step: string; ok: boolean; ms: number }[] = [];
let proof: Proof | undefined;
let page: Page | undefined;

async function step(id: string, name: string, fn: () => Promise<string | void>): Promise<boolean> {
  const t0 = Date.now();
  try {
    const detail = (await fn()) ?? '';
    outcomes.push({ step: `${id} ${name}`, ok: true, ms: Date.now() - t0 });
    console.log(
      `  ok   ${id} ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)${detail ? ` - ${detail}` : ''}`
    );
    return true;
  } catch (err) {
    outcomes.push({ step: `${id} ${name}`, ok: false, ms: Date.now() - t0 });
    console.log(
      `  FAIL ${id} ${name}\n${String((err as Error).message).replace(/^/gm, '       ')}`
    );
    if (page) {
      const text = norm(
        await page
          .locator('body')
          .innerText()
          .catch(() => '')
      ).slice(0, 1200);
      console.log(`       page text: ${text}`);
    }
    return false;
  }
}

try {
  let ok = await step(
    '1',
    'create, install, migrate, next build, start api, worker and web',
    async () => {
      proof = await startProject({
        name: 'apidocsproof',
        modules: ['auth', 'tenancy', 'api-docs'],
        pm,
        parent: temp.dir('proj'),
        basePort: 37350,
        log: l => console.log(`       ${l}`),
      });
    }
  );
  if (!ok || !proof) throw new Error('setup failed');
  const p = proof;

  ok = await step(
    '2',
    'signed out, with access at its default: the JSON is served, the page asks for sign-in',
    async () => {
      const anon = await p.newPage('anon');
      page = anon;
      const bare = await fetch(`${p.api}/api/api-docs/openapi.json`);
      check(
        bare.status === 200,
        `the bare JSON answered ${bare.status} signed out (public outside production)`
      );
      check(
        bare.headers.get('cache-control') === 'private, no-store',
        `cache-control: ${bare.headers.get('cache-control')}`
      );
      const through = await fetch(`${p.web}/api/api-docs/openapi.json`);
      check(through.status === 200, `through the web app: ${through.status}`);
      await anon.goto('/api-docs', { waitUntil: 'networkidle' });
      check(
        new URL(anon.url()).pathname !== '/api-docs',
        `a signed-out visit stayed on ${new URL(anon.url()).pathname}`
      );
    }
  );

  ok &&= await step(
    '3',
    'signed in: the page lists the routes of the installed modules under their titles',
    async () => {
      page = await p.newPage('docs');
      await register(page, 'Dana Docs', `dana-${Date.now()}@example.test`);
      await page.locator('a[href="/api-docs"]:visible').first().click();
      await page.waitForURL(u => u.pathname === '/api-docs');
      // The h1 is the document's own title: the module's `title` option, "API" by default.
      check((await page.locator('h1').innerText()) === 'API', 'the h1 is not "API"');
      const headings = (await page.locator('main h2').allInnerTexts()).map(norm);
      // Tags are the modules' own manifest titles, not their ids.
      check(
        headings.includes('Organizations & teams'),
        `sections: ${JSON.stringify(headings)} (no "Organizations & teams")`
      );
      check(!headings.includes('tenancy'), 'a section is named by the module id, not its title');
      const body = norm(await page.locator('main').innerText());
      check(body.includes('/api/tenancy/orgs'), 'the tenancy routes are not listed');
      check(
        /\b(GET|POST)\b/.test(body) && body.includes('Needs sign-in'),
        'methods or auth badges missing'
      );
      check(/\d+ routes in \d+ modules/.test(body), `no route count: ${body.slice(0, 300)}`);
      // The kit's own routes and the docs' own are not listed.
      check(!body.includes('/api/api-docs/'), 'the docs list their own routes');
    }
  );

  ok &&= await step('4', 'the OpenAPI link returns a valid OpenAPI 3.1 document', async () => {
    const href = await page!
      .getByRole('link', { name: 'OpenAPI document (JSON)' })
      .getAttribute('href');
    check(href === '/api/api-docs/openapi.json', `the link points at ${href}`);
    const res = await page!.request.get(href!);
    check(res.status() === 200, `status ${res.status()}`);
    const doc = await res.json();
    check(doc.openapi === '3.1.0', `openapi ${doc.openapi}`);
    check(doc.info?.title && doc.info?.version, 'info is incomplete');
    const paths = Object.keys(doc.paths ?? {});
    check(
      paths.some(x => x.startsWith('/api/tenancy/')),
      `no tenancy paths in ${paths.slice(0, 8)}`
    );
    check(!paths.some(x => x.startsWith('/api/health')), 'a health route is documented');
    for (const [path, item] of Object.entries<any>(doc.paths)) {
      for (const [method, op] of Object.entries<any>(item)) {
        check(
          typeof op.operationId === 'string' && Array.isArray(op.tags) && op.responses,
          `${method} ${path} lacks an operationId, tags or responses`
        );
      }
    }
    const tags = (doc.tags ?? []).map((t: { name: string }) => t.name);
    check(tags.includes('Organizations & teams'), `tags: ${JSON.stringify(tags)}`);
  });

  ok &&= await step(
    '5',
    'one h1, every control named, no raw message keys, no console errors',
    async () => {
      await page!.goto('/api-docs', { waitUntil: 'networkidle' });
      check((await page!.locator('h1').count()) === 1, 'not exactly one h1');
      const unnamed = await page!.evaluate(() =>
        [...document.querySelectorAll('button, a[href], input, select, textarea')]
          .filter(el => !(el as HTMLElement).closest('[hidden], [aria-hidden=true]'))
          .filter(el => {
            const h = el as HTMLElement;
            return !(
              h.getAttribute('aria-label') ||
              h.getAttribute('aria-labelledby') ||
              (h as HTMLInputElement).labels?.length ||
              h.textContent?.trim()
            );
          })
          .map(el => (el as HTMLElement).outerHTML.slice(0, 100))
      );
      check(unnamed.length === 0, `unnamed controls:\n${unnamed.join('\n')}`);
      check(
        !/\bapi-docs\.[a-z]+\.[A-Za-z_.]+/.test(await page!.locator('body').innerText()),
        'a raw message key is shown'
      );
      check(p.problems.length === 0, `${p.problems.length} problems:\n${p.problems.join('\n')}`);
      return 'console clean';
    }
  );
} catch (err) {
  console.log(`  FAIL unexpected: ${(err as Error).stack}`);
  outcomes.push({ step: 'run', ok: false, ms: 0 });
} finally {
  await proof?.stop();
}

console.log('\nSummary');
for (const o of outcomes)
  console.log(`  ${o.ok ? 'ok  ' : 'FAIL'} ${o.step} ${(o.ms / 1000).toFixed(1)}s`);
const failed = outcomes.some(o => !o.ok);
await temp.finish(failed);
process.exit(failed ? 1 : 0);
