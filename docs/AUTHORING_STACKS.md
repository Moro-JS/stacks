# Authoring a stack

This guide walks through adding a new stack to `@morojs/stacks`. Read [STACK_CONTRACT.md](STACK_CONTRACT.md) first for the contract.

> A **stack** is a starter app — a base project + cross‑cutting config + a **bundle of modules** — and there are three (`api`, `saas`, `edge`). If you're adding a functional *feature* (auth, billing, a queue, GraphQL, …), that's a **module**, not a stack — jump to [Authoring a module](#authoring-a-module). A stack bundles modules by listing them in its registry entry's `modules: [...]` (see step 4).

A stack lives in `src/stacks/<name>/` and is made of three files:

```
src/stacks/<name>/
  config.ts     # options (user-facing) + resolved config + resolve<Name>Config()
  index.ts      # the runtime preset: defineStack({ … })
  template.ts   # the CLI scaffold (the owned project surface)
```

## 1. `config.ts` — options and defaults

Define the user‑facing options (all optional), the fully‑resolved config, and a resolver that fills defaults.

```ts
export interface MyStackOptions {
  name?: string;
  rateLimit?: false | { requests?: number; window?: number };
}

export interface MyStackConfig {
  name: string;
  rateLimit: false | { requests: number; window: number };
}

export function resolveMyConfig(options: MyStackOptions): MyStackConfig {
  return {
    name: options.name ?? 'my',
    rateLimit:
      options.rateLimit === false
        ? false
        : {
            requests: options.rateLimit?.requests ?? 100,
            window: options.rateLimit?.window ?? 60_000,
          },
  };
}
```

**Defaults must boot with zero external services** — sqlite‑in‑memory, `console` mail, `memory` queue. Production‑oriented options (postgres, resend, bull) are available but never the default. This is what makes the mandatory e2e test runnable in CI with no infra.

## 2. `index.ts` — the runtime preset

```ts
import { defineStack } from '../../contract/define-stack.js';
import { applySecurity } from '../../runtime/security.js';
import { registerHealth } from '../../runtime/health.js';
import { resolveMyConfig, type MyStackOptions, type MyStackConfig } from './config.js';

export type { MyStackOptions, MyStackConfig } from './config.js';

export const myStack = defineStack<MyStackOptions, MyStackConfig>({
  name: 'my',
  version: '1.0.0',
  description: 'A one-line description.',
  jobToBeDone: 'The job, one sentence.',
  category: 'core',
  runtimes: ['node'],

  defaults: options => resolveMyConfig(options ?? {}),

  composes: config => {
    const items = ['security headers + CORS'];
    if (config.rateLimit !== false) items.push('global rate limiting');
    items.push('health endpoints');
    return items;
  },

  peerDependencies: () => [],
  provides: ['health endpoint'],

  setup: async ({ app, config, logger }) => {
    await applySecurity(app, { cors: true, helmet: true, rateLimit: config.rateLimit }, logger);
    registerHealth(app, { serviceName: config.name }, logger);
    app.get('/hello', () => ({ hello: config.name }));
  },
});
```

Rules:

- **ESM / NodeNext**: every relative import ends in `.js`. Import framework things from `@morojs/moro`.
- **Thin**: compose existing MoroJS capability. If a stack *needs* new framework features, those belong in core/modules, not the stack.
- **Reuse the shared helpers** (`applySecurity`, `registerHealth`, `ensureDatabase`, the guards, `ok`/`fail`/`paginate`, `env`). They are the maintained, ejectable building blocks.
- **Guard `enableDocs`‑style optional peers** with `isPackageAvailable(name)` from `@morojs/moro` so the stack degrades gracefully when a peer isn't installed.

## 3. `template.ts` — the owned project surface

`template(ctx: ScaffoldContext): ScaffoldResult` returns the files a scaffolded project gets — a `src/index.ts` that **uses** your preset, an example module, and one `node:test` e2e test. The base project (`package.json`, `tsconfig`, env, README) is generated for you by the scaffolder; your template owns `src/**` and `tests/**`.

```ts
import type { ScaffoldContext, ScaffoldResult } from '../../cli/types.js';

export function myTemplate(ctx: ScaffoldContext): ScaffoldResult {
  return {
    files: [
      { path: 'src/index.ts', content: `/* createApp + app.use(myStack({…})) + listen */` },
      { path: 'tests/smoke.test.ts', content: `/* node:test that asserts /health 200 */` },
    ],
    dependencies: {},
    devDependencies: {},
    scripts: {},
    env: { PORT: '3000', NODE_ENV: 'development' },
    postInstallNotes: ['Edit src/… to make it yours.'],
  };
}
```

## 4. Register it

Add the factory + template to [`src/stacks/registry.ts`](../src/stacks/registry.ts) and the public exports in [`src/index.ts`](../src/index.ts). The registry is the single source of truth for the CLI (`list`/`describe`/`new`/`eject`) and docs.

```ts
// registry.ts
import { myStack } from './my/index.js';
import { myTemplate } from './my/template.js';

export const STACK_REGISTRY = {
  // …
  my: { name: 'my', factory: myStack, template: myTemplate },
};
```

To make your stack **bundle modules**, add a `modules: [...]` array to its registry
entry — at scaffold time the CLI composes each named module's owned source into the
generated project. That's how `saas` ships working features:

```ts
saas: {
  name: 'saas',
  factory: saasStack,
  template: saasTemplate,
  modules: ['auth', 'tenancy', 'billing', 'jobs'], // bundled in at `new --stack=saas`
},
```

## 5. The mandatory e2e

Add your stack to [`tests/e2e/boot-stacks.mjs`](../tests/e2e/boot-stacks.mjs) — boot it in its zero‑infra profile on a unique port and assert it serves. The jest spawner (`tests/e2e/stacks.e2e.test.ts`) runs every registered stack in its own fresh Node process. **A stack that isn't continuously tested is a liability.**

```bash
npm run build && node tests/e2e/boot-stacks.mjs my   # quick local check
npm test                                              # the full gate
```

---

## Authoring a module

A **module** is a different unit from a stack. Where a stack *scaffolds a whole
app*, a module is a single, real, working feature you `add` into an existing
project (`morojs-stacks add auth`, then `add billing`). The shipped modules are
[`auth`](modules/auth.md), [`billing`](modules/billing.md),
[`tenancy`](modules/tenancy.md), [`jobs`](modules/jobs.md),
[`graphql`](modules/graphql.md) and [`realtime`](modules/realtime.md) — most
re‑frame a former "stack" as the à‑la‑carte feature it always was.

A module is two things:

### 1. Owned source under `templates/modules/<name>/`

Real, working TypeScript that `add` copies **verbatim** into the user's
`src/modules/<name>/` — they own it from then on. Conventions the existing modules
follow:

- **Read `req.auth`, don't depend on the auth module.** The `auth` module's
  `authMiddleware` populates `req.auth = { isAuthenticated, user, sessionId }` on
  every request. Other modules (e.g. `billing`) just *read* it — they never
  `import` from `../auth`, so modules stay independent and composable.
- **Be self-contained — zero external infra.** A module must boot with no external
  services. State-holding modules ship their own store (the auth/billing/tenancy
  modules each bundle a SQLite `store.ts` with auto-created tables) — keep it
  swappable so the rest of the module depends only on the `store` interface and a
  user can repoint it at their production DB. Stateless or infra-backed modules
  default to in-process (the `jobs` module's `memory` queue, the `realtime`
  module's in-memory presence) and scale out via env (Redis/Bull/…).
- **Owned code, no heavy deps.** Prefer node built-ins over external packages
  where reasonable (auth uses node `crypto` for JWT/scrypt; OAuth uses global
  `fetch`). Heavy/optional integrations (e.g. `stripe`) are imported **lazily** so
  the default path needs no extra install.
- **Mount clean route paths** (e.g. `/v1.0.0/auth/*`, `/v1.0.0/billing/*`) via a
  `register<Name>Routes(app)` export, and export any guards (e.g.
  `requireAuth()`, `requirePlan('pro')`) for use via the route builder's
  `.before()`.

### 2. A manifest entry in [`src/cli/modules.ts`](../src/cli/modules.ts)

The `MODULE_REGISTRY` maps a module name to a `ModuleManifest` (shape in
[`src/cli/module-types.ts`](../src/cli/module-types.ts)). `add` reads it to merge
deps + env and auto-wire the app entry:

```ts
export const MODULE_REGISTRY: Record<string, ModuleManifest> = {
  myfeature: {
    name: 'myfeature',
    description: 'One-line summary shown in `modules` / `describe`.',
    category: 'core',
    // npm deps merged into the project's package.json.
    dependencies: { 'better-sqlite3': '^12.2.0' },
    // `.env` keys -> example values appended to the project's .env.
    env: { MYFEATURE_DB_FILE: './data/myfeature.db' },
    // How `add` auto-wires the module into the app entry.
    wiring: {
      // import lines added near the top of src/index.ts
      imports: ["import { registerMyRoutes } from './modules/myfeature/index.js';"],
      // setup lines added before app.listen()
      setup: ['registerMyRoutes(app);'],
      // optional: options merged into the entry's createApp(...) call
      // appOptions: [{ key: 'websocket', value: '{ enabled: true }' }],
    },
    // Notes printed after `add` completes.
    postAddNotes: [
      'Routes are live at /v1.0.0/myfeature/* (clean paths, no /api prefix).',
      "Gate routes via the route builder: app.get(path).before(myGuard()).handler(fn).",
    ],
  },
};
```

The module source is **wired before `app.listen`** (via the `wiring.setup` lines),
and `MODULE_NAMES` / `getModuleManifest` drive the CLI's `modules` / `add`
commands. Look at the real `auth` and `billing` entries in `src/cli/modules.ts` as
the reference — note how `billing`'s manifest documents that it reads `req.auth`
and to add the `auth` module first.

A feature that can only be switched on when the app is created goes in
`wiring.appOptions`: each entry is a `key`, the source text of its `value`, and
optionally the `@morojs/moro` exports the value uses (`moroImports`). `add`
merges the option into the entry's `createApp(...)` call and adds the imports
(`createApp()` becomes `createApp({ key: value })`; an object literal gets the
key added). A call that already sets the key is never rewritten, and a call
`add` cannot edit (a variable, a spread, no `createApp()` at all) is left alone
with a note that says what to write. `AddOutcome.appOptions` reports which of
the three happened. The `realtime` entry uses this for its `websocket` option.

> A stack **bundles** modules at scaffold time by listing them in its registry
> entry's `modules: [...]` (see [`src/stacks/registry.ts`](../src/stacks/registry.ts)) —
> that's how `--stack=saas` pulls in the `auth`, `tenancy`, `billing` and `jobs`
> modules, so scaffolding gives you working features, not just wiring.
