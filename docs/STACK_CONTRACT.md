# The Stack Contract

A **stack** is a named, opinionated, end‑to‑end‑tested starter app: a base project + cross‑cutting config + a bundle of functional modules. Every stack implements the same contract so stacks are interchangeable, introspectable (for docs, the CLI, and `eject`), and composable.

There are three stacks — **`api`**, **`saas`** and **`edge`**. The à‑la‑carte *functional* features (`auth`, `billing`, `tenancy`, `jobs`, `graphql`, `realtime`) are **modules** (`morojs-stacks add <name>`), not stacks; a stack bundles a set of them. See [Authoring a module](AUTHORING_STACKS.md#authoring-a-module).

The contract lives in [`src/contract`](../src/contract) and is exported from the package root.

## Anatomy

A stack declares:

1. **Composed modules** — the MoroJS integrations it pulls in, as *optional peer deps*.
2. **Opinionated config defaults** — security, sessions, rate limits, etc. — all overridable.
3. **Wiring** — module registration + DI bindings in `setup`. (MoroJS auto‑orders middleware, so the stack supplies *what*, not fragile ordering.)
4. **Schema + migrations** where relevant.
5. **Starter code / example routes** — scaffolded by the CLI template.
6. **An end‑to‑end integration test** — proves the stack boots and serves. Non‑negotiable.
7. **Docs** — what it includes, what to override, how to eject.

## `defineStack(definition)`

```ts
import { defineStack } from '@morojs/stacks';

export const myStack = defineStack<MyOptions, MyConfig>({
  name: 'my',                // short id
  version: '1.0.0',          // semver of the wiring
  description: 'One-liner',
  jobToBeDone: 'The job, one sentence',
  category: 'core',          // core | auth | data | realtime | infra | api
  runtimes: ['node'],        // which runtimes it supports (default ['node'])

  // Defaults: a static object, or a function of the user's partial options.
  defaults: options => resolveMyConfig(options ?? {}),

  // Optional validation/normalisation after defaults merge (throw on bad combos).
  normalize: config => config,

  // Human-readable list of composed capabilities (may depend on config).
  composes: config => ['security headers', 'health endpoints'],

  // Optional peer deps required for the resolved config.
  peerDependencies: config => [{ name: 'pg', version: '>=8.16.3', reason: '…' }],

  // Capabilities exposed to the app (DI keys, helpers) — for docs/describe.
  provides: ['health endpoint'],

  // The wiring. Runs on app.use(myStack(...)).
  setup: async ({ app, config, logger, runtime }) => {
    /* register modules, middleware, DB, auth, … on `app` */
  },
});
```

`defineStack` returns a **factory**: `myStack(options?) => StackInstance`.

## `StackInstance` — what `app.use` receives

The instance is a function `(app) => Promise<void>` (so MoroJS runs it as a setup function) decorated with metadata so it can be introspected without booting an app:

```ts
const stack = myStack({ /* options */ });

await app.use(stack);          // runs setup(ctx)

stack.name;                    // 'my'
stack.version;                 // '1.0.0'
stack.config;                  // fully-resolved config (defaults ⊕ overrides)
stack.provides;                // string[]
stack.describe();              // full StackDescription (composes, peerDeps, config, …)
```

`isStack(value)` is a runtime type‑guard for detecting a stack instance.

## Config resolution

Resolution order, last wins:

1. `defaults` (static or `options => config`)
2. the user's `options`, **deep‑merged** on top (`deepMerge` — plain objects merge recursively; arrays and primitives replace; `undefined` is ignored)
3. `normalize(config)` if provided

## Lifecycle

```
app.use(stackInstance)
  └─ MoroJS sees an arity-1 function → await stackInstance(app)
       ├─ resolves the active runtime (app.getRuntimeType())
       ├─ warns if the runtime isn't in the stack's `runtimes`
       └─ await definition.setup({ app, config, logger, runtime })
```

`logger` is a [`StackLogger`](../src/contract/types.ts) scoped to `stacks:<name>`, backed by MoroJS's framework logger.

## Composition rules

Stacks bundle modules, and shared resources are reused. The main cases:

- **Database** — use [`ensureDatabase(app, setup, logger)`](../src/runtime/database.ts). It's idempotent: the first registration of a `database` wins, later layers reuse it (unless `reuseExisting: false`). This is how the `saas` stack keeps its bundled modules on **one shared connection**.
- **Bundling modules** — a stack lists the functional modules it pulls in via `modules: [...]` in its registry entry (see [`src/stacks/registry.ts`](../src/stacks/registry.ts)). At scaffold time the CLI composes that module's owned source into the project. `saas` declares `modules: ['auth', 'tenancy', 'billing', 'jobs']`, so `--stack=saas` gives you working register/login, orgs/invites, plans/subscribe **and** a background-job runner — not just middleware wiring.
- **Stack-in-a-stack** — a stack can still invoke another stack directly, since an instance is just a function: `await someStack({ /* …, health: false */ })(app)` (e.g. to reuse a security/health baseline with the inner health disabled so the outer stack owns the single endpoint).

> **Stacks vs. functional features.** A **stack** is a starter app — base + config + a *bundle of modules* — and there are only three (`api`, `saas`, `edge`). The working features (register/login/sessions, orgs/invites, plans/subscribe, queues, GraphQL, WebSockets) are **modules**: owned source under `src/modules/<name>/` you `morojs-stacks add`. The `saas` stack **bundles** its modules at scaffold time (via `modules: [...]`), so scaffolding gives you working features, not just wiring. New *capability* belongs in a module or core, never smuggled into a stack. See [Authoring a module](AUTHORING_STACKS.md#authoring-a-module).

See [AUTHORING_STACKS.md](AUTHORING_STACKS.md) for a full walkthrough.
