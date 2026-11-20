// Real-process e2e: boot each MODULE from its template source (the owned code `add`
// copies into a project) and prove it serves. Run via tsx so it can import the .ts
// templates directly. The jest spawner runs it once per module:
//   node --import tsx tests/e2e/boot-modules.mjs <module>
import { createApp, SocketIOAdapter } from '@morojs/moro';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Isolate each module's SQLite store in a unique temp file so runs don't collide or
// pollute the package root.
const dbFile = name => join(tmpdir(), `moro-modtest-${name}-${Date.now()}.db`);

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
const postJson = payload => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(payload),
});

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

// A fake auth middleware so auth-dependent modules (billing/tenancy) can be tested
// in isolation without composing the auth module.
const fakeAuth = (req, _res, next) => {
  req.auth = { isAuthenticated: true, user: { id: 'u1', email: 't@t.com', role: 'user' } };
  next();
};

const runners = {
  auth: () =>
    withApp(
      async () => {
        process.env.AUTH_DB_FILE = dbFile('auth');
        const { authMiddleware, registerAuthRoutes } =
          await import('../../templates/modules/auth/index.js');
        const app = await createApp({ logger: false });
        app.use(authMiddleware);
        registerAuthRoutes(app);
        return app;
      },
      35201,
      async port => {
        const reg = await json(
          port,
          '/v1.0.0/auth/register',
          postJson({ email: `u${Date.now()}@b.com`, password: 'supersecret' })
        );
        check('auth: register 201', reg.status === 201, reg.status);
        check('auth: /me without token 401', (await json(port, '/v1.0.0/auth/me')).status === 401);
      }
    ),

  billing: () =>
    withApp(
      async () => {
        process.env.BILLING_DB_FILE = dbFile('billing');
        const { registerBillingRoutes } = await import('../../templates/modules/billing/index.js');
        const app = await createApp({ logger: false });
        app.use(fakeAuth);
        registerBillingRoutes(app);
        return app;
      },
      35202,
      async port => {
        const plans = await json(port, '/v1.0.0/billing/plans');
        check(
          'billing: /plans 200',
          plans.status === 200 && Array.isArray(plans.body?.data),
          plans.status
        );
        const sub = await json(port, '/v1.0.0/billing/subscribe', postJson({ plan: 'pro' }));
        check('billing: subscribe 200', sub.status === 200, sub.status);
      }
    ),

  tenancy: () =>
    withApp(
      async () => {
        process.env.TENANCY_DB_FILE = dbFile('tenancy');
        const { resolveOrg, registerTenancyRoutes } =
          await import('../../templates/modules/tenancy/index.js');
        const app = await createApp({ logger: false });
        app.use(fakeAuth);
        app.use(resolveOrg());
        registerTenancyRoutes(app);
        return app;
      },
      35203,
      async port => {
        const org = await json(port, '/v1.0.0/orgs', postJson({ name: 'Acme' }));
        check('tenancy: create org 201', org.status === 201, org.status);
        check('tenancy: list orgs 200', (await json(port, '/v1.0.0/orgs')).status === 200);
      }
    ),

  jobs: () =>
    withApp(
      async () => {
        const { registerJobs } = await import('../../templates/modules/jobs/index.js');
        const app = await createApp({ logger: false });
        registerJobs(app);
        app.get('/health', () => ({ ok: true }));
        return app;
      },
      35204,
      async port => {
        check('jobs: /health 200', (await json(port, '/health')).status === 200);
        const enq = await json(port, '/v1.0.0/jobs/enqueue', postJson({}));
        check('jobs: enqueue 202', enq.status === 202, enq.status);
      }
    ),

  graphql: () =>
    withApp(
      async () => {
        const { registerGraphql } = await import('../../templates/modules/graphql/index.js');
        const app = await createApp({ logger: false });
        await registerGraphql(app);
        return app;
      },
      35205,
      async port => {
        const res = await json(port, '/v1.0.0/graphql', postJson({ query: '{ hello }' }));
        check(
          'graphql: { hello } -> world',
          res.status === 200 && res.body?.data?.hello === 'world',
          res
        );
      }
    ),

  realtime: () =>
    withApp(
      async () => {
        const { registerRealtime } = await import('../../templates/modules/realtime/index.js');
        // The option `add realtime` writes into the app entry.
        const app = await createApp({
          websocket: { adapter: new SocketIOAdapter() },
          logger: false,
        });
        registerRealtime(app);
        app.get('/health', () => ({ ok: true }));
        return app;
      },
      35206,
      async port => {
        check('realtime: /health 200 (ws enabled)', (await json(port, '/health')).status === 200);
        // Socket.IO answers its own handshake path on the same port.
        const handshake = await fetch(
          `http://localhost:${port}/socket.io/?EIO=4&transport=polling`
        );
        const open = await handshake.text();
        check(
          'realtime: Socket.IO handshake answered',
          handshake.status === 200 && open.startsWith('0{'),
          `${handshake.status} ${open.slice(0, 40)}`
        );
      }
    ),
};

async function main() {
  const which = process.argv[2] || 'all';
  const names = which === 'all' ? Object.keys(runners) : [which];
  for (const name of names) {
    const runner = runners[name];
    if (!runner) {
      console.error(`Unknown module: ${name}`);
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
