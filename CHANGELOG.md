# Changelog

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
