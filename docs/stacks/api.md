# api stack

A clean, production-grade REST API baseline.

## Job to be done

Stand up a clean API with validation, security, rate limiting, health and docs.

## What it composes

- REST routing
- Zod request validation
- security headers + CORS
- response compression (when `compression !== false`)
- global rate limiting (when `rateLimit !== false`)
- health endpoints (when `health !== false`)
- Swagger / OpenAPI docs (when `docs !== false`)

## Quick start

```ts
import { createApp } from '@morojs/moro';
import { apiStack } from '@morojs/stacks';

const app = await createApp();

await app.use(
  apiStack({
    name: 'my-api',
    docs: true,
    rateLimit: { requests: 100, window: 60_000 },
  })
);

app.listen(3000);
// Docs:   http://localhost:3000/docs
// Health: http://localhost:3000/health
```

Docs only render if `swagger-ui-dist` is installed. If it is missing, the stack
logs a warning and boots without the docs UI (everything else still works).

## Options

Defaults come from `resolveApiConfig` in `src/stacks/api/config.ts`.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | `string` | `'api'` | Service name used in health and docs. |
| `docs` | `boolean \| ApiDocsOptions` | `true` | Enable Swagger/OpenAPI docs, or override the doc metadata. `false` disables. |
| `rateLimit` | `false \| { requests?: number; window?: number }` | `{ requests: 100, window: 60000 }` | Global rate limit. `false` disables. |
| `cors` | `SecurityOptions['cors']` (`true \| object \| false`) | `true` | CORS config. |
| `helmet` | `SecurityOptions['helmet']` (`true \| object \| false`) | `true` | Security headers. |
| `compression` | `SecurityOptions['compression']` (`true \| object \| false`) | `true` | Response compression. |
| `health` | `boolean \| { path?: string; serviceName?: string }` | `true` | Health endpoints. `false` disables. |

When `docs` is an object (`ApiDocsOptions`), its fields default to:

| Field | Type | Default |
| --- | --- | --- |
| `title` | `string` | `` `${name} API` `` |
| `version` | `string` | `'1.0.0'` |
| `description` | `string` | `` `${name} — built with MoroJS stacks` `` |
| `basePath` | `string` | `'/docs'` |

When `health` is an object, `path` defaults to `'/health'` and `serviceName`
defaults to `name`. When `rateLimit` is an object, `requests` defaults to `100`
and `window` defaults to `60000`.

## Peer dependencies

`peerDependencies` is a function of the config:

| Package | Version | When needed |
| --- | --- | --- |
| `swagger-ui-dist` | `>=5.28.1` | Only when `docs !== false` — serves the interactive Swagger UI. |

The default profile boots with zero external services. Even with `docs: true`,
a missing `swagger-ui-dist` is handled gracefully (a warning, docs skipped), so
the app still runs.

## What's scaffolded

The CLI template (`apiTemplate`) generates:

- `src/index.ts` — a runnable app wired with `apiStack({ name, docs: true, rateLimit })` that loads the example `usersModule` and listens on `PORT` (default 3000).
- `src/modules/users/index.ts` — an example `usersModule` with an in-memory store and three routes (`GET /`, `POST /`, `GET /:id`) using Zod validation (`CreateUser`, `ListQuery`).
- `tests/smoke.test.ts` — a `node:test` smoke test that boots the app, asserts `/health` returns 200 `{ status: 'ok' }`, and checks the users module lists and rejects invalid input.

## Eject

```sh
npx morojs-stacks eject api
```

Expands the preset into `src/stacks/api/` (its `config.ts` + `index.ts`) in your
project — you then own the composition.
