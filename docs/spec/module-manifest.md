# Modules and `module.json`

## Folder layout

```
modules/<name>/
├─ module.json        the manifest
├─ UPGRADE.md         optional: what a developer must do when moving to a version
├─ contract/          package @modules/<name>-contract
│  ├─ package.json
│  └─ index.ts        zod schemas and the route table
├─ server/            package @modules/<name>-server
│  ├─ package.json
│  ├─ index.ts        default export: the module definition
│  ├─ tables.ts       table definitions (see tables.md)
│  ├─ …               services, routes, jobs, subscribers
│  └─ tests/
└─ web/               package @modules/<name>-web
   ├─ package.json
   ├─ register.ts     nav, settings panels, slot fills, message catalogs
   ├─ pages/          page components the host app re-exports
   ├─ messages/en.json
   └─ tests/
```

Only `module.json` is required. `UPGRADE.md` has one heading per version (`## 2.0.0`); `update` points the developer at the sections for the versions it crossed. A provider usually has only `server/`. A module with no UI has no `web/`.

A module is three small workspace packages, not one. Each declares only what it needs:

| Package | May depend on | Installed into |
|---|---|---|
| `@modules/<name>-contract` | `zod`, `@morojs/client` | both images |
| `@modules/<name>-server` | its contract, the kit, `@stack/db`, `@morojs/moro`, `zod` (for its options schema), server libraries | the server image |
| `@modules/<name>-web` | its contract, `packages/ui` (`@stack/ui/components/...`), the shell runtime, the typed client, `lucide-react`, UI libraries | the web image |

Two reasons, both found by running a real pnpm workspace:

- Under pnpm a module's code can only import what its own `package.json` declares, so a module with no dependencies cannot resolve `better-auth` or `@stack/db`.
- One package listing everything would install server libraries (database drivers, Better Auth) when building the web image, and UI libraries when building the server image.

The split also makes the import boundaries physical. `web/` cannot import `server/` because it is not a dependency and does not resolve. The remaining rules are checked by lint and the publishing gate:

- `contract/` imports nothing from `server/` or `web/`, and must be safe to bundle into a browser
- a module never imports another module's server or web package; it may import another module's contract package when it lists that module's capability in `requires` or `optional`

The three `package.json` files are written by the CLI from the manifest's `dependencies`, so the manifest stays the single source. A `-web` package always gets `@stack/ui`, the shell runtime, the typed client, `lucide-react`, `next` and `react` without listing them; the UI library behind a shadcn component (Base UI, `class-variance-authority`, `sonner`) belongs to `@stack/ui`, not to the module, and a module that imports a package of its own lists it under `dependencies.web`. `apps/api` depends on every installed `-server` package and `apps/web` on every `-web` package.

A few libraries are loaded by MoroJS itself on a module's behalf, resolved from the api's working directory (`better-auth` is one). The manifest lists those under `dependencies.host`, and `add` puts them in `apps/api/package.json` as well.

## Manifest fields

| Field | Required | Meaning |
|---|---|---|
| `name` | yes | kebab-case, unique in a project |
| `version` | yes | semver |
| `kind` | yes | `feature` or `provider` |
| `slot` | providers | the capability this provider fills, e.g. `db`, `queue`, `mailer` |
| `title` | to publish | a plain-language name for people, one line of at most 40 characters (`name` stays the id): "Billing & plans" for `billing`. Optional in the schema so a 1.0 module still loads; `pack` requires it. `registry build` puts it in the index entry and the payload, and `list` shows it |
| `description` | yes | one line |
| `stacks` | yes | semver range of the kit this module works with |
| `provides` | no | capabilities this module supplies |
| `requires` | no | capabilities that must be present; boot fails with a clear message otherwise |
| `optional` | no | capabilities used when present |
| `databases` | when it has tables | dialects the module is tested on: `postgres`, `mysql`, `sqlite` |
| `env` | no | keys the module reads; each has optional `default`, `description`, `secret`, `generate`, `required` |
| `permissions` | no | permission names the module checks, as `<resource>:<action>`, about one organization's or user's own data |
| `platformPermissions` | no | permissions about the whole installation; only a platform role can hold them |
| `defaultRoles` | no | suggested grants, role name to permission list, collected by `gen` so a fresh install is usable |
| `dependencies` | no | `contract`, `server`, `web` and `host` maps of npm package to version range |
| `server` | no | `entry`, `tables`, and `runs`: which processes load it (`api`, `worker`, `realtime`) |
| `web` | no | per front end; `next` has `register` and `routes` (URL path to page file) |
| `services` | providers | backing services for generated compose and Helm files: image, port, env, health check, and the env var the connection string is published under |
| `publisher` | yes | who published it |
| `license` | yes | SPDX identifier |

`env` entries with `generate: true` get a random value written to `.env` at install. Entries with `secret: true` are placed in a Kubernetes Secret instead of a ConfigMap.

## Example: a feature module

```json
{
  "name": "tenancy",
  "version": "1.0.0",
  "kind": "feature",
  "description": "Organizations, memberships and invites.",
  "stacks": "^1.0.0",
  "provides": ["tenant"],
  "requires": ["db", "identity", "events"],
  "optional": ["mailer"],
  "databases": ["postgres", "mysql"],
  "env": {
    "TENANCY_INVITE_TTL_HOURS": { "default": "72", "description": "How long an invite link stays valid" }
  },
  "permissions": ["org:read", "org:manage", "org:invite"],
  "dependencies": { "contract": {}, "server": {}, "web": {}, "host": {} },
  "server": { "entry": "./server/index.ts", "tables": "./server/tables.ts", "runs": ["api", "worker"] },
  "web": {
    "next": {
      "register": "./web/register.ts",
      "routes": { "/orgs": "./web/pages/orgs.tsx", "/orgs/[id]/settings": "./web/pages/org-settings.tsx" }
    }
  },
  "publisher": "morojs",
  "license": "MIT"
}
```

## Example: a provider

```json
{
  "name": "db-postgres",
  "version": "1.0.0",
  "kind": "provider",
  "slot": "db",
  "description": "PostgreSQL through Drizzle.",
  "stacks": "^1.0.0",
  "provides": ["db"],
  "env": { "DATABASE_URL": { "required": true, "secret": true } },
  "dependencies": { "server": { "pg": "^8.23.1", "drizzle-orm": "^0.45.4" } },
  "server": { "entry": "./server/index.ts", "runs": ["api", "worker", "realtime"] },
  "services": {
    "postgres": {
      "image": "postgres:17",
      "port": 5432,
      "env": { "POSTGRES_USER": "app", "POSTGRES_PASSWORD": "app", "POSTGRES_DB": "app" },
      "healthcheck": "pg_isready -U app -d app",
      "publishes": { "DATABASE_URL": "postgres://app:app@{host}:{port}/app" }
    }
  },
  "publisher": "morojs",
  "license": "MIT"
}
```

## Naming rules

A module's name fixes everything it owns, so two modules can never collide:

| Thing | Rule | Example for `tenancy` |
|---|---|---|
| Database tables | `<name>_…` with `-` as `_` | `tenancy_orgs` |
| API routes | under `/api/<name>` | `/api/tenancy/orgs` |
| Events | `<name>.<event>` | `tenancy.org.created` |
| Jobs and queues | `<name>.<job>` | `tenancy.expire-invites` |
| Env keys | `<NAME>_…` | `TENANCY_INVITE_TTL_HOURS` |
| Permissions | `<resource>:<action>`, listed in the manifest | `org:invite` |
| Message keys | `<name>.<key>` | `tenancy.invite.sent` |

Env keys published by providers (`DATABASE_URL`, `REDIS_URL`) and by the kit (`APP_URL`) are the only shared ones.

## The server entry

`server/index.ts` default-exports a module definition. Its `setup` runs once per process, after every capability it requires is ready:

```ts
import { defineModule } from '@morojs/stacks/kit';
import manifest from '../module.json' with { type: 'json' };
import { contract } from '../contract/index.js';

export default defineModule({
  manifest,
  setup(ctx) {
    ctx.provide('tenant', createTenantCapability(ctx));
    ctx.middleware(resolveOrg(ctx));                    // app-wide, api process only
    ctx.routes(contract, handlers(ctx));                // mounted under /api/tenancy
    ctx.on('auth.user.created', createPersonalOrg(ctx)); // worker process only
    ctx.job('tenancy.expire-invites', { every: '1h' }, expireInvites(ctx));
  },
});
```

The kit decides what to register from the process it is running in: routes and middleware in `api`, subscribers and jobs in `worker`.

A module whose everyday settings should be the app's to change, not an edit to the module's source, declares them with `options`, a zod schema: `defineModule({ manifest, options: z.object({ … }).prefault({}), setup })`. `ctx.options` is the parsed result, typed from the schema, and the app sets it in `apps/api/src/stack.config.ts` (see kit.md). A module that uses a kit feature newer than 1.0 (`options`, `ctx.describeRoutes`, `cache.increment`) declares `"stacks": "^1.1.0"`.

## Versioning

- Patch: no change to tables, contract, env, permissions or capabilities.
- Minor: additive only (new routes, optional fields, nullable columns, new env keys with defaults).
- Major: anything that removes or changes meaning. A major version may ship upgrade scripts for data.

Within a major version the API contract only grows, because the api and web images roll out separately and each must work against the other's previous version.
