# API docs

Documents your project's own API from the routes that are actually registered, so there is nothing to write by hand. It adds:

- `GET /api/api-docs/openapi.json`, a valid OpenAPI 3.1 document, for API explorers and client generators.
- A reference page at `/api-docs` in the web app (nav item "API docs"): every installed module as a section, every route with its method, path, what it needs (sign-in, permission), its parameters, request body and response as tables.

Install it with `morojs-stacks add api-docs`. It has no tables, no env keys and no required settings.

## What is in the document

The source is `ctx.describeRoutes()` (kit.md, "The route table"), read when the first request arrives so every installed module's routes are included, and kept for the life of the process (routes cannot change after boot, so every replica builds the same document).

- One path item per route; `:id` becomes `{id}`. A route with an optional parameter (`/orgs/:id?`) gets one path item for each form it is served at; `*` becomes `{wildcard}`.
- `operationId` is `<module>.<route name>` for a route that came from a contract (`tenancy.listOrgs`). A plain `ctx.route` has no name, so it is built from the method and path (`GET /orgs/:id` in `notes` is `notes.getOrgsById`). Duplicates get a numeric suffix.
- Routes that came from a contract carry their zod schemas: path parameters, query parameters, request body and response. Plain routes are listed with method, path, auth and permission only.
- The response envelope is described once under `components` (`SuccessEnvelope`, `ErrorEnvelope`, and a shared response each for 400, 401, 403 and 500) and referenced from every operation. A success response is `SuccessEnvelope` plus the route's own `data`.
- Security schemes: `cookieAuth` (the session cookie) and `bearerAuth` (a token). Each operation says what it needs, in the standard way (`security`: a public route has `[]`, a route with optional sign-in has an extra empty requirement, a route with a permission lists it as the scope) and with extensions: `x-auth` (`required`, `optional` or `public`), `x-requires-sign-in`, `x-permission` and `x-module`. A route with a `permission` always needs sign-in, whatever its `auth` says. Schemes are declared only when some route uses them.
- Tags are one per module. A tag is named by the module's `moduleTitles` entry when you give one (see below), by the module's manifest `title` otherwise ("Billing & plans"), and by the module's name when it has neither; two modules with the same title are tagged by name.

### Schemas zod cannot express

Schemas are converted with zod 4's own `z.toJSONSchema` (target draft 2020-12, the dialect OpenAPI 3.1 uses, so nullable is `type: ["string", "null"]` and no 3.0 constructs appear). Request schemas are described as what a caller sends (`input`), responses as what the handler returns (`output`). Shared and recursive definitions become entries under `components.schemas`.

A schema with no JSON Schema form (a `Date`, a `bigint`, a transform on the output side, `z.custom`, a `Map`, ...) never fails the document. That part becomes an empty schema marked `"x-unrepresentable": "<zod type>"` and the rest of the schema is kept; the reference page shows its type as "not representable (date)". If a schema cannot be converted at all, the part is `{ "x-unrepresentable": "error", "description": "Could not be described: ..." }`. Each case is logged once as a warning when the document is built.

A params schema that is not an object leaves every path parameter a string; a params field the path does not contain is left out. Both are logged. `z.number().int()`'s safe-integer range is left out of integer schemas, since every integer has it.

## Options

Set under `modules['api-docs']` in `apps/api/src/stack.config.ts`:

```ts
import { defineStackConfig } from '@morojs/stacks/kit';
import type { ModuleOptions } from './modules.gen.js';

export const config = defineStackConfig<ModuleOptions>({
  modules: {
    'api-docs': {
      access: 'permission',
      title: 'Acme API',
      version: '2.4.0',
      description: 'The API behind the Acme dashboard.',
      servers: [{ url: 'https://app.example.com', description: 'Production' }],
      exclude: ['/api/health', '/api/api-docs', '/api/jobs'],
      moduleTitles: { tenancy: 'Organizations', billing: 'Billing & plans' },
    },
  },
});
```

| Option          | Default                                                      | Meaning                                                                                                                                                          |
| --------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `access`        | `'public'`, or `'signed-in'` when `NODE_ENV` is `production` | Who can read the document and the page's data: `'public'`, `'signed-in'`, or `'permission'` (needs `api-docs:read`)                                              |
| `title`         | `'API'`                                                      | `info.title`, and the page heading                                                                                                                               |
| `version`       | `'1.0.0'`                                                    | `info.version`                                                                                                                                                   |
| `description`   | none                                                         | `info.description`                                                                                                                                               |
| `servers`       | `[{ url: '/' }]`                                             | `servers`; the paths already start with `/api`, so the default means "this origin"                                                                               |
| `exclude`       | `['/api/health', '/api/api-docs']`                           | Path prefixes left out; a prefix matches whole path segments (`/api/health` hides `/api/health/ready`, not `/api/healthy`). A list you give replaces the default |
| `moduleTitles`  | `{}`                                                         | Module name to the name its tag and page section show. Overrides the module's manifest `title`, which is used when there is no entry                             |
| `sessionCookie` | `'better-auth.session_token'`                                | Name of the cookie described by `cookieAuth`                                                                                                                     |

`access` is applied to both routes below. An API description tells an attacker where to look, which is why production (`NODE_ENV=production` in the stack's environment) defaults to `'signed-in'`. With no identity module installed, any `access` other than `'public'` stops the process at boot:

```
api-docs: access is "signed-in" (the default when NODE_ENV is production) but no installed module provides "identity", so nobody could be checked. Install a sign-in module (auth), or set modules['api-docs'].access to "public" in stack.config.ts to publish the API description to everyone.
```

The default follows `NODE_ENV` in the environment the stack was started with (the kit's `ctx.production`), read when the module is set up.

## Routes

| Route                            | Returns                                                                                        |
| -------------------------------- | ---------------------------------------------------------------------------------------------- |
| `GET /api/api-docs/openapi.json` | the OpenAPI document itself (no envelope; failures use the error envelope)                     |
| `GET /api/api-docs/document`     | the same document in the response envelope, which the page reads through the module's contract |

Both apply `access`. The bare route is sent with `Cache-Control: private, no-store`.

## Pages

`/api-docs`: the reference page, with a nav item labeled "API docs". It lives in the app layout, so when an identity module is installed the shell asks signed-out visitors to sign in first, whatever `access` says; `access` governs the JSON. With `access: 'permission'`, a caller without the permission sees a notice instead of the reference. The nav item is shown to everyone (the web shell cannot know the option), so hide or keep it according to your project.

The page needs no script and no stylesheet from another origin and has no iframe: it is server-rendered with `@stack/ui` tables and cards.

## Permissions

`api-docs:read`, a platform permission (it concerns the whole installation, like `jobs:read`), granted by default to the `operator` role. It is checked only when `access` is `'permission'`.

## Limits

- Only routes registered through `ctx.route`, `ctx.routes` or a contract are described. Routes a module mounts on `ctx.app` directly, and the kit's own `/api/health*` and `/api/stack/*`, are not in the kit's route table.
- Routes are recorded in the process that serves them: the document is the `api` process's (the module runs in `api` only).
- MoroJS's own OpenAPI generator (`enableDocs`, `getOpenAPISpec`) is not used. It documents routes held by MoroJS's intelligent-routing registry, and the kit registers plain routes with the app, so it knows nothing of the kit's contract schemas, permissions or modules; it writes OpenAPI 3.0.3, not 3.1; and its page is a Swagger UI, not a `@stack/ui` page. This module builds 3.1 from the kit's route table instead.
- Plain routes have no schemas; migrate them to a contract to document them.
