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

const stack = await createStack({ process: 'api', modules, db, roles });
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
| `env` | defaults to `process.env` |
| `moro` | options passed to MoroJS `createApp` |

It returns `{ app, listen(port?), close(), capabilities }`.

What it does, in order:

1. Validates every manifest.
2. Drops modules whose `server.runs` does not include this process.
3. Checks capabilities: exactly one provider each, every `requires` satisfied. On failure it throws one error listing every problem, naming the module that needs each capability.
4. Orders modules so a provider is set up before the modules that require it. A cycle is an error.
5. Validates each module's env: required keys present, defaults applied.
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
| `ctx.log` | a logger tagged with the module name |
| `ctx.db` | the Drizzle database (typed through `@stack/db`) |
| `ctx.app` | the MoroJS app, as an escape hatch |
| `ctx.provide(name, impl)` | supplies a capability; only names in the manifest's `provides` are allowed |
| `ctx.use(name)` | a capability from `requires`; throws if the name is not declared |
| `ctx.maybe(name)` | a capability from `optional`; `undefined` when not installed |
| `ctx.middleware(fn)` | app-wide `(req, res, next)` middleware; registered in the `api` process only |
| `ctx.route(def)` | one route under `/api/<module>`; `api` only |
| `ctx.routes(contract, handlers)` | every route of a contract (see contract.md); `api` only |
| `ctx.on(event, handler)` | subscribes to an event; runs in the `worker` process |
| `ctx.job(name, schedule, handler)` | a scheduled job (`{ every: '5m' }` or `{ cron: '…' }`); `worker` only |
| `ctx.worker(name, handler, options)` | a queue processor; `worker` only |
| `ctx.authorize(req, permission)` | throws 401 or 403 unless the caller holds the permission |
| `ctx.onUpgrade(pathPrefix, verify)` | decides whether a WebSocket upgrade under the module's own path is accepted; a refusal is an HTTP 401 and the socket never opens |
| `ctx.onShutdown(fn)` | runs when the process stops |

Calls that do not apply to the current process are ignored, so one `setup` serves every process.

Names are checked: a route path is always mounted under `/api/<module>`; job and queue names must start with `<module>.`; events a module emits must start with `<module>.` (it may subscribe to any).

The same checks apply to the capabilities a module is handed. `ctx.use('queue')` is a view scoped to the module: it can only enqueue and process its own job names, and names starting with `stack.` are reserved for the kit. One module therefore cannot forge another module's events or take over its jobs.

Route definitions are validated when they are registered, and a mistake stops the process at boot rather than weakening a check at request time: `auth` must be exactly `'required'`, `'optional'` or `'public'` (absent means `'required'`); `path` must start with `/`; `permission` must look like `resource:action`.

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

## Authorisation

`ctx.authorize(req, permission)`:

1. `identity.require(req)`, which throws 401.
2. The caller's platform role is `identity.getRole?.(req)`, or `'user'`. Their organisation role is `tenant.get(req)?.role` when tenancy is installed and the request is for an organisation.
3. A platform permission (one a module lists under `platformPermissions`) is granted only if the platform role's entry in the role map contains it or `'*'`. Any other permission is granted if either role's entry does.
4. Otherwise it throws 403.

See capabilities.md for why an organisation role can never grant a platform permission.

A permission that no installed module declares is an error at boot, not at request time.

## Health

- `GET /health`: 200 when the process is up.
- `GET /health/ready`: 200 when the database answers a trivial query; 503 otherwise, and during shutdown.

Both are also served under `/api/health`, because behind the ingress only `/api/*` reaches the api.

## What the kit does not do

It has no database code of its own beyond calling `createDb`. The job table is a provider module (`queue-db`), written against `@stack/db` like any other module, so it is typechecked per dialect in the project.
