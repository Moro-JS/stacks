# edge stack

Serverless-first deploys with edge-optimized security and a portable cache.

## Job to be done

Ship an app to edge/serverless runtimes with lean security and a KV-style cache.

## What it composes

- edge-optimized security headers + CORS
- in-memory/KV TTL cache (`edgeCache`)
- global rate limiting (when `rateLimit !== false`)
- health endpoint (when `health !== false`)

Compression is deliberately off — edge/CDN platforms compress at the edge, and
node's compression middleware isn't available on the edge runtimes anyway.

## Quick start

For a serverless deploy, create the app with the runtime-specific factory and
export the handler instead of calling `listen()`:

```ts
import { createAppEdge } from '@morojs/moro';
import { edgeStack } from '@morojs/stacks';

const app = await createAppEdge(); // Vercel Edge

await app.use(edgeStack({}));

app.get('/hello', () => ({ hello: 'from the edge' }));

export default app.getHandler();
```

The same code runs unchanged on node for dev/test — just create the app with
`createApp()` and `app.listen(3000)` instead. Other runtimes use
`createAppWorker()` (Cloudflare Workers, `export default app.getHandler()`) or
`createAppLambda()` (AWS Lambda, `export const handler = app.getHandler()`).

The stack registers a portable TTL cache as an `edgeCache` singleton in the DI
container; resolve it inside a handler:

```ts
import type { EdgeCache } from '@morojs/stacks';

app.get('/cached-time', () => {
  const cache: EdgeCache = app.getContainer().resolve('edgeCache');
  const cached = cache.get('time');
  if (cached !== undefined) return { time: cached, cached: true };
  const time = new Date().toISOString();
  cache.set('time', time, 5_000); // ttl in ms; falls back to cacheTtl default
  return { time, cached: false };
});
```

The default `edgeCache` is in-memory and single-instance — swap it for a
platform KV binding (Cloudflare KV / Cache API, Vercel Edge Config / KV) in
production, keeping the `EdgeCache` shape (`get` / `set` / `delete`). The package
also exports `createEdgeCache(defaultTtlMs?)` if you want to build one directly.

## Options

Defaults come from `resolveEdgeConfig` in `src/stacks/edge/config.ts`.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `cors` | `SecurityOptions['cors']` (`true \| object \| false`) | `true` | CORS config. |
| `helmet` | `SecurityOptions['helmet']` (`true \| object \| false`) | `true` | Security headers. |
| `rateLimit` | `false \| { requests?: number; window?: number }` | `{ requests: 100, window: 60000 }` | Global rate limit. `false` disables. |
| `health` | `boolean \| { path?: string; serviceName?: string }` | `true` | Health endpoint. `false` disables. |
| `cacheTtl` | `number` (ms) | `60000` | Default TTL for the in-memory `edgeCache` helper. |

When `rateLimit` is an object, `requests` defaults to `100` and `window` to
`60000`. When `health` is an object, `path` defaults to `'/health'` and
`serviceName` to `'edge'`.

## Peer dependencies

`peerDependencies` is `[]` — the edge stack uses only the framework, no npm
peers. Platform KV bindings (Cloudflare KV, Vercel Edge Config / KV) are
configured at deploy time via the platform's dashboard / wrangler / vercel
config, not installed from npm. The default profile boots with zero external
services.

## What's scaffolded

The CLI template (`edgeTemplate`) generates a per-runtime entrypoint:

- `src/index.ts` — picks the right factory for `ctx.runtime`: `createAppEdge` (Vercel Edge) or `createAppWorker` (Cloudflare Workers) with `export default app.getHandler()`, `createAppLambda` (AWS Lambda) with `export const handler = app.getHandler()`, or `createApp()` + `app.listen()` on node. In every case it uses `edgeStack({})` and registers an example `GET /hello` route.
- `src/cache-example.ts` — `registerCacheExample(app)` showing how to resolve and use the `edgeCache` from a `GET /cached-time` route.
- `tests/edge.test.ts` — a `node:test` (booted on node) asserting `/health` returns 200 and the example `/hello` route responds.

No runtime dependencies are added (the stack uses only the framework).

## Eject

```sh
npx morojs-stacks eject edge
```

Expands the preset into `src/stacks/edge/` (its `config.ts` + `index.ts`) in your
project — you then own the composition.
