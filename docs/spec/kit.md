# The kit runtime

The kit (`@morojs/stacks/kit`) turns a list of modules into a running MoroJS process. It does not use MoroJS's own `loadModule`; it registers plain routes and middleware, so it controls paths, ordering and lifecycle.

## Host entrypoints

A project's `apps/api` has three small entry files and no feature code:

```ts
// apps/api/src/api.ts
import { createStack } from '@morojs/stacks/kit';
import * as db from '@stack/db';
import { modules } from './modules.gen.js';
import { roles } from './roles.js';
import { config } from './stack.config.js';

const stack = await createStack({ process: 'api', modules, db, roles, config });
await stack.listen();
```

`worker.ts` is the same with `process: 'worker'`. `migrate.ts` calls `db.migrate(...)` and exits.

`createStack(options)`:

| Option | Meaning |
|---|---|
| `process` | `'api'`, `'worker'` or `'realtime'` |
| `modules` | module definitions, in any order |
| `db` | the generated `@stack/db` namespace (`createDb`, `dialect`) |
| `roles` | role name → permission list; `'*'` grants everything |
| `config` | optional: `{ modules?: Record<string, unknown> }`, each module's options by module name (see Module options) |
| `env` | defaults to `process.env` |
| `moro` | options passed to MoroJS `createApp` |

It returns `{ app, listen(port?), close(), capabilities }`.

What it does, in order:

1. Validates every manifest.
2. Drops modules whose `server.runs` does not include this process.
3. Checks capabilities: exactly one provider each, every `requires` satisfied. On failure it throws one error listing every problem, naming the module that needs each capability.
4. Orders modules so a provider is set up before the modules that require it. A cycle is an error.
5. Validates each module's env: required keys present, defaults applied. Then parses each installed module's options (`config.modules[<name>]`) with the schema the module declared; every failure is collected into one error (see Module options).
6. Creates the MoroJS app and the built-in capabilities: `db` (from `db.createDb(DATABASE_URL)`) and `events` (on top of `queue`).
7. Runs each module's `setup(ctx)` in order, awaiting it.
8. Registers health routes, and on `listen()` starts the queue when the process is `worker`.

`listen()` uses `PORT` (default 3000) for `api`, and `HEALTH_PORT` (default 3001) for `worker`, which serves only the health routes. Listening is what installs MoroJS's signal handling, so every process listens.

`close()` shuts down in this order, so nothing still running can reach something already released:

1. stop accepting requests and let in-flight ones finish
2. stop the queue and wait for running handlers
3. module shutdown hooks, in reverse setup order
4. close the database

Readiness reports 503 from the moment shutdown begins. `close()` is safe to call twice.

When no installed module provides `queue`, the kit refuses to start in production. In development it uses an in-memory queue and the `api` process runs jobs, subscribers and schedules itself, so one process is a complete setup.

## Defining a module

```ts
import { defineModule } from '@morojs/stacks/kit';
import manifest from '../module.json' with { type: 'json' };

export default defineModule({
  manifest,
  async setup(ctx) { … },
});
```

`setup` receives a context scoped to the module:

| Member | Does |
|---|---|
| `ctx.module` | the module's name |
| `ctx.process` | which process this is |
| `ctx.env` | this module's declared env keys, validated, defaults applied |
| `ctx.options` | this module's options from the app's `stack.config.ts`, parsed by its schema and typed from it; a frozen empty object when it declares none |
| `ctx.log` | a logger tagged with the module name |
| `ctx.db` | the Drizzle database (typed through `@stack/db`) |
| `ctx.app` | the MoroJS app, as an escape hatch |
| `ctx.provide(name, impl)` | supplies a capability; only names in the manifest's `provides` are allowed |
| `ctx.use(name)` | a capability from `requires`; throws if the name is not declared |
| `ctx.maybe(name)` | a capability from `optional`; `undefined` when not installed |
| `ctx.middleware(fn, { first })` | app-wide `(req, res, next)` middleware; registered in the `api` process only; see Middleware order |
| `ctx.route(def)` | one route under `/api/<module>`; `api` only |
| `ctx.routes(contract, handlers)` | every route of a contract (see contract.md); `api` only |
| `ctx.on(event, handler)` | subscribes to an event; runs in the `worker` process |
| `ctx.job(name, schedule, handler)` | a scheduled job (`{ every: '5m' }` or `{ cron: '…' }`); `worker` only |
| `ctx.worker(name, handler, options)` | a queue processor; `worker` only |
| `ctx.providerOf(capability)` | the name of the installed module that provides a capability, or `undefined` |
| `ctx.production` | true when the stack's environment has `NODE_ENV=production` (`createStack`'s `env`, default `process.env`) |
| `ctx.onJob(observer)` | observes every job handler of every module; see Observing jobs |
| `ctx.describeRoutes()` | every route registered so far, across all modules (see The route table) |
| `ctx.authorize(req, permission)` | throws 401 or 403 unless the caller holds the permission |
| `ctx.onUpgrade(pathPrefix, verify)` | decides whether a WebSocket upgrade under the module's own path is accepted; a refusal is an HTTP 401 and the socket never opens |
| `ctx.onShutdown(fn)` | runs when the process stops |

Calls that do not apply to the current process are ignored, so one `setup` serves every process.

Names are checked: a route path is always mounted under `/api/<module>`; job and queue names must start with `<module>.`; events a module emits must start with `<module>.` (it may subscribe to any).

The same checks apply to the capabilities a module is handed. `ctx.use('queue')` is a view scoped to the module: it can only enqueue and process its own job names, and names starting with `stack.` are reserved for the kit. One module therefore cannot forge another module's events or take over its jobs.

Route definitions are validated when they are registered, and a mistake stops the process at boot rather than weakening a check at request time: `auth` must be exactly `'required'`, `'optional'` or `'public'` (absent means `'required'`); `path` must start with `/`; `permission` must look like `resource:action`.

## Module options

Everyday settings of a module (billing's plans, for example) are set by the app, not by editing the module's source, so updating the module never turns into a merge. A module declares them with a zod schema:

```ts
import { z } from 'zod';
import { defineModule } from '@morojs/stacks/kit';

export default defineModule({
  manifest,
  options: z.object({ greeting: z.string().default('Hello') }).prefault({}),
  setup(ctx) {
    ctx.options.greeting; // string, typed from the schema, no cast
  },
});
```

`defineModule({ manifest, options?, setup })`: `options` is an optional zod schema, and `ctx.options` is its parsed output (defaults applied, deep-frozen), or a frozen empty object when the module declares none. A module whose options are all optional ends its schema with `.prefault({})` (zod 4), so the schema accepts `undefined` when the app configures nothing.

The app passes the options to `createStack({ ..., config })`, where `config` is `{ modules?: Record<string, unknown> }`. At boot the kit parses `config.modules[<module name>]` (or `undefined`) with each installed module's schema, in every process, and reports every failure in one `StackBootError`:

```
Invalid module options:
  - module "billing" option "plans.0.priceCents": Too small: expected number to be >=0
  - config.modules names "biling", which is not an installed module (installed: auth, billing, tenancy)
  - module "x" option "token" is required: set it under config.modules.x in stack.config.ts (...)
```

A key of `config.modules` that names no installed module is an error that lists the installed names; so is a key for a module that declares no options. A module whose schema cannot accept `undefined` and has no entry reports each missing option as required.

### `stack.config.ts`

A new project has `apps/api/src/stack.config.ts`, which is the app's (`gen` never writes it, like `roles.ts`), and `api.ts`, `worker.ts` and `realtime.ts` pass it to `createStack`:

```ts
import { defineStackConfig } from '@morojs/stacks/kit';
import type { ModuleOptions } from './modules.gen.js';

export const config = defineStackConfig<ModuleOptions>({
  modules: {},
});
```

`ModuleOptions` is generated into `modules.gen.ts`: each installed server module's name mapped to the input type of its options schema (`OptionsOf<typeof module>`). `defineStackConfig<M>(config)` is an identity function whose parameter type drops the modules that declare no options and makes a module whose options have no defaults required, so a mistyped module name, an unknown module or a wrong value is a compile error. Without the type argument it accepts any key.

**An existing project** (created before 1.1.0) has no `stack.config.ts` and calls `createStack` without `config`: that keeps working, with every module on its defaults. To start using options, run `morojs-stacks gen` (it adds `ModuleOptions` to `modules.gen.ts`), create `apps/api/src/stack.config.ts` with the content above, and add `import { config } from './stack.config.js';` and `config,` to the `createStack` call in `api.ts`, `worker.ts` and `realtime.ts`. All three processes must pass it, because every process parses the options and the worker and realtime processes also run module code.

### Example: billing's plans

`billing` 1.1.0 takes a `plans` option. Without one, it sells the three plans in its `server/plans.ts` (free, pro and team), exactly as before. To sell something else, replace the list in `stack.config.ts`:

```ts
import { defineStackConfig } from '@morojs/stacks/kit';
import type { ModuleOptions } from './modules.gen.js';

export const config = defineStackConfig<ModuleOptions>({
  modules: {
    billing: {
      plans: [
        {
          id: 'free',
          nameKey: 'billing.plan.free',
          priceCents: 0,
          currency: 'usd',
          features: ['community-support'],
          limits: { seats: 1, projects: 1 },
        },
        {
          id: 'starter',
          nameKey: 'billing.plan.starter',
          priceCents: 900,
          currency: 'usd',
          features: ['community-support', 'api-access'],
          limits: { seats: 3, projects: null },
          stripePriceId: 'price_123', // used when BILLING_PROVIDER=stripe
        },
      ],
    },
  },
});
```

The list replaces the defaults. It must contain a `free` plan priced 0 (the plan of anyone without a subscription) and every `id` must be unique and lower case. `features` and `limits` default to none (`null` is an unlimited limit). The API (`/api/billing/plans`), the entitlements other modules ask (`has`, `require`, `limit`) and the pricing and billing pages all read the configured plans. The display names are message keys: add the text for `billing.plan.starter` and for each new feature (`billing.feature.<id>`) in `apps/web/messages/en.json`. In Stripe mode a plan's price is its `stripePriceId`, or `BILLING_STRIPE_PRICE_PRO` / `BILLING_STRIPE_PRICE_TEAM` for the plans with those ids. A plan id that subscribers hold must stay in the list; a subscriber whose plan was removed is treated as being on `free`. An invalid list stops boot with a message such as `module "billing" option "plans.0.priceCents": ...`.

If you had edited `server/plans.ts` before 1.1.0, nothing breaks: that list is still the default. Move it into `stack.config.ts` when you want updates to stop merging that file (see billing's `UPGRADE.md`).

## The route table

`ctx.describeRoutes()` returns a snapshot, `readonly RouteDescription[]`, of every route registered so far by any module, in registration order:

```ts
interface RouteDescription {
  module: string;           // the registering module
  moduleTitle?: string;     // that module's manifest title, when it has one
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;             // the full path as served: /api/<module>/...
  auth: 'required' | 'optional' | 'public';
  permission?: string;
  name?: string;            // the route's name in its contract
  params?: z.ZodType;       // the schemas are present only for contract routes;
  query?: z.ZodType;        // a plain ctx.route has none
  body?: z.ZodType;
  response?: z.ZodType;
}
```

"Registered so far" means that a call from `setup` sees only the modules set up before it. Call it when a request arrives, or after boot: by then every module has registered its routes and the table is complete. The kit's own routes (`/api/health*`, `/api/stack/*`) are not in it. Routes a module declares are recorded in every process, but only the `api` process serves them.

## Signatures added in 1.1.0

```ts
interface MiddlewareOptions { first?: boolean }
interface ModuleContext<Options> {
  readonly options: Readonly<Options>;
  readonly production: boolean;
  middleware(fn: (req, res, next) => unknown, options?: MiddlewareOptions): void;
  providerOf(capability: CapabilityName): string | undefined;
  onJob(observer: JobObserver): void;
  describeRoutes(): readonly RouteDescription[];
}
interface JobObserver {
  started?(event: { name: string; attempt: number }): void;
  finished?(event: { name: string; attempt: number; durationMs: number }): void;
  failed?(event: { name: string; attempt: number; durationMs: number; error: unknown; willRetry: boolean }): void;
}
interface RouteDescription {
  module: string;
  moduleTitle?: string;            // the owning module's manifest title, when it has one
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  auth: 'required' | 'optional' | 'public';
  permission?: string;
  name?: string;
  params?: z.ZodType; query?: z.ZodType; body?: z.ZodType; response?: z.ZodType;
}
interface StackRequest { stackError?: unknown /* set, non-enumerable, only before a generic 500 */ }
interface Job { /* ... */ maxAttempts?: number }   // what a queue reports, for willRetry
```

`providerOf` names the installed module that provides the capability, in whichever process it runs, or is `undefined` (also for `events` and for a `queue` that is the kit's in-memory one). `production` is `NODE_ENV === 'production'` in the environment given to `createStack` (`env`, default `process.env`), so a test can set it without touching the process.

## Middleware order

Middleware reaches the app once every module has been set up, in this order, whichever module registered it and whenever:

1. every middleware registered with `{ first: true }`, in registration order;
2. every other middleware, in registration order;
3. the routes.

Registration order is setup order: a provider before the modules that require it, and alphabetical among independent modules, with a module's own calls in the order it made them. So `ctx.middleware(fn, { first: true })` is how a module guarantees it runs before the rest (`security` sets its headers and CORS answer first so another module's early `429` carries them, `tracing` starts its span first, `metrics` starts its timer first). Several `first` middleware keep their registration order among themselves. A middleware that answers the request without calling `next` ends the chain, so the ones behind it never run. Use `first` sparingly: it is for middleware that must see every request, including the ones a later middleware refuses.

## Observing jobs

`ctx.onJob({ started?, finished?, failed? })` observes every handler registered with `ctx.job` or `ctx.worker` by any module, in the process that runs jobs (the worker, or a development api). `started({ name, attempt })` runs before the handler, `finished({ name, attempt, durationMs })` after it returns, and `failed({ name, attempt, durationMs, error, willRetry })` after it throws. `willRetry` is true when the job has attempts left (`attempt < maxAttempts`, which queue providers report on the `Job`) and false when it is out of attempts or the queue does not say. Observers cannot change the outcome (the handler's own result or error still decides) and an observer that throws is logged and skipped. Event subscribers (`ctx.on`) are not observed.

## The error behind a 500

The kit turns an unexpected throw in a route into a generic 500 and logs the detail. Just before it replies it puts the original error on the request as `req.stackError`: non-enumerable, so it is never serialized, and never part of the response. Middleware that is already listening on the response (`res.on('finish', ...)`) can read it, which is how `tracing` records the real exception on its span. Errors made by `notFound()`, `badRequest()` and the other factories (4xx) are not exposed this way.

## Routes

```ts
ctx.route({
  method: 'GET',
  path: '/orgs/:id',
  auth: 'required',            // 'required' (default) | 'optional' | 'public'
  permission: 'org:read',      // optional; calls ctx.authorize first
  handler: async (req) => service.getOrg(ctx.db, req.params.id),
});
```

A handler returns data or throws. The kit wraps the result in the response envelope (`{ success: true, data }`) and turns thrown errors into `{ success: false, error, code }` with the right status. `notFound()`, `conflict()`, `forbidden()`, `badRequest()` and `unauthenticated()` create the errors to throw.

Only errors created by those factories are shown to the caller. Anything else, including an error from another library that happens to carry a 4xx status, is a 500 with a generic message, and its detail goes to the log. An upstream error message can contain secrets, so it is never passed through.

`auth: 'required'` needs the `identity` capability. A module using it must list `identity` in `requires`.

## Events and schedules

Both are built on the `queue` capability, so they work with any queue provider.

- `events.emit(tx, name, payload)` enqueues one job (`stack.event`) in the caller's transaction.
- The worker runs that job by enqueueing one delivery job (`stack.deliver`) per subscribing module, each with a dedupe key of `<event job id>:<module>`. Each delivery retries on its own.
- A schedule enqueues its job with a dedupe key of `<name>:<tick time>` on every worker. One enqueue wins, so the job runs once however many workers exist.

Intervals are `'30s'`, `'5m'`, `'1h'`, `'1d'`. Cron expressions are five fields, UTC.

A worker that starts just after a tick runs that tick if no other worker did, within a catch-up window (one interval for `every` schedules, 24 hours for cron). A monthly job is therefore not skipped because the workers were restarting at midnight.

## Authorization

`ctx.authorize(req, permission)`:

1. `identity.require(req)`, which throws 401.
2. The caller's platform role is `identity.getRole?.(req)`, or `'user'`. Their organization role is `tenant.get(req)?.role` when tenancy is installed and the request is for an organization.
3. A platform permission (one a module lists under `platformPermissions`) is granted only if the platform role's entry in the role map contains it or `'*'`. Any other permission is granted if either role's entry does.
4. Otherwise it throws 403.

See capabilities.md for why an organization role can never grant a platform permission.

A permission that no installed module declares is an error at boot, not at request time.

## Health

- `GET /health`: 200 when the process is up.
- `GET /health/ready`: 200 when the database answers a trivial query; 503 otherwise, and during shutdown.

Both are also served under `/api/health`, because behind the ingress only `/api/*` reaches the api.

## What the kit does not do

It has no database code of its own beyond calling `createDb`. The job table is a provider module (`queue-db`), written against `@stack/db` like any other module, so it is typechecked per dialect in the project.
