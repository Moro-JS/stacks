# saas stack

> Start a SaaS — bundles the functional **`auth` + `tenancy` + `billing` + `jobs` modules** over a shared DB and adds transactional email, security and health.

The `saas` stack is the canonical "bundle modules" example. Scaffolding it composes
the functional [`auth`](../modules/auth.md), [`tenancy`](../modules/tenancy.md),
[`billing`](../modules/billing.md) and [`jobs`](../modules/jobs.md) modules into the
project, applies a shared security + health baseline, and adds the rest of a SaaS
baseline (email, org context) on top — all over one shared database.

## Job to be done

Stand up a multi-tenant SaaS backend with working auth, billing, email and
background jobs.

## What it composes

- an application **database** (default `sqlite`-in-memory; reused by every layer)
- the functional **`auth` module** (`register` / `login` / `sessions` / OAuth + password reset / email verification) — bundled into the scaffold
- the functional **`tenancy` module** (`orgs` / `members` / `invites` + org-scoped guards) — bundled into the scaffold
- the functional **`billing` module** (`plans` / `subscribe` / `change-plan` / `invoices` / `portal` / Stripe-ready) — bundled into the scaffold
- the functional **`jobs` module** (a named queue + processor + a recurring scheduled job + `POST /v1.0.0/jobs/enqueue`) — bundled into the scaffold
- multi-tenant **org context** (`x-org-id` header → `req.orgId`, plus `req.orgRole`) — from the tenancy module's `resolveOrg()`
- transactional **email** (default `console` adapter)
- a shared **security + health** baseline (saas owns the single health endpoint)

The stack shares **one database connection** across the bundled modules (via the DI
container, with per-module health disabled to avoid double-wiring). The RBAC guards
(`requireAuth`, `requireRole`, …) are re-exported from `@morojs/stacks`, and
`req.auth` / `req.orgId` are available to your routes.

> Module configuration — `AUTH_SECRET`, OAuth creds, `STRIPE_SECRET_KEY`,
> `TENANCY_DB_FILE`, etc. — is read by the **modules** from the environment, not
> passed to the stack.

## Quick start

Scaffolding gives you a multi-tenant app with **working auth, organizations,
billing and background jobs** out of the box (the stack bundles all four modules):

```bash
npx morojs-stacks new my-saas --stack=saas --database=postgres
cd my-saas && npm install && npm run dev
```

```bash
# auth works immediately:
curl -X POST localhost:3000/v1.0.0/auth/register -H 'content-type: application/json' \
  -d '{"email":"a@b.com","password":"supersecret"}'      # -> { user, token }

# so do organizations (the caller becomes the org owner):
curl -X POST localhost:3000/v1.0.0/orgs \
  -H "authorization: Bearer <token>" -H 'content-type: application/json' \
  -d '{"name":"Acme"}'                                    # -> { id, name, ... } (owner)
curl localhost:3000/v1.0.0/orgs -H "authorization: Bearer <token>"   # -> [ orgs + my role ]

# and billing (mock mode by default — no Stripe needed):
curl localhost:3000/v1.0.0/billing/plans                    # -> [ free, pro, team ]
curl -X POST localhost:3000/v1.0.0/billing/subscribe \
  -H "authorization: Bearer <token>" -H 'content-type: application/json' \
  -d '{"plan":"pro"}'                                     # -> { subscription, mode: "mock" }
```

The org context is resolved by the tenancy module's `resolveOrg()` from the
`x-org-id` header (falling back to `?orgId=`, then the caller's primary org) and
attached as `req.orgId` / `req.orgRole` — non-blocking, so public routes still work.
Scope tenant data on `req.orgId`, gate by org role with `requireOrgRole(...)`, and
guard auth with the re-exported guards:

```ts
import { createApp, defineModule, z } from '@morojs/moro';
import { saasStack, requireAuth } from '@morojs/stacks';

const app = await createApp();

await app.use(saasStack({ name: 'my-saas' }));

const projects = defineModule({
  name: 'projects',
  version: '1.0.0',
  routes: [
    {
      method: 'GET',
      path: '/',
      middleware: [requireAuth()],
      handler: req => {
        const orgId = req.orgId ?? 'default'; // tenant from x-org-id header
        return { success: true, data: { orgId } };
      },
    },
  ],
});

await app.loadModule(projects);
app.listen(3000);
```

To gate a feature on a paid plan, use the billing module's `requirePlan` guard via
the route builder's `.before()`:

```ts
import { requirePlan } from './modules/billing/index.js';

app.get('/api/pro-feature').before(requirePlan('pro')).handler(() => ({ ok: true }));
app.get('/api/premium').before(requirePlan(['pro', 'team'])).handler(() => ({ ok: true }));
```

Defaults are zero-infra: sqlite-in-memory database, console mailer, and the
bundled `jobs` module's in-process `memory` queue (with its recurring scheduled
job + `POST /v1.0.0/jobs/enqueue`). Billing runs in **mock mode** until you set
`STRIPE_SECRET_KEY`.

## Options

The `saas` stack is intentionally slim — auth, tenancy, billing **and jobs** config
all live in the bundled modules (read from env). The stack itself only owns the
database, email, security and health. Defaults come from `resolveSaasConfig` in
`src/stacks/saas/config.ts`.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | `string` | `'app'` | Service name used in email and health. |
| `database` | `DatabaseSetup` | `{ type: 'sqlite', connection: { memory: true } }` | Application database (reused by every bundled module). |
| `email.adapter` | `SaasMailAdapter` | `'console'` | Mail adapter (`console`, `resend`, `sendgrid`, `ses`, `nodemailer`). |
| `email.from` | `string` | `'noreply@example.com'` | Default `from` address. |
| `cors` | `SecurityOptions['cors']` (`true \| object \| false`) | `true` | CORS config. |
| `helmet` | `SecurityOptions['helmet']` (`true \| object \| false`) | `true` | Security headers. |
| `compression` | `SecurityOptions['compression']` (`true \| object \| false`) | `true` | Response compression. |
| `health` | `boolean \| { path?: string; serviceName?: string }` | `true` | Health endpoints. `false` disables. |

When `health` is an object, `path` defaults to `'/health'` and `serviceName`
defaults to `name`.

> There is **no** `secret`, `providers`, `session`, `billing` or `queue` option on
> the stack. The `auth` module reads `AUTH_SECRET` / OAuth creds from env; the
> `billing` module reads `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` from env (mock
> mode until a key is set); the `jobs` module reads `QUEUE_ADAPTER` / `QUEUE_NAME` /
> `JOBS_SCHEDULE` from env (in-process `memory` queue by default). See the
> [`auth`](../modules/auth.md), [`billing`](../modules/billing.md),
> [`tenancy`](../modules/tenancy.md) and [`jobs`](../modules/jobs.md) module docs.

## Peer dependencies

The stack's `peerDependencies` is a pure function of the chosen **database** + **mail**
adapter — the only infra the preset itself wires. The zero-infra defaults
(`sqlite` + `console`) pull in nothing.

Database driver (only for these `database.type` values):

| `database.type` | Package | Version |
| --- | --- | --- |
| `postgres` / `postgresql` | `pg` | `>=8.16.3` |
| `mysql` | `mysql2` | `>=3.23.1` |
| `sqlite` | `better-sqlite3` | `>=12.2.0` |
| `mongodb` | `mongodb` | `>=6.19.0` |

Email provider (only for non-`console` adapters):

| `email.adapter` | Package | Version |
| --- | --- | --- |
| `resend` | `resend` | `>=6.12.3` |
| `sendgrid` | `@sendgrid/mail` | `>=8.1.6` |
| `ses` | `@aws-sdk/client-ses` | `>=3.974.0` |
| `nodemailer` | `nodemailer` | `>=10.1.4` |

The default profile boots with zero external services. The bundled `auth`,
`tenancy` and `billing` modules each ship `better-sqlite3` for their own
self-contained stores, and the bundled `jobs` module's `memory` queue runs
in-process (set `QUEUE_ADAPTER=bull` + `npm i bullmq ioredis` to scale it out —
see the [`jobs` module](../modules/jobs.md)).

## What's scaffolded

`--stack=saas` bundles the `auth`, `tenancy`, `billing` and `jobs` modules (see
`modules: ['auth', 'tenancy', 'billing', 'jobs']` in `src/stacks/registry.ts`) and
the CLI template (`saasTemplate`) generates:

- `src/index.ts` — a multi-tenant app wired with `saasStack({ name })` that loads the example `projectsModule`.
- `src/modules/projects/index.ts` — a tenant-scoped example module: `GET /` and `POST /` both guarded by `requireAuth()`, with an in-memory store filtered by `req.orgId` and Zod validation (`CreateProject`).
- `tests/saas.test.ts` — a `node:test` suite that boots zero-infra (sqlite-in-memory), asserts `/health` returns 200, and that `POST /v1.0.0/billing/webhook` acknowledges receipt (`{ received: true }`).

Plus the bundled `auth`, `tenancy`, `billing` and `jobs` modules' owned source under
`src/modules/auth/`, `src/modules/tenancy/`, `src/modules/billing/` and
`src/modules/jobs/` (the real register/login/sessions, orgs/members/invites,
plans/subscribe/Stripe, and the queue + processor + scheduled job
implementations). The template seeds `.env` keys including `AUTH_SECRET`,
`MAIL_ADAPTER`, `MAIL_FROM`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`,
`QUEUE_ADAPTER` (plus a commented `DATABASE_URL` for switching sqlite → postgres).

## Eject

```sh
npx morojs-stacks eject saas
```

Expands the preset into `src/stacks/saas/` (its `config.ts` + `index.ts`) in
your project — you then own the composition. The functional auth, tenancy,
billing and jobs already live in `src/modules/auth/`, `src/modules/tenancy/`,
`src/modules/billing/` and `src/modules/jobs/` as owned code.
