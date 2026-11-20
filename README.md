# @morojs/stacks

> Curated, end-to-end-tested compositions of [MoroJS](https://morojs.com) modules. Pre-wired, opinionated‑but‑overridable **stacks** that boot into a working app.

MoroJS ships 30+ integrations (auth, DBs, ORMs, validation, GraphQL, queues, email, websockets, gRPC, multi‑runtime). The hard part was never a missing feature — it's **wiring those features together correctly** (middleware order, config, sane defaults, schema, env). That assembly is the same for almost everyone, and it's where time‑to‑first‑working‑app is lost.

**Stacks close that gap.** Each stack is a named composition of MoroJS modules, pre‑wired with strong defaults you can override, proven by an integration test that boots it and serves real traffic.

### Stacks vs Modules

`@morojs/stacks` ships two units, and stacks install modules:

- A **module** (`morojs-stacks add <name>`) is a single, real, *working* feature you drop into an existing project — owned source under `src/modules/<name>/`. The catalog is **auth, billing, tenancy, jobs, graphql, realtime**.
- A **stack** (`morojs-stacks new <app> --stack=<name>`) is a starter app: a base project + cross‑cutting config + a **bundle of modules**. There are three — **api**, **saas**, **edge**. `saas`, for instance, bundles `auth + tenancy + billing + jobs` over a shared DB.

In short: a *module* is a feature you `add`; a *stack* is a whole app you `new`, and it bundles modules for you. (Both commands are also available through the MoroJS CLI as `morojs-cli`.)

```ts
import { createApp } from '@morojs/moro';
import { saasStack } from '@morojs/stacks';

const app = await createApp();

await app.use(
  saasStack({
    database: { type: 'postgres', connection: { host: 'localhost', database: 'app' } },
    email: { adapter: 'resend' },
  })
);

app.listen(3000);
// Wired for you: multi-tenant org context (x-org-id -> req.orgId), transactional
// email, security, and health. Scaffolding `--stack=saas` also bundles the
// functional `auth` + `tenancy` + `billing` + `jobs` modules, so register/login,
// orgs/invites, plans/subscribe and background processing work out of the box.
// (Auth/Stripe creds are read from env.)
```

---

## Install

```bash
npm install @morojs/stacks
# @morojs/moro is a peer dependency:
npm install @morojs/moro
```

Every external integration (Postgres, Resend, BullMQ, socket.io, …) is an **optional** peer dependency — you only install what the stack/options you use actually need. Each stack's default profile boots with **zero external services** (sqlite‑in‑memory, console mailer, in‑process queue) so you can run it immediately and swap in production infra later.

---

## Two ways to use a stack

Stacks are delivered in two layers — use either or both.

### 1. Runtime preset — tiny app code, fully wired

A stack is a function you pass to `app.use(...)`. It registers and wires the modules for you.

```ts
import { createApp } from '@morojs/moro';
import { apiStack } from '@morojs/stacks';

const app = await createApp();
await app.use(apiStack({ name: 'my-api', docs: true }));
app.listen(3000);
```

> `app.use(stack)` runs the stack's async setup. `await` it if you want the wiring (DB connect, etc.) to finish before `listen`.

### 2. CLI template — scaffold an owned, working project

```bash
npx morojs-stacks new my-saas --stack=saas --database=postgres
cd my-saas && npm install && npm run dev
```

> **Before `@morojs/stacks` is published to npm**, add `--link` so the generated
> project resolves the package from disk instead of the registry (otherwise
> `npm install` 404s on the unpublished version):
> ```bash
> node bin/stacks.js new my-saas --stack=saas --link
> ```

The CLI generates a real project you own — example modules, env, tests — that **uses** the runtime preset. Your routes and schema are yours to edit; the cross‑cutting wiring stays maintained in the preset.

> The same commands are available through the MoroJS CLI: `morojs-cli init my-saas --stack=saas` and `morojs-cli stack list/describe/eject`.

### 3. Eject — when you outgrow the preset

```bash
npx morojs-stacks eject saas
```

Expands the preset's wiring into your own source under `src/stacks/saas/` (rewriting imports to the public `@morojs/stacks` surface) and rewires your app entry to it. No more "magic" — full ownership, same underlying MoroJS modules. See [docs/EJECT.md](docs/EJECT.md).

---

## The catalog

A **stack** (`morojs-stacks new <app> --stack=<name>`) is a starter app: a base project + cross‑cutting config + a bundle of modules. There are three:

| Stack | Composes | Job to be done |
|---|---|---|
| [`api`](docs/stacks/api.md) | REST + Zod validation + security + rate limiting + Swagger docs + health | The minimal "build a clean API" baseline |
| [`saas`](docs/stacks/saas.md) | bundles the [`auth`](docs/modules/auth.md) + [`tenancy`](docs/modules/tenancy.md) + [`billing`](docs/modules/billing.md) + [`jobs`](docs/modules/jobs.md) modules over a shared DB + email + security + health | "Start a SaaS" — batteries included |
| [`edge`](docs/stacks/edge.md) | edge/serverless‑optimized config + KV‑style cache | Serverless‑first deploys |

Discover them from the CLI:

```bash
npx morojs-stacks list
npx morojs-stacks describe saas
```

---

## Modules — add functional features à la carte

Where a **stack** scaffolds a whole app, a **module** is a single, real, *working* feature you drop into an existing project. `add` copies owned source into `src/modules/<name>`, merges its deps + env, and wires it into your app entry. Modules compose — `add auth`, then `add tenancy` and `add billing`.

| Module | What you get | Works with zero infra? |
|---|---|---|
| [`auth`](docs/modules/auth.md) | email/password + JWT, sessions, RBAC guards, **GitHub/Google OAuth**, **password reset + email verification + change-password + profile**, SQLite user store. `register / login / logout / me / refresh` + `forgot-password / reset-password / verify-email / change-password` + `oauth/:provider` at `/v1.0.0/auth/*` | yes (mock-free; emails print to console in dev; OAuth needs provider creds) |
| [`billing`](docs/modules/billing.md) | plans (`free`/`pro`/`team`), subscriptions, `requirePlan` gating, **invoices + customer portal + usage hook**, **Stripe-ready (mock mode by default)**, SQLite store. `plans / subscription / subscribe / change-plan / cancel / invoices / portal / usage / webhook` at `/v1.0.0/billing/*` | yes (mock mode; reads `req.auth` — add `auth` first) |
| [`tenancy`](docs/modules/tenancy.md) | **organizations + members (owner/admin/member) + email invites**, org context (`x-org-id` → `req.orgId`/`req.orgRole`), `requireOrgRole` guards, SQLite store. `orgs / orgs/:id / members / invites / invites/accept` at `/v1.0.0/orgs/*` | yes (mock-free; reads `req.auth` — add `auth` first) |
| [`jobs`](docs/modules/jobs.md) | a named **queue + processor + recurring scheduled job** with retry/circuit‑breaker, `memory`/Bull/RabbitMQ/SQS/Kafka adapters. Demo `POST /v1.0.0/jobs/enqueue` (202 `{ queued: true }`) | yes (`memory` adapter, in‑process) |
| [`graphql`](docs/modules/graphql.md) | a type‑safe **GraphQL endpoint** (graphql‑js schema, graphql‑jit acceleration, auth‑aware context) served GET + POST at `/v1.0.0/graphql`. Wire it with `await registerGraphql(app)` | yes (serves an example schema) |
| [`realtime`](docs/modules/realtime.md) | a socket.io **WebSocket namespace** with presence + rooms + broadcast (`join`/`leave`/`message`/`presence`) at `/realtime`. Uses the Socket.IO adapter (`add` writes `createApp({ websocket: { adapter: new SocketIOAdapter() } })`), which runs the whole app, every HTTP route included, on the Node.js HTTP server instead of the native engine | yes (single‑instance, in‑memory presence) |

```bash
npx morojs-stacks add auth      # or: morojs-cli add auth
```

The **`auth`** module is functional out of the box — email/password + JWT, a self‑contained SQLite user/session store (zero infra), `register / login / logout / me / refresh` at `/v1.0.0/auth/*`, GitHub/Google OAuth (when provider creds are set), an `authMiddleware` that populates `req.auth`, and RBAC guards:

```ts
// wired for you in src/index.ts:
import { authMiddleware, registerAuthRoutes, requireAuth } from './modules/auth/index.js';
app.use(authMiddleware);
registerAuthRoutes(app);

// protect a route:
app.get('/api/account').before(requireAuth()).handler(req => ({ user: req.auth.user }));
```

```bash
# it really works, immediately:
curl -X POST localhost:3000/v1.0.0/auth/register -H 'content-type: application/json' \
  -d '{"email":"a@b.com","password":"supersecret"}'      # -> { user, token }
curl localhost:3000/v1.0.0/auth/me -H "authorization: Bearer <token>"   # -> { user }
```

It's **owned code** — `src/modules/auth/store.ts` is plain SQLite you can repoint at your production database, GitHub/Google OAuth (`GET /v1.0.0/auth/oauth/:provider`) is built in (owned code, no Better Auth dep — just set the provider creds + `APP_URL`), and password reset + email verification work out of the box (emails print to the console in dev; call `setAuthMailer(...)` to wire real mail). The `tenancy` module layers real multi-tenancy on top (`add tenancy`) — organizations, members, email invites and `requireOrgRole` org guards — and the `billing` module layers subscriptions + plan gating + invoices + a customer portal (`add billing`); both read `req.auth` for the signed-in user. The `saas` stack **bundles** these modules automatically when you scaffold it, so `--stack=saas` gives you working auth, organizations, billing **and** background jobs, not just middleware. See [docs/modules/auth.md](docs/modules/auth.md), [docs/modules/tenancy.md](docs/modules/tenancy.md) and [docs/modules/billing.md](docs/modules/billing.md).

```bash
npx morojs-stacks modules       # list addable modules
```

---

## Design principles

1. **Opinionated defaults, fully overridable.** A stack is a strong starting point, never a cage — every default can be replaced.
2. **Ejectable.** You can always drop from a stack to its raw modules. No lock‑in.
3. **Composable.** Stacks bundle modules (`saas` bundles `auth + tenancy + billing + jobs`). Shared concerns — like a database connection — are reused via [`ensureDatabase`](src/runtime/database.ts), not fought over.
4. **Runtime‑aware.** Each stack declares which runtimes it supports (Node / Edge / Lambda / Workers).
5. **Thin — wiring, not new features.** A stack composes existing MoroJS capability. New capability belongs in core/modules, never smuggled into a stack.
6. **Tested end‑to‑end.** Every stack ships an integration test that boots it and serves. Untested wiring rots silently — see [`tests/e2e`](tests/e2e).

---

## Shared, ejectable helpers

The package also exports the maintained building blocks the stacks are made of, so your code (and ejected stacks) can use them directly:

```ts
import {
  requireAuth, requireRole, requireAdmin, requirePermission, optionalAuth, passes, // RBAC guards
  applySecurity,   // CORS + helmet + compression + rate limit, env-aware
  ensureDatabase,  // idempotent DB setup/registration (composition-safe)
  registerHealth,  // liveness + readiness endpoints
  ok, fail, paginate, // response envelopes
  env, requireEnv, boolEnv, numEnv,   // env helpers
} from '@morojs/stacks';
```

Guards work as route middleware **and** inline inside a handler (the production pattern):

```ts
import { requireRole, passes } from '@morojs/stacks';

app.get('/admin/reports', requireRole('admin'), () => ({ ok: true }));

// or imperatively, composed with other checks:
app.get('/things', async (req, res) => {
  if (!(await passes(requireRole('admin'), req, res))) return; // already responded 403
  return { ok: true };
});
```

---

## Authoring your own stack

A stack is defined with `defineStack(...)` — a typed config + a `setup` that wires an app. The contract is small and documented:

- [docs/STACK_CONTRACT.md](docs/STACK_CONTRACT.md) — the anatomy every stack implements.
- [docs/AUTHORING_STACKS.md](docs/AUTHORING_STACKS.md) — a step‑by‑step guide to building one.

```ts
import { defineStack, applySecurity, registerHealth } from '@morojs/stacks';

export const helloStack = defineStack({
  name: 'hello',
  version: '1.0.0',
  description: 'A minimal example stack',
  jobToBeDone: 'Demonstrate the stack contract',
  category: 'core',
  defaults: { name: 'hello' },
  composes: ['security headers', 'health endpoint'],
  setup: async ({ app, config, logger }) => {
    await applySecurity(app, { cors: true, helmet: true }, logger);
    registerHealth(app, { serviceName: config.name }, logger);
    app.get('/hello', () => ({ hello: config.name }));
  },
});
```

---

## Scripts

| Script | Description |
|---|---|
| `npm run build` | Compile to `dist/` |
| `npm test` | Typecheck‑clean build + unit tests + per‑stack boot e2e |
| `npm run test:unit` | Contract + scaffolder unit tests |
| `npm run test:e2e` | Boot every stack in a real Node process and assert it serves |
| `npm run lint` / `npm run format` | ESLint / Prettier |
| `npm run validate` | typecheck + lint + format + test (CI gate) |

---

## License

MIT © CM Ventures, Inc.
