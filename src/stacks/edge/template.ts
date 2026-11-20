// `edge` stack scaffold template — owned surface: an app wired with `edgeStack`
// for the chosen serverless runtime. The entrypoint picks the right MoroJS factory
// (createAppEdge / createAppWorker / createAppLambda / createApp) and exports a
// handler (or listens, on node). Includes a cache-usage example and a node e2e test.
import type { ScaffoldContext, ScaffoldResult } from '../../cli/types.js';
import { VERSIONS } from '../../cli/versions.js';

/** Runtimes whose entrypoint exports a handler; the platform supplies their environment. */
const SERVERLESS_RUNTIMES = new Set(['vercel-edge', 'cloudflare-workers', 'aws-lambda']);

/**
 * Per-runtime entrypoint. Serverless runtimes export a handler instead of calling
 * `listen()`; node binds a port for local dev. In every case the app uses
 * `edgeStack` and registers an example route.
 */
const indexTs = (ctx: ScaffoldContext) => {
  switch (ctx.runtime) {
    case 'vercel-edge':
      return `import { createAppEdge } from '@morojs/moro';
import { edgeStack } from '@morojs/stacks';

// Vercel Edge runtime — no listen(); export the handler as the default export.
const app = await createAppEdge();

// edgeStack wires lean edge-optimized security, a portable cache (edgeCache) and
// a health endpoint. Compression is left to the edge/CDN.
await app.use(edgeStack({}));

// Example route — replace with your own.
app.get('/hello', () => ({ hello: 'from the edge' }));

export default app.getHandler();
`;

    case 'cloudflare-workers':
      return `import { createAppWorker } from '@morojs/moro';
import { edgeStack } from '@morojs/stacks';

// Cloudflare Workers runtime — no listen(); export the handler as the default export.
const app = await createAppWorker();

// edgeStack wires lean edge-optimized security, a portable cache (edgeCache) and
// a health endpoint. On Workers, swap edgeCache for a KV namespace / Cache API.
await app.use(edgeStack({}));

// Example route — replace with your own.
app.get('/hello', () => ({ hello: 'from the edge' }));

export default app.getHandler();
`;

    case 'aws-lambda':
      return `import { createAppLambda } from '@morojs/moro';
import { edgeStack } from '@morojs/stacks';

// AWS Lambda runtime — no listen(); export a named \`handler\` for the function.
const app = await createAppLambda();

// edgeStack wires lean edge-optimized security, a portable cache (edgeCache) and
// a health endpoint.
await app.use(edgeStack({}));

// Example route — replace with your own.
app.get('/hello', () => ({ hello: 'from the edge' }));

export const handler = app.getHandler();
`;

    default:
      // node (and any unrecognised target) — bind a port for local dev/test.
      return `// Load .env before anything else reads process.env (a no-op when the file is
// absent, e.g. in production where the platform sets the variables).
import 'dotenv/config';
import { createApp } from '@morojs/moro';
import { edgeStack, logRoutes } from '@morojs/stacks';

// Node runtime (dev/test) — the edge stack runs unchanged here. Deploy with
// createAppEdge / createAppWorker / createAppLambda for production.
const app = await createApp();
const config = app.getConfig();

// edgeStack wires lean edge-optimized security, a portable cache (edgeCache) and
// a health endpoint.
await app.use(edgeStack({}));

// Example route — replace with your own.
app.get('/hello', () => ({ hello: 'from the edge' }));

app.listen(() => {
  const PORT = config.server.port;
  console.log(\`⚡ ${ctx.projectName} listening on http://localhost:\${PORT}\`);
  logRoutes(app);
});
`;
  }
};

const cacheExampleTs = () => `import type { EdgeCache } from '@morojs/stacks';

// Example: read/write the edgeStack cache from a route. edgeStack registers an
// \`edgeCache\` singleton in the DI container; resolve it and use get/set/delete.
// On Cloudflare Workers / Vercel, swap the in-memory default for a platform KV
// binding (the EdgeCache shape stays the same).
export function registerCacheExample(app: any): void {
  app.get('/cached-time', () => {
    const cache: EdgeCache = app.getContainer().resolve('edgeCache');

    // Serve a cached value when present, otherwise compute and cache it for 5s.
    const cached = cache.get('time');
    if (cached !== undefined) {
      return { time: cached, cached: true };
    }

    const time = new Date().toISOString();
    cache.set('time', time, 5_000);
    return { time, cached: false };
  });
}
`;

const edgeTestTs = (_ctx: ScaffoldContext) => `import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '@morojs/moro';
import { edgeStack } from '@morojs/stacks';

const PORT = 34107;
let app;

before(async () => {
  // Boot on the node runtime so the suite needs zero external services — the edge
  // stack runs unchanged here. logger: false keeps the test output quiet.
  app = await createApp({ logger: false });
  await app.use(edgeStack({}));
  // Register the example route the entrypoint exposes so we can assert on it.
  app.get('/hello', () => ({ hello: 'from the edge' }));
  await new Promise(resolve => app.listen(PORT, resolve));
});

after(async () => {
  await app.close();
});

test('health endpoint responds', async () => {
  const res = await fetch(\`http://localhost:\${PORT}/health\`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'ok');
});

test('example edge route responds', async () => {
  const res = await fetch(\`http://localhost:\${PORT}/hello\`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.hello, 'from the edge');
});
`;

export function edgeTemplate(ctx: ScaffoldContext): ScaffoldResult {
  return {
    files: [
      { path: 'src/index.ts', content: indexTs(ctx) },
      { path: 'src/cache-example.ts', content: cacheExampleTs() },
      { path: 'tests/edge.test.ts', content: edgeTestTs(ctx) },
    ],
    // The edge stack uses only the framework. Platform KV bindings are
    // configured at deploy time, not installed from npm. The node entrypoint
    // also loads .env, so it alone depends on dotenv.
    dependencies: SERVERLESS_RUNTIMES.has(ctx.runtime as string) ? {} : { dotenv: VERSIONS.dotenv },
    devDependencies: {},
    scripts: {},
    env: {
      PORT: '3000',
      NODE_ENV: 'development',
    },
    postInstallNotes: [
      'Runs unchanged on node for local dev/test (npm test boots a node app).',
      'Vercel Edge: the entrypoint uses createAppEdge and `export default app.getHandler()` — deploy with the Vercel CLI.',
      'Cloudflare Workers: the entrypoint uses createAppWorker and `export default app.getHandler()` — deploy with wrangler.',
      'AWS Lambda: the entrypoint uses createAppLambda and exports a named `handler` — wire it to your function.',
      'Swap the in-memory edgeCache for a platform KV (Cloudflare KV / Cache API, Vercel Edge Config / KV) — keep the EdgeCache shape; see src/cache-example.ts.',
    ],
  };
}
