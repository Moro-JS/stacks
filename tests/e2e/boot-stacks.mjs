// Real-process e2e: boot each STACK (a starter-app bundle) in its zero-infra
// profile and prove it serves. Runs against the BUILT dist with plain Node. Each
// stack boots in its own process; the jest spawner runs it once per stack:
//   node tests/e2e/boot-stacks.mjs <stack>
import { createApp } from '@morojs/moro';
import { apiStack, saasStack, edgeStack } from '../../dist/index.js';

let failures = 0;
function check(label, cond, extra) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}`);
  if (!cond) {
    failures++;
    if (extra !== undefined) console.log('       got:', extra);
  }
}

const listen = (app, port) => new Promise(resolve => app.listen(port, () => resolve()));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function json(port, path, init) {
  const res = await fetch(`http://localhost:${port}${path}`, init);
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

async function withApp(create, port, fn) {
  const app = await create();
  await listen(app, port);
  try {
    await fn(port);
  } finally {
    await Promise.race([app.close().catch(() => undefined), delay(1500)]);
  }
}

const runners = {
  api: () =>
    withApp(
      async () => {
        const app = await createApp({ logger: false });
        await app.use(apiStack({ name: 'api', docs: true }));
        return app;
      },
      35101,
      async port => {
        const h = await json(port, '/health');
        check('api: /health 200', h.status === 200 && h.body.status === 'ok', h.status);
        const root = await json(port, '/');
        check('api: GET / 200 (base route)', root.status === 200 && root.body.status === 'ok', root.status);
        // Swagger docs must serve even with compression on (regression: compression
        // gzips async and used to race the 404 fallback — see docsAwareCompression).
        const docs = await fetch(`http://localhost:${port}/docs`);
        check('api: GET /docs 200 (compression-exempt)', docs.status === 200, docs.status);
      }
    ),

  saas: () =>
    withApp(
      async () => {
        const app = await createApp({ logger: false });
        await app.use(
          saasStack({ name: 'saas', database: { type: 'sqlite', connection: { memory: true } } })
        );
        return app;
      },
      35103,
      async port => {
        check('saas: /health 200', (await json(port, '/health')).status === 200);
        check('saas: GET / 200 (base route)', (await json(port, '/')).status === 200);
      }
    ),

  edge: () =>
    withApp(
      async () => {
        const app = await createApp({ logger: false });
        await app.use(edgeStack({}));
        return app;
      },
      35107,
      async port => {
        check('edge: /health 200', (await json(port, '/health')).status === 200);
        check('edge: GET / 200 (base route)', (await json(port, '/')).status === 200);
      }
    ),
};

async function main() {
  const which = process.argv[2] || 'all';
  const names = which === 'all' ? Object.keys(runners) : [which];
  for (const name of names) {
    const runner = runners[name];
    if (!runner) {
      console.error(`Unknown stack: ${name}`);
      process.exit(2);
    }
    await runner();
  }
  if (failures === 0) {
    console.log(`\nOK (${names.join(', ')})`);
    process.exit(0);
  }
  console.log(`\n${failures} CHECK(S) FAILED`);
  process.exit(1);
}

main().catch(err => {
  console.error('RUNNER ERROR:', err);
  process.exit(1);
});
