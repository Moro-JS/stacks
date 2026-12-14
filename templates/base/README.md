# {{name}}

A MoroJS API, a Next.js web app and installable modules, in one workspace.

## Folders

- `apps/api` runs the API (`src/api.ts`), the background worker (`src/worker.ts`) and the database migrations (`src/migrate.ts`).
- `apps/web` is the Next.js app. It proxies `/api/*` to the API, so the browser sees one origin.
- `packages/ui` holds the shared UI: shadcn/ui components on Tailwind CSS. Add one with `cd apps/web && npx shadcn@latest add <component>`; it is written into `packages/ui/src/components` and imported as `@stack/ui/components/<component>`.
- `packages/db` is the generated database package. `modules/` holds installed modules. Neither is edited by hand.

## Commands

```
morojs-stacks dev        start the services, migrate, run api, worker and web
morojs-stacks gen        regenerate everything derived from the installed modules
morojs-stacks migrate    generate a migration if the tables changed, then apply it
morojs-stacks doctor     check the project
```

Each is also a root script, for example `npm run dev`. `build`, `typecheck` and `test` run the same script in every workspace that has it.

Configuration lives in `.env` at the repository root. Behind a proxy or ingress, set `TRUST_PROXY=1` (the number of proxies in front of it) on the API so it sees the real client address.
