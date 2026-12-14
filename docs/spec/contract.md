# The API contract and typed client

A module's `contract/` folder is the only code its server and web halves share. It holds zod schemas and a route table. The server validates with it, the client is typed by it, and OpenAPI is generated from it. It lives in the Client repo (`@morojs/client/contract`, `@morojs/client/http`) so a plain MoroJS app can use it without the rest of this platform.

## Writing a contract

```ts
// modules/tenancy/contract/index.ts
import { z } from 'zod';
import { defineContract } from '@morojs/client/contract';

export const Org = z.object({ id: z.string(), name: z.string(), slug: z.string() });
export const CreateOrg = z.object({ name: z.string().min(1).max(120) });

export const contract = defineContract({
  module: 'tenancy',
  routes: {
    listOrgs: { method: 'GET', path: '/orgs', response: z.array(Org) },
    createOrg: { method: 'POST', path: '/orgs', body: CreateOrg, response: Org, permission: 'org:manage' },
    getOrg: { method: 'GET', path: '/orgs/:id', params: z.object({ id: z.string() }), response: Org },
  },
  events: {
    'tenancy.org.created': z.object({ orgId: z.string() }),
  },
});
```

A route has `method`, `path`, and optional `params`, `query`, `body`, `response`, `auth` and `permission`.

- `path` is relative to `/api/<module>`.
- `auth` is `'required'` (the default), `'optional'` or `'public'`.
- `permission` makes the kit call `authorize` before the handler.
- `events` gives the payload schema of every event the module emits.

`contract/` imports only `zod` and `@morojs/client/contract`. It must be safe to bundle into a browser.

## On the server

```ts
ctx.routes(contract, {
  listOrgs: async ({ req }) => service.listOrgsFor(ctx.identity.require(req).user.id),
  createOrg: async ({ body, req }) => service.createOrg(body, req),
  getOrg: async ({ params }) => service.getOrg(params.id),
});
```

- Every route in the contract must have a handler; a missing or extra handler is a type error.
- `params`, `query` and `body` are parsed before the handler runs and arrive typed.
- The return value is checked against `response` in development and tests, and sent as-is in production.
- A handler returns data or throws. It does not write the response envelope itself.

## The wire format

Every response uses the envelope MoroJS apps already use:

```json
{ "success": true, "data": { … } }
{ "success": false, "error": "Human-readable message", "code": "validation_failed", "details": [ … ] }
```

| Status | `code` | When |
|---|---|---|
| 400 | `validation_failed` | params, query or body did not parse; `details` lists `{ path, message }` |
| 401 | `unauthenticated` | no valid session |
| 403 | `forbidden` | `authorize` denied |
| 404 | `not_found` | a handler threw `notFound()` |
| 409 | `conflict` | a handler threw `conflict()` |
| 500 | `internal` | anything else; the message is generic and the detail goes to the log |

The kit exports `notFound`, `conflict`, `forbidden` and `badRequest` for handlers to throw.

## The client

```ts
import { createClient } from '@morojs/client/http';
import { contract as tenancy } from '@modules/tenancy-contract';

const api = createClient({ tenancy }, { baseUrl: '/api' });

const orgs = await api.tenancy.listOrgs();
const org = await api.tenancy.createOrg({ body: { name: 'Acme' } });
```

- A call resolves with `data`, typed from `response`.
- A failed call rejects with an `ApiError` carrying `status`, `code`, `message` and `details`. Besides the server's codes, the client produces `network_error` (the request never completed; `status` is 0), `invalid_response` (the body was not the envelope) and `http_error` (a failure status with no error envelope).
- An argument is required only when the route needs one: `params` always, `query` and `body` unless their schemas accept nothing. A route with no input takes no argument.
- In the browser, requests are same-origin and send cookies.
- On the server (Next.js server rendering), the client is created per request with the incoming cookie header and the in-cluster api address:

```ts
const api = createServerClient({ tenancy }, { baseUrl: process.env.API_INTERNAL_URL, headers: await headers() });
```

- Other clients (mobile, scripts) pass a bearer token: `createClient(contracts, { baseUrl, token })`.

## OpenAPI

The kit does not register routes with MoroJS's documentation generator, so `app.getOpenAPISpec()` does not describe module routes. What exists is the route table: `ctx.describeRoutes()` (see kit.md) returns every registered route with its module, method, full path, `auth`, `permission` and, for contract routes, the zod schemas of `params`, `query`, `body` and `response`. The `api-docs` module turns that table into an OpenAPI 3.1 document (`GET /api/api-docs/openapi.json`) and a reference page; install it with `morojs-stacks add api-docs` and see its README. Until it is installed there is no generated OpenAPI document.

## Compatibility

The api and web images are deployed separately, so for a moment each runs against the other's previous version. Within a module's major version:

- routes are added, never removed or re-pathed
- request fields are added only as optional
- response fields are added, never removed or retyped

The publishing gate compares a module's contract with its previous version and fails on a breaking change that is not a major bump.
