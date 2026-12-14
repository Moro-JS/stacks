# Changelog

## v1.1.0

### Added

- **Module options, set from the app** — `defineModule({ manifest, options, setup })` takes a zod schema, and `ctx.options` is its parsed output, typed from the schema. The app passes `createStack({ ..., config: { modules: { <name>: { ... } } } })`; every failure is reported in one boot error that names the module, the path inside its options and the message, and a key that names no installed module lists the installed names. New projects get `apps/api/src/stack.config.ts`, which is yours (`gen` never writes it) and is type-checked against the installed modules through `defineStackConfig<ModuleOptions>`; `gen` writes the `ModuleOptions` type into `modules.gen.ts`.
- **Billing plans are an option** — `billing` 1.1.0 takes `plans`, so changing what you sell means editing `stack.config.ts` instead of the module's source. The default is exactly the plans of 1.0, and a plan can name its Stripe price with `stripePriceId`.
- **A plain title for every module and stack** — a new optional `title` in `module.json` and in stack files ("Billing & plans", "SaaS starter"). `registry build` puts it in the index and the payload, `list` shows it beside the name, and `pack` requires it for a module being published.
- **The route table** — `ctx.describeRoutes()` returns every route registered so far across all modules: owning module, method, full path, `auth`, `permission` and, for contract routes, the zod schemas of `params`, `query`, `body` and `response`.
- **An atomic counter on the cache** — `cache.increment(key, { by, ttlSeconds })` adds to an integer and returns the new value; `ttlSeconds` starts a fixed window when the call creates the key. `cache-memory` and `cache-redis` 1.1.0 implement it (one Lua script on Redis, atomic across replicas).
- **`api-docs`** — documents your API from the routes that are registered: an OpenAPI 3.1 document at `GET /api/api-docs/openapi.json` and a reference page at `/api-docs` with every module's routes, what each needs (sign-in, permission) and its parameters, body and response. In production it is for signed-in people by default; `access` can also be `public` or `permission` (`api-docs:read`).
- **`rate-limit`** — request limits for the whole API, counted in the shared cache so they hold across replicas: 300 requests per minute per address by default, a `429` with `Retry-After` and `RateLimit-*` headers, per-path rules, and counting by signed-in user. It needs a cache with the atomic `increment` (`cache-memory` or `cache-redis` 1.1.0).
- **`security`** — security headers on every API response (a strict default `Content-Security-Policy`, `X-Content-Type-Options`, `Referrer-Policy`, `Strict-Transport-Security` over HTTPS only), CORS for the origins you list (off by default; a wildcard with credentials is refused at boot) and a request body size limit.
- **`metrics`** — Prometheus metrics at `GET /api/metrics/prometheus` for the api, worker and realtime processes: requests by route pattern, in-flight requests, jobs processed, failed and timed by job name, and Node.js runtime numbers. Protected by a generated bearer token. The chart can render the `ServiceMonitor` and `PodMonitor` for it.
- **`tracing`** — OpenTelemetry server spans for every API request, named after the route pattern, with the module, the organization and optionally the user; the project chooses the SDK and where spans go. A 5xx records the real exception behind the generic response.
- **`uploads`** — signed-in people upload, list, download and delete files on the project's file storage, with per-owner quotas, type and size limits, content sniffing, ownership by organization or user, a sweep for unfinished uploads and a `/files` page.
- **Kit additions for them** — `ctx.middleware(fn, { first: true })` runs before every other middleware, whichever module registers it; `ctx.providerOf(capability)`; `ctx.production`; `moduleTitle` on the route table; `ctx.onJob({ started, finished, failed })` to observe every job handler; and `req.stackError`, the real error behind a generic 500, readable by middleware listening on the response and never sent to the client.
- **Files can be removed and downloaded under their own name** — `storage.delete(key)` (idempotent) and `signedUrl(key, seconds, { downloadName })` on the storage capability, implemented by `storage-local` and `storage-s3` 1.1.0. Both are optional in the type, so a storage provider written for 1.0 still compiles.
- **`doctor --replicas` knows about `rate-limit`** — it reports a limiter counting in `cache-memory` (each replica counts separately) and a missing `TRUST_PROXY` (every caller shares the ingress address), with the fix.
- **Chart support for scraping** — `podAnnotations` for every unit, and, when `metrics` is installed, `metrics.serviceMonitor.enabled` and `metrics.podMonitor.enabled` values that render the Prometheus Operator objects.
- **Starters** — `security` is in both `api` and `saas`, and `rate-limit` is in `saas`. The registry builds to 22 modules and 2 stacks.

### Changed

- **The CLI reads registries tolerantly** — module manifests (in payloads and in `modules/*/module.json`), stack files, the index and payload envelopes now ignore keys they do not know, and so does the kit when it loads a module at boot; known keys are still validated. `pack` and `registry build` stay strict, so a mistyped key is caught where it is written. A registry can add fields without breaking a CLI that is already installed.
- **A version this kit can run is chosen, not blindly `latest`** — `create`, `add`, a stack's members, a provider added for a required capability and `update` pick the highest version whose `stacks` range the running `@morojs/stacks` satisfies, and say in one line which newer version was left alone and how to upgrade. The registry index gains `kitRanges` (version to kit range) beside `versions` and `latest`, which are unchanged. `update` lists such a version as needing a newer kit, `list` shows the version this kit installs and marks a newer one, and a version asked for by name that this kit cannot run is refused before anything is written.
- **The OpenAPI section of the contract spec is corrected** — it claimed that the kit registers routes with MoroJS's documentation generator and that `app.getOpenAPISpec()` describes every module. It never did. The spec now describes the route table; the API documentation module that turns it into OpenAPI is documented with that module.
- **US spelling in everything people read** — the generated app, the module messages and manifests, the error messages of the kit and the spec say "organization", "color", "canceled" and "authorization" instead of the British forms. Message keys, API routes, table and column names, events and permissions are unchanged. The one address that changes is the organization settings page: `/settings/organization` (it was `/settings/organisation`), and the old address redirects to it.
- **Every module and provider is republished** with its title (1.0.1); `tenancy` (the new settings address), `billing`, `cache-memory`, `cache-redis`, `queue-db` (jobs report `maxAttempts`), `storage-local` and `storage-s3` are 1.1.0 and need `@morojs/stacks` 1.1.0.

### Upgrade notes

- Nothing is required. A project created with 1.0 keeps working: it has no `stack.config.ts` and calls `createStack` without `config`, so every module runs on its defaults.
- To start using options, run `morojs-stacks gen`, add `apps/api/src/stack.config.ts` and pass `config` to `createStack` in `api.ts`, `worker.ts` and `realtime.ts`; the steps are in docs/spec/kit.md.
- `@morojs/stacks` 1.0.0 and 1.0.1 cannot read the registry once it carries 1.1.0 data: they reject the new `title` key in manifests and stack files and always take `latest`. Upgrading the package (`npm install @morojs/stacks@latest`, or `pnpm add @morojs/stacks@latest`) fixes it, and from 1.1.0 on an installed CLI keeps working whatever a later registry contains.
- A cache provider written for 1.0 has no `increment`; modules that need it check for it and say so at boot.
- Texts that a test or a script selects by wording changed spelling (for example the button "Create organization"); update those selectors. Bookmarks to `/settings/organisation` keep working.
- If you edited `server/plans.ts` in `billing`, it keeps working as the default; `billing`'s `UPGRADE.md` shows how to move the plans into `stack.config.ts`.

## v1.0.1 - 2026-12-14

### Fixed

- **`dev` shows what your modules log** — in 1.0.0 the quieter output of `dev` also hid every INFO line from installed modules and from the kit, because they print through the framework logger as `Moro:<module>`. The console mail provider prints each message there, so verification, password-reset and invite links did not appear in the terminal unless `dev --verbose` was used. Lines from installed modules and the kit are shown again; the framework's own start-up lines stay hidden.

## v1.0.0 - 2026-12-13

First release.

### Added

- **The `morojs-stacks` CLI** — `create`, `add`, `remove`, `gen`, `dev`, `migrate`, `build`, `test`, `status`, `diff`, `update`, `doctor`, `list`, `pack`, `deploy images` and `registry build`. `create` scaffolds a project and installs its database provider, default providers and modules; `dev` runs the api, worker and web app with their backing services.
- **The kit** (`@morojs/stacks/kit`) — the runtime that loads modules on MoroJS: a typed API contract per module, dialect-neutral table definitions, jobs, and the queue, mail, cache, pubsub and file-storage slots.
- **The web shell** (`@morojs/stacks/web`, `@morojs/stacks/web/react`) — navigation, settings, slots and pages for the Next.js app, with React bindings.
- **shadcn/ui in every project** — `packages/ui` (`@stack/ui`) is a real shadcn/ui package on Tailwind CSS 4: the `base-nova` style with the `neutral` base colour, `lucide-react` icons, `sonner` toasts and dark mode through `next-themes`, with a `components.json` in both `packages/ui` and `apps/web`. `npx shadcn@latest add <component>` run in `apps/web` writes the component into `packages/ui`, and it is imported as `@stack/ui/components/<component>`. Stacks' own components (`PageHeader`, `EmptyState`, `FormField`, `Notice`, `StatusBadge`, `UserAvatar`, `Icon`) sit beside the shadcn ones. Generated module `web` packages also get `lucide-react`.
- **Modules and providers** — `auth`, `tenancy`, `billing` and `realtime` modules; database, queue, mail, cache, pubsub and storage providers; and the `api` and `saas` stacks. The registry builds to 16 modules and 2 stacks.
- **PostgreSQL, MySQL and SQLite** — all through Drizzle; the Drizzle code (`@morojs/stacks/codegen`) is generated for the dialect the project chooses.
- **Deploy output** — Compose for local services and Helm for Kubernetes, with api, web, worker and migrate as separate units, and `deploy images` to build them.
