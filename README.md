# @morojs/stacks

Stacks is a full-stack layer on top of the [MoroJS](https://morojs.com) API framework. It gives a project a standard layout, an API on MoroJS (`apps/api`), a web app on Next.js (`apps/web`), and portable modules that each carry their own API routes, database tables and UI. You install a module with one command, and its source lands in your repository where you own it.

MoroJS itself stays the unopinionated framework for custom builds; Stacks is the opinionated layer for projects that want the standard layout.

What a project gets:

- **Modules.** A folder under `modules/<name>/` with a `module.json`, a typed API contract, server code, tables and web pages. Auth, tenancy, billing and realtime ship with the package.
- **Providers.** Modules that fill one slot (database, queue, mail, cache, pubsub, file storage). Swapping one for another does not change the modules that use the slot.
- **Stacks.** Saved selections of a database, providers and modules, such as `saas`.
- **A choice of database.** PostgreSQL, MySQL, or SQLite through libSQL, all through Drizzle. Table definitions are dialect-neutral and the Drizzle code is generated for the dialect you pick.
- **Deploy output.** Compose for local services and Helm for Kubernetes, with api, web, worker and migrate as separate units that scale on their own.

## Requirements

- Node.js 20 or later
- `@morojs/moro` 1.7.0 or later (peer dependency of the package)
- `react` 18 or later (optional peer dependency, used by the web shell)
- pnpm or npm
- Docker, for `dev` on PostgreSQL or MySQL (backing services) and for `deploy images`; a SQLite project needs neither

## Quick start

```bash
npx @morojs/stacks create my-app --database postgres --stack saas --pm pnpm
cd my-app
npm run dev
```

`create` scaffolds the project, installs the database provider, the default providers and the selected modules, installs dependencies and runs `gen`. Run without flags in a terminal, it asks for the database, the stack and the package manager.

`dev` (also `morojs-stacks dev`) regenerates derived files, starts the backing services with `docker compose -f deploy/compose.yaml up -d --wait`, generates and applies a migration if the tables changed, then runs the api (port 3000), worker (health port 3001) and web app (port 3100) with each log line prefixed by the unit name. A port that is already in use is replaced by the next free one for that run, and `dev` says so. When all three answer their health checks it prints `Ready` with the web, api and worker URLs. The framework's start-up log lines are hidden; `--verbose` shows them. On Ctrl-C it stops those three processes; the backing services keep running until `morojs-stacks dev --down`. A SQLite project needs no database server.

Other `create` forms:

```bash
morojs-stacks create my-app --database mysql --modules auth,tenancy
morojs-stacks create my-app --database sqlite --stack api
```

`create` flags: `--database postgres|mysql|sqlite`, `--stack <name>`, `--modules a,b` (names, URLs or paths), `--pm pnpm|npm`, `--registry <url|path|bundled>`, `--no-install`, and `--link`, `--link-moro <dir>`, `--link-client <dir>` for developing Stacks itself against local checkouts.

## Project layout

```
my-app/
├─ apps/
│  ├─ api/            MoroJS: src/api.ts, src/worker.ts, src/migrate.ts, src/realtime.ts, src/roles.ts, src/stack.config.ts, drizzle/
│  └─ web/            Next.js app (app/, src/, messages/)
├─ modules/
│  └─ <name>/
│     ├─ module.json  the manifest
│     ├─ contract/    zod schemas and the route table, shared by server and web
│     ├─ server/      module definition, tables.ts, routes, jobs, tests
│     └─ web/         register.ts, pages, messages
├─ packages/
│  ├─ db/             generated: the @stack/db package
│  └─ ui/             shadcn/ui components (Tailwind 4), owned by the project
├─ deploy/            generated compose.yaml and helm/, plus your values.yaml
├─ moro.stack.json    what the project chose (database, providers, modules, registries)
├─ moro.lock.json     what was installed, with file hashes
└─ .env  .env.example
```

`apps/api` and `apps/web` are host apps and hold no feature code. Everything under `modules/` is plain source that you can edit; `status` and `diff` show how it differs from the installed version. Derived files (`packages/db`, `modules.gen.ts`, web route stubs, `deploy/compose.yaml`, `deploy/helm`, `.env.example`) come from `gen` and are not edited by hand. `deploy/values.yaml` is yours; `gen` never overwrites it. So are `apps/api/src/roles.ts` (who holds which permission) and `apps/api/src/stack.config.ts` (each module's options, such as billing's plans: see [docs/spec/kit.md](docs/spec/kit.md)).

See [docs/spec/cli.md](docs/spec/cli.md) for what `gen` writes and [docs/spec/lockfile-and-registry.md](docs/spec/lockfile-and-registry.md) for the two project files.

## What ships

Modules (the title is what `list` shows next to the name):

| Module | Title | Provides | Requires | Databases |
|---|---|---|---|---|
| `auth` | Sign-in | `identity`: email and password sign-in, social providers, sessions and bearer tokens through Better Auth | `db` | postgres, mysql, sqlite |
| `tenancy` | Organizations & teams | `tenant`: organizations, memberships and invites | `db`, `identity` | postgres, mysql, sqlite |
| `billing` | Billing & plans | `entitlements`: plans, subscriptions and invoices, with a mock mode and Stripe; the plans are an option | `db`, `identity` | postgres, mysql, sqlite |
| `realtime` | Realtime (WebSockets) | `realtime`: pushes events to browsers over WebSockets, by room | `db`, `identity` | any (it has no tables) |
| `api-docs` | API docs | an OpenAPI 3.1 document and a reference page at `/api-docs`, generated from the registered routes | `identity` (optional) | any (it has no tables) |
| `rate-limit` | Rate limiting | request limits for the whole API, counted in the shared cache | `cache` | any (it has no tables) |
| `security` | Security headers & CORS | security headers on every API response, CORS and a body size limit | none | any (it has no tables) |
| `metrics` | Metrics (Prometheus) | Prometheus metrics at `/api/metrics/prometheus` for the api, worker and realtime processes, including jobs | none | any (it has no tables) |
| `tracing` | Tracing (OpenTelemetry) | OpenTelemetry server spans for every API request | none (needs `@opentelemetry/api`) | any (it has no tables) |
| `uploads` | File uploads | signed-in people upload, list, download and delete files, with limits and a `/files` page | `db`, `identity`, `storage` | postgres, mysql, sqlite |

Providers:

| Provider | Title | Slot | Notes |
|---|---|---|---|
| `db-postgres` | PostgreSQL | db | PostgreSQL through Drizzle |
| `db-mysql` | MySQL | db | MySQL 8 through Drizzle |
| `db-sqlite` | SQLite | db | SQLite through Drizzle and libSQL, in a local file; for local development and single-replica deployments |
| `queue-db` | Background jobs | queue | background jobs in the project database, claimed with SKIP LOCKED |
| `mail-console` | Email: print to terminal | mailer | prints each message to the log; not for production |
| `mail-smtp` | Email: SMTP | mailer | any SMTP server, through nodemailer |
| `mail-resend` | Email: Resend | mailer | the Resend HTTP API |
| `cache-memory` | Cache: in memory | cache | in-process, with an atomic `increment`; correct for a single replica only |
| `cache-redis` | Cache: Redis | cache | shared by every replica, on Redis |
| `pubsub-redis` | Realtime scaling: Redis | pubsub | messages between replicas and processes on Redis publish/subscribe; delivery is at most once |
| `storage-local` | File storage: local disk | storage | files on the local disk, with expiring signed download links, `delete` and download names; correct for a single replica only |
| `storage-s3` | File storage: S3 | storage | files in any S3-compatible service (AWS S3, Cloudflare R2, MinIO), with `delete` and download names, shared by every replica |

Stacks:

| Stack | Title | Contents |
|---|---|---|
| `api` | API starter | a typed API with background jobs, security headers and a web shell; no sign-in (`security`; providers: `queue-db`) |
| `saas` | SaaS starter | `auth`, `tenancy`, `billing`, `security`, `rate-limit`; providers `queue-db`, `mail-console`, `cache-memory` |

`create` always adds the database provider for the chosen dialect and `queue-db`. If a module requires a capability that nothing provides, `add` installs the single registry module that provides it, or fails when there are several candidates or none. The capabilities and how modules use them are in [docs/spec/capabilities.md](docs/spec/capabilities.md), and every module with its title in [docs/spec/modules.md](docs/spec/modules.md).

## Registries

Modules, providers and stacks are resolved from the registries listed in `moro.stack.json`. The default registry address in the CLI is `https://morojs.com/r`. `--registry bundled` uses the module sources shipped inside this package, and `--registry <path>` uses a registry folder on disk. `morojs-stacks list` shows what the configured registries offer. The file format is in [docs/spec/lockfile-and-registry.md](docs/spec/lockfile-and-registry.md).

## Adding, removing and moving modules

```bash
morojs-stacks add tenancy billing        # from a registry, by name
morojs-stacks add tenancy@1.0.0          # a specific version
morojs-stacks add ./other-project/modules/notes   # from a folder, including one in another project
morojs-stacks remove billing
morojs-stacks status                     # files changed, added or deleted since install
morojs-stacks diff tenancy               # your changes against the installed version
morojs-stacks update tenancy --dry-run   # print the plan, write nothing
morojs-stacks update tenancy             # move to the latest version, keeping your edits
```

`add` checks the module's kit range, that the module supports the project's database, and that no capability ends up with two providers, before it writes anything. It then copies the module into `modules/<name>/`, appends new env keys to `.env` (generating secrets, never changing an existing key), updates `moro.stack.json` and `moro.lock.json`, installs dependencies and runs `gen`. `remove` refuses when another installed module needs a capability only that module provides.

To move a module to another project, run `add <path-to-modules/name>` there. Because a module is plain source with a manifest, it brings its tables, API and UI with it. Pass `--force` to replace an installed module.

To publish your own, `morojs-stacks pack <module folder> --out <registry folder>` checks the module and adds it to a registry folder, and `morojs-stacks registry build --out <dir> --from <dir>` builds a static registry from a folder of modules.

## Commands

| Command | Does |
|---|---|
| `create <name>` | scaffold a project, install modules, run `gen` |
| `add <module...> [--replace]` | install modules, then `gen`; `--replace` swaps an installed provider for a new one of the same capability |
| `remove <module...>` | uninstall modules, then `gen` |
| `gen [--check]` | regenerate derived files; `--check` writes nothing and fails if any would change |
| `dev [--no-services \| --down] [--verbose]` | run services, migrate, api, worker and web |
| `migrate [--check]` | generate a migration if the tables changed, then apply it |
| `status [module]` | files changed, added or deleted since install |
| `diff <module>` | local changes against the installed version |
| `build` | bundle the api's entry files for the server image (run by the api's `build` script) |
| `test [module]` | run the api's and the installed modules' tests on the test database |
| `pack <module folder>` | check a module and add it to a registry folder |
| `update [module]` | move an installed module to a newer version, keeping your edits |
| `doctor [--replicas]` | check the project; `--replicas` adds the scale checks |
| `list` | modules and stacks in the configured registries: name, plain title, kind and the version this kit would install, with a note on a newer version that needs a newer kit |
| `deploy images` | build the server and web images with Docker |
| `registry build` | build a static registry from a folder of modules |

Global options: `--cwd <dir>`, `-h`/`--help` (also after a command), `-v`/`--version`. The generated root `package.json` has `dev`, `gen`, `migrate`, `doctor`, `build`, `typecheck` and `test` scripts. Full reference: [docs/spec/cli.md](docs/spec/cli.md).

## Databases

Choose one when you create the project: `postgres`, `mysql` or `sqlite`. The choice is stored in `moro.stack.json` and decides which database provider is installed. Modules declare their tables once, in a dialect-neutral form in `server/tables.ts`; `gen` writes the Drizzle schema for your dialect into `packages/db`, and `migrate` generates and applies migrations into `apps/api/drizzle`. A module lists in its manifest the dialects it is tested on, and `add` refuses one that does not support yours. Two rules keep a module update safe on every project: a column added to an existing table must be nullable or have a default, and a renamed column or table says so in its definition (`renamedFrom`), so `migrate` renames it in place.

SQLite uses libSQL with a local file: one writer, one file. It suits development and single-machine use. See [docs/spec/tables.md](docs/spec/tables.md).

## Deploying

`gen` writes `deploy/compose.yaml` (the backing services from the installed providers) and `deploy/helm/` (a chart). A project is one repository and several separately deployed units:

| Unit | Image | Runs | Scales on |
|---|---|---|---|
| api | server | `node dist/api.js` | request load |
| web | web | `node server.js` (Next standalone) | request load, independently of api |
| worker | server | `node dist/worker.js` | a replica count in values |
| realtime (optional) | server | `node dist/realtime.js` | open connections |
| migrate | server | `node dist/migrate.js`, a Job | runs once per release |

The api never serves the web app and the web app never touches the database. Both are reached on one origin: the ingress sends `/api/*` to the api and everything else to the web app, so cookies need no cross-site setup and there is no CORS. For server rendering, the web app calls the api at `API_INTERNAL_URL`. Behind an ingress, set `TRUST_PROXY` on the api (a number of proxy hops, or a list of addresses) so it sees the real client address.

Build the two images (the server image holds `apps/api` and the server and contract halves of every module; the web image holds `apps/web` and the web and contract halves):

```bash
morojs-stacks deploy images --tag 1.0.0 --registry ghcr.io/acme --push
```

Images are named `<project>-server` and `<project>-web`. `deploy images` needs Docker and at least one generated migration in `apps/api/drizzle` (run `morojs-stacks migrate` first and commit the result), because the migrate Job applies that folder.

Then install the chart with your settings from `deploy/values.yaml` (image repositories and tags, `host`, replica counts, secrets):

```bash
helm upgrade --install my-app deploy/helm -f deploy/values.yaml
```

The migrate Job runs before the new api and web pods start. Schema changes follow expand, then contract, so old and new pods can run against the same schema during a rollout. Run `morojs-stacks doctor --replicas` before scaling past one replica. Details: [docs/spec/deploy-units.md](docs/spec/deploy-units.md).

## Writing a module

Create `modules/<name>/` with a `module.json` and the halves you need (`contract/`, `server/`, `web/`); a provider usually has only `server/`. A module's name fixes what it owns: tables are `<name>_...`, routes are under `/api/<name>`, events and jobs are `<name>.<thing>`, env keys are `<NAME>_...`. Server code default-exports `defineModule` from `@morojs/stacks/kit`; web code default-exports `defineWebModule` from `@morojs/stacks/web`. Modules name capabilities, never each other or a provider.

- [docs/spec/module-manifest.md](docs/spec/module-manifest.md): folder layout, `module.json` fields, naming rules, versioning
- [docs/spec/kit.md](docs/spec/kit.md): the runtime that loads modules into a MoroJS process
- [docs/spec/tables.md](docs/spec/tables.md): dialect-neutral table definitions
- [docs/spec/contract.md](docs/spec/contract.md): the API contract and typed client
- [docs/spec/capabilities.md](docs/spec/capabilities.md): capabilities, identity and authorization
- [docs/spec/events-and-jobs.md](docs/spec/events-and-jobs.md): jobs, queues, events and scheduled jobs
- [docs/spec/web-shell.md](docs/spec/web-shell.md): navigation, settings, slots and pages
- [docs/spec/realtime.md](docs/spec/realtime.md): publishing to browsers

Package exports: `@morojs/stacks/kit` (runtime), `@morojs/stacks/codegen` (Drizzle generator), `@morojs/stacks/cli` (the CLI functions), `@morojs/stacks/web` and `@morojs/stacks/web/react` (web shell runtime and React bindings). Run `morojs-stacks pack <folder>` to check a module before you share it.

## Limits

- SQLite projects run one replica, and the api and worker cannot be separate pods sharing one file. No Helm chart is generated for them and `deploy images` refuses them.
- `cache-memory` is correct for a single replica only; use `cache-redis` with more than one.
- `storage-local` is for development and single-machine installs: it is correct for a single replica only, and the generated chart mounts no volume for it. Deploy with `storage-s3`.
- Realtime across replicas needs a pubsub provider (`pubsub-redis`). Without one, a message reaches only the sockets on the pod that published it. Delivery is at most once, and a message is JSON of at most 64 KB.
- `mail-console` prints messages to the log and is not for production.
- Without a queue provider the kit uses an in-memory queue, in development only: it loses jobs on exit, and the kit refuses to start with it when `NODE_ENV` is `production`. `create` always installs `queue-db`.
- Removing a module takes two releases: the first stops loading it, the second applies the drop migration.
- A failed migrate Job stops the rollout and is not retried automatically, because MySQL does not roll back schema changes.
- Authorization is enforced by the api on every request; hiding a nav item in the web app is presentation only.

## License

MIT

## Releasing

Three commands, the same as `@morojs/cli`:

```bash
npm run prepare-release      # validate: clean, npm ci, typecheck, lint, unit tests, build, CLI and registry smoke test, npm audit, pack dry-run
npm run publish-release      # commit what is staged, tag vX.Y.Z, push the branch and tag, open a GitHub Release
npm run release              # both, in order
```

`prepare-release` changes neither the version nor git. To release: bump `version` in `package.json`, add its entry to `CHANGELOG.md`, run `npm run prepare-release`, stage the changes with `git add -A`, preview with `npm run publish-release -- --dry-run`, then run `npm run publish-release`. The script refuses to run off `main`, with nothing staged, behind the remote, or when the tag already exists; `--no-release` pushes the tag without creating the GitHub Release. It needs the `gh` CLI to create the release.

Publishing a GitHub Release starts `.github/workflows/publish.yml`. Its first job installs without scripts, checks the tag against `package.json`, builds, tests and packs once. Its second job has no checkout, verifies the tarball's SHA-256 and publishes it to npm with provenance. `.github/workflows/ci.yml` runs on every push and pull request to `main`: typecheck, lint, unit tests, build and a registry build on Node 20, 22 and 24, and the database integration suites on PostgreSQL 17 and MySQL 8.4. The `cli-project`, `web-*`, `saas-e2e`, `k3s` and module-harness suites use sibling checkouts of `@morojs/moro` and `@morojs/client` and run locally only.

One-time setup outside this repository:

1. Create the GitHub repository `Moro-JS/stacks` (it must match `repository.url` in `package.json`), add it as `origin` and push `main`.
2. In the repository settings, create an environment named `npm-publish` (add required reviewers or tag rules if you want a gate on each release).
3. On npmjs.com, configure a trusted publisher for `@morojs/stacks`: GitHub Actions, organization `Moro-JS`, repository `stacks`, workflow filename `publish.yml`, environment `npm-publish`, with `npm publish` allowed.

npm's documentation describes the trusted publisher form as part of the package's settings page and does not say whether it can be filled in before the package's first version exists. This has not been confirmed. If the form is not available for an unpublished package, publish 1.0.0 once by hand from a machine logged in to npm (`npm run prepare-release`, then `npm publish --access public`; `publishConfig.access` is already `public`), then do step 3 and make every later release through the workflow. npm also expires a new trusted publisher configuration that has no successful publish within two days, so do step 3 shortly before the first release.
