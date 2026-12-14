# The CLI

`morojs-stacks` creates a project, installs and removes modules, and regenerates everything that is derived. It is also reachable through the MoroJS CLI, which delegates to the same functions (`@morojs/stacks/cli`).

## Commands

| Command | Does |
|---|---|
| `create <name>` | scaffolds a project from the base template, applies a selection, installs modules, runs `gen` |
| `add <module…> [--replace]` | installs modules (and offers providers for missing capabilities), then `gen`; `--replace` swaps an installed provider for a new one that provides the same capability |
| `remove <module…>` | uninstalls modules, then `gen` |
| `gen [--check]` | regenerates derived files; `--check` writes nothing and fails if any would change |
| `dev [--no-services \| --down] [--verbose]` | starts backing services, migrates, runs api, worker and web with labeled logs, then prints where each is |
| `migrate [--check]` | generates a migration from the current tables if needed and applies it; `--check` only reports whether one would be generated |
| `status [module]` | lists files changed, added or deleted since install |
| `diff <module>` | shows local changes against the installed version |
| `update [module] [--to <version>] [--dry-run]` | moves an installed module to a newer version, keeping local edits |
| `build` | bundles the api's entry files for the server image |
| `test [module]` | runs the api's tests and every installed module's server tests on the test database |
| `doctor [--replicas]` | checks the project; `--replicas` adds the scale checks |
| `list` | lists modules and stacks in the configured registries: name, plain title, kind and latest version on one line, the description under it |
| `pack <module folder>` | checks a module and adds it to a registry folder |
| `registry build --out <dir> [--from <dir>]` | builds a static registry from a folder of modules (used to publish) |
| `deploy images [--tag <tag>] [--push] [--registry <prefix>]` | builds the server and web images (see deploy-units.md) |

Every command accepts `--cwd <dir>` and `--help`.

### `create`

```
morojs-stacks create my-app --database postgres --stack saas --pm pnpm
morojs-stacks create my-app --database mysql --modules auth,tenancy
```

Flags: `--database postgres|mysql|sqlite` (required unless interactive; SQLite needs no database server), `--stack <name>` or `--modules a,b`, `--pm pnpm|npm` (default: the one that launched the CLI, else npm), `--registry <url|path|bundled>` (`bundled` is the copy of the first-party modules shipped inside the package), `--no-install`, `--link` (use local checkouts of `@morojs/stacks`, `@morojs/moro` and `@morojs/client`, for developing the platform itself; the packed tarballs live in the project's git-ignored `.stacks-link/` folder, so the project can be moved), and `--link-moro <dir>` and `--link-client <dir>` to say where those two checkouts are (or `MORO_LINK_MORO` and `MORO_LINK_CLIENT`).

Run without flags in a terminal, it asks for the database, the stack and the package manager.

It always installs the database provider for the chosen dialect and the default providers (`queue-db`, and others the selection names), then the selected modules in dependency order. It then generates the first migration, so the project can be built into images straight away, writes `.env`, and writes `deploy/values.yaml` (not for SQLite).

## What `gen` writes

Everything here is derived from `moro.stack.json` and the installed modules' manifests and `tables.ts` files. None of it is edited by hand, hashed in the lockfile, or copied with a module. `gen` is deterministic: the same inputs give byte-identical output.

| File | Content |
|---|---|
| `packages/db/**` | the generated `@stack/db` package (see tables.md) |
| `modules/<name>/{contract,server,web}/package.json` | each module package's `package.json`, from the manifest |
| `apps/api/src/modules.gen.ts` | imports every installed server package, exports `modules` and the type `ModuleOptions` (each installed module's name mapped to its options input type; `stack.config.ts` is checked against it) |
| `apps/api/src/roles.gen.ts` | the installed modules' `defaultRoles`, merged, exported as `moduleRoles` |
| `apps/web/src/modules.gen.ts` | imports every installed web package's `register`, exports `modules` |
| `apps/web/src/contracts.gen.ts` | every installed module's contract, for the web app's typed client |
| `apps/web/modules.gen.mjs` | the installed module package names, read by `next.config.mjs` for `transpilePackages` |
| `apps/web/app/(app\|auth\|bare)/(modules)/**/page.tsx` | one-line re-exports of each module's pages, from `web.next.routes`, under the layout each route names |
| `apps/api/package.json`, `apps/web/package.json` | only their dependency entries for module packages and `dependencies.host`; nothing else in the file is touched |
| `deploy/compose.yaml` | backing services from the installed providers' `services` |
| `deploy/helm/**` | the chart (see deploy-units.md); not written for a SQLite project |
| `.env.example` | every declared env key, with defaults and descriptions |

`gen` never writes `.env` (that is `create` and `add`, once, for new keys) or `deploy/values.yaml` (that is `create`, once), and never touches a file that is not in this table. When the page stubs change it also deletes `apps/web/.next/types`, a folder Next.js generates that imports every page and would otherwise fail the typecheck for a removed one; Next.js recreates it.

Workspace dependencies are written as `workspace:*` under pnpm and `*` under npm.

`gen` reads each module's `tables.ts` with its own TypeScript loader and resolves `@morojs/stacks/kit` to the CLI's copy, so it works before dependencies are installed.

## Internal layout (`src/cli`)

```
index.ts               the public API, re-exported as @morojs/stacks/cli
bin.ts                 argument parsing and command dispatch (bin/stacks.js calls it)
project.ts             Project: find the root, load and save moro.stack.json and moro.lock.json, list installed modules
hash.ts                SHA-256 over LF-normalized content; integrity of a payload
registry/source.ts     resolve a module spec to a payload: registry name, name@version, URL, local folder
registry/build.ts      build a static registry from registry/modules, registry/providers, registry/stacks
install.ts             addModules, removeModules: copy files, env keys, secrets, lockfile
resolve.ts             capability resolution for a set of manifests (shared with doctor)
status.ts              file status against the lockfile; unified diff
gen/index.ts           gen(project, { check })
gen/db.ts              loads tables.ts files, calls the Drizzle generator
gen/packages.ts        module package.json files; app dependency entries
gen/modules.ts         the two modules.gen.ts files
gen/web.ts             web route stubs
gen/roles.ts           apps/api/src/roles.gen.ts
gen/compose.ts         deploy/compose.yaml
gen/helm.ts            deploy/helm/**
gen/env.ts             .env.example
create.ts              createProject
dev.ts                 dev
migrate.ts             migrate
migrate-renames.ts     declared renames: the rename migration and its snapshot
migrate-additions.ts   the rule for columns added to existing tables
migrate-sqlite.ts      SQLite: corrects the copy step of a recreated table
doctor.ts              doctor
doctor-replicas.ts     the scale checks
build.ts               build
test.ts                test
deploy.ts              deploy images
pack/                  pack: static checks, contract comparison, the run in a blank project
update.ts, merge.ts    update and its three-way merge
link.ts                --link: packed local checkouts
registries.ts          the bundled registry
```

Core types shared across these files:

```ts
interface StackFile {            // moro.stack.json
  name: string;
  stacks: string;
  packageManager: 'pnpm' | 'npm';
  database: 'postgres' | 'mysql' | 'sqlite';
  providers: Record<string, string>;
  modules: string[];
  registries: Record<string, string>;
}

interface LockFile {             // moro.lock.json
  lockfileVersion: 1;
  modules: Record<string, LockedModule>;
}
interface LockedModule {
  version: string;
  source: { type: 'registry'; registry: string } | { type: 'url'; url: string } | { type: 'path'; path: string };
  integrity: string;
  files: Record<string, string>;   // relative path → "sha256-<base64>"
}

interface ModulePayload {        // what a source resolves to, and what a registry serves
  manifest: Manifest;
  integrity: string;
  files: { path: string; sha256: string; content: string }[];
}

interface InstalledModule {
  name: string;
  dir: string;                   // absolute path to modules/<name>
  manifest: Manifest;
  locked?: LockedModule;
}

interface Project {
  root: string;
  stack: StackFile;
  lock: LockFile;
  modules: InstalledModule[];    // every installed module, providers included
}
```

A payload never contains a module package's `package.json`, generated files, `node_modules`, or test output.

## Base template (`templates/base`)

```
package.json                private; workspaces apps/*, modules/*/*, packages/*; scripts dev, gen, migrate, doctor, build, typecheck, test
tsconfig.base.json
.gitignore  .dockerignore  README.md
apps/api/
  package.json  tsconfig.json  vitest.config.ts  Dockerfile
  src/api.ts  src/worker.ts  src/realtime.ts  src/migrate.ts
  src/roles.ts                 the project's role map, on top of roles.gen.ts
  src/stack.config.ts          the project's settings for installed modules (module options); gen never writes it
  drizzle/                     the migration history
apps/web/
  package.json  tsconfig.json  next.config.mjs  postcss.config.mjs  Dockerfile
  proxy.ts  start.mjs
  app/                         the layouts (app), (auth), (bare); error and not-found pages; health/route.ts
  src/                         the shell: session, typed client, navigation, settings, theme provider
  components.json              shadcn/ui configuration (writes into packages/ui)
  messages/en.json             the project's own text and overrides of module text
packages/ui/                   @stack/ui: the shadcn/ui components every module's UI is built from (components.json, src/components, src/lib, src/styles/globals.css)
```

`create` adds what depends on the answers: `moro.stack.json`, `moro.lock.json`, `.env`, `pnpm-workspace.yaml` (pnpm only), `deploy/values.yaml`, and everything `gen` writes (`packages/db`, the `*.gen.*` files, `deploy/compose.yaml`, `deploy/helm`, `.env.example`).

Root scripts call the CLI (`dev` → `morojs-stacks dev`), so a newcomer runs one command.

The root `package.json` declares the CLI and nothing else. TypeScript and all other tooling are dependencies of the apps that use them. This is a correctness rule, not tidiness: under npm, a root-level package that conflicts with a peer of a library such as `better-auth` makes npm install a separate copy of that library inside each workspace package, and two copies of an auth or database library in one process fail in ways that are hard to trace. A root `typescript` entry was enough to cause it. `doctor` therefore also checks that every `dependencies.host` package, `drizzle-orm` and `@morojs/moro` resolve to one copy from `apps/api` and from each module package.

The same hazard exists under pnpm in another form. pnpm gives a library a separate copy for each distinct set of peer dependencies it sees, and libraries such as `better-auth` list development tools (a test runner, for example) among their optional peers. A tool present in one workspace package and absent, or resolved differently, in another therefore splits the library. So module packages carry no tooling at all: the only development dependencies `gen` writes into them are type definitions, at the ranges the host app uses. Tests for a module's server code are run by `apps/api`, whose test script is `morojs-stacks test`. Bundling follows the same rule: the bundler is a dependency of `@morojs/stacks`, and `apps/api`'s build script is `morojs-stacks build`.

The web app proxies `/api/*` to the api in development (a Next rewrite to `API_INTERNAL_URL`, default `http://localhost:3000`), so the browser sees one origin exactly as it does behind the ingress. `transpilePackages` lists the installed module packages and comes from `modules.gen`.

## `dev`

1. `gen`.
2. `docker compose -f deploy/compose.yaml up -d --wait`.
3. Generate a migration if the tables changed, then apply.
4. Check that the three ports are free: `PORT` (api, default 3000), `HEALTH_PORT` (worker, default 3001) and the port in `APP_URL` (web, default 3100). A port in use is replaced, for this run only, by the next free one, and `dev` says so in one line. The children receive the new values through their environment, which wins over `.env`: `PORT`, `HEALTH_PORT`, `APP_URL` (port replaced when its host is `localhost` or `127.0.0.1`; otherwise it is left alone and only the port `next dev` listens on moves) and `API_INTERNAL_URL` (when it pointed at the local api).
5. Start `api`, `worker` and `web`, restarting api and worker on source changes, with each line of output prefixed by the unit name. The framework's start-up log lines (INFO and DEBUG from the `Moro` logger and its `Moro:*` children) are hidden; request lines, warnings, errors, module and kit logs and everything else show. `--verbose` shows all of it.
6. Wait until `GET /health/ready` answers on the api and the worker and `GET /health` on the web app, then print `Ready in <seconds>` and the web, api and worker URLs. A unit that is not ready after 60 seconds is named in one line, and `dev` keeps running.
7. On Ctrl-C, stop the three processes. Backing services keep running; `dev --down` stops them.

## `migrate`

1. Writes any declared renames (`renamedFrom`, see tables.md) that the migration history has not seen as a migration of their own.
2. Generates a migration for the remaining difference between the tables and the history, if there is one.
3. Refuses a NOT NULL column without a default added to an existing table, and removes everything this run generated.
4. Applies what is pending.

`migrate --check` writes and applies nothing. It reports whether a migration would be generated, including a pending rename, and fails with the same refusal.

Migrations are generated on a developer's machine and committed; the migrate Job in a deployment only applies them.

## `build`

Bundles `apps/api/src/{api,worker,migrate,realtime}.ts` into `apps/api/dist/*.js`, so the server image runs `node dist/api.js` with no TypeScript loader. Workspace packages (`@modules/*`, `@stack/*`) are source and are compiled into the bundle. Published npm packages stay external, and the ones the bundle imports are written with their installed versions to `apps/api/dist/package.json`; the image installs exactly those.

## `test`

Runs `apps/api`'s own tests and `modules/*/server/tests/**/*.test.ts` of every installed module (or of the one module named), with Vitest from `apps/api`.

Tests clear tables, so they never run on the project's database. A SQLite project gets a fresh file, `data/test.db`, on every run. PostgreSQL and MySQL need `TEST_DATABASE_URL`, set in the environment or `.env`, naming a throwaway database; it is refused when it is the same as `DATABASE_URL`. The existing migrations are applied to it before the tests start.

## `pack`

```
morojs-stacks pack <module folder> [--out <registry dir>] [--registry <url|path|bundled>] [--dialect a,b]
                   [--skip-run] [--require-all-dialects] [--keep] [--pm pnpm|npm] [--link …]
```

Checks a module and, when every check passes and `--out` is given, adds that version to a registry folder. Every check runs and every problem is reported with its file and line; nothing stops at the first. The exit code is 0 only when all pass.

1. **Manifest and tables.** The manifest parses (with an unknown key as an error: authoring is strict, reading is not) and has a `title` (one line, at most 40 characters), a description, a publisher and an SPDX `license`; its `stacks` range includes this kit; `databases` is present when the module has tables; every file the manifest names exists; every table passes the generator's rules.
2. **Files.** Text only, at most 256 KB each. No `node_modules`, build output, lockfiles or `.env*` files. No hand-written `package.json` in `contract/`, `server/` or `web/`. No secrets (private key blocks and common token formats); a secret is reported by file name only.
3. **Imports**, from a static scan of `import`, `export … from`, `import()` and `require` with string literals:
   - `contract/` imports only relative files inside `contract/`, `zod` and `@morojs/client`.
   - `web/` never imports a `@modules/*-server` package, `@stack/db`, `drizzle-orm`, `@morojs/moro`, `@morojs/stacks/kit`, a Node built-in (tests excepted) or its own `server/`.
   - `server/` never imports its own `web/`, `react`, `next` or a dialect-specific `drizzle-orm/*-core`.
   - No module imports another module's `-server` or `-web` package. Another module's `-contract` package is allowed when the module declares a capability in `requires` or `optional`, and is reported as a note.
   - Every bare package is declared in `dependencies` for that part, or is one `gen` adds.
   - A relative import that leaves the module folder fails, except under `tests/`, where it is a note: a module's tests may boot a sibling such as `queue-db`, which a project always has.
4. **Configuration.** A `process.env` read in `server/` (outside tests) must name a key declared in the manifest, a kit or host key, `NODE_ENV` or `DATABASE_URL`. Reading `process.env` as a whole fails.
5. **Run**, once per dialect. `--dialect` defaults to the manifest's `databases`. SQLite always runs. PostgreSQL and MySQL run when `PACK_POSTGRES_URL` or `PACK_MYSQL_URL` is set (with `PACK_POSTGRES_TEST_URL` or `PACK_MYSQL_TEST_URL` for the tests); otherwise the dialect is reported as not run, which is a failure with `--require-all-dialects`. For each dialect it creates a blank project in a temporary folder, installs the module from its folder with the capabilities it requires resolved from `--registry` (default: the bundled registry), and then runs `gen`, the package manager's install, `doctor`, the first migration, the typecheck of `apps/api` and `apps/web`, `migrate`, a boot of the api and the worker to readiness, and the module's tests through the `test` command. The temporary project is removed on every exit path unless `--keep` is given. `--skip-run` skips this step and says so.
6. **Version and contract**, against the latest published version in `--out`, else in `--registry`. The version must be greater. Packing identical content again is fine; the same version with different content fails. The two contracts are compared through zod's JSON Schema export, and these fail without a major version bump: a route removed, or its method or path changed; a request field added as required, narrowed or newly rejected; a response or event field removed, made optional, retyped or widened. With a major bump they are listed as notes.

## `update`

```
morojs-stacks update                              lists installed and latest versions
morojs-stacks update <module> [--to <version>] [--dry-run]
```

Moves an installed module to a newer version and keeps the project's own edits. It works from three versions of every file: the base (the locked version, fetched again from its source and checked against the lockfile's integrity), theirs (the target, by default the latest) and yours (the files on disk). The command refuses when the base cannot be fetched or does not match.

| File | Result |
|---|---|
| unchanged in the project | theirs |
| unchanged upstream | yours |
| changed in both | a line-based three-way merge; a conflict is written between `<<<<<<< yours`, `=======` and `>>>>>>> <module>@<version>` and reported |
| added upstream | added; a conflict when a different local file of that name exists |
| deleted upstream | deleted when unchanged in the project; kept and reported when edited |
| deleted in the project, changed upstream | stays deleted and is reported |

`module.json` is merged field by field. Upstream changes are taken; a field changed differently on both sides keeps your value and is reported with both values. The merged file is rewritten with two-space indentation.

Everything is computed before anything is written, and a failed write rolls back, leaving the module, `.env` and the lockfile as they were. `--dry-run` prints the plan and writes nothing. The lockfile then records the new version, source and integrity, and the hash of each file as the new version ships it, so `status` shows exactly the local differences that remain. New env keys are appended to `.env`; removed ones are reported. `gen` runs last.

The output lists what is left to do: conflicts to resolve, the package manager's install when dependencies changed, `migrate` when tables changed (naming them), and the sections of the module's `UPGRADE.md` for the versions crossed.

Limits:

- It only moves forward, and refuses a version that does not fit the project (kit range, dialect, capabilities).
- It refuses while the module still contains conflict markers from an earlier update.
- A module installed from a URL or a path has one version only, so there is nothing to move to until the source changes.
- Changes to adjacent lines conflict, as they do in git.
- It does not install dependencies or run `migrate`.

## `doctor`

Reports, with a fix for each:

- a required capability with no provider, or a capability with two
- a module whose `databases` does not include the project's dialect
- a module folder not recorded in the lockfile, or recorded but missing
- derived files out of date (`gen --check`)
- an env key that is required and not set
- a kit version outside a module's `stacks` range
- a library that must be a single copy (`better-auth`, `drizzle-orm`, `@morojs/moro`) installed more than once
- with `--replicas`: the scale checks in deploy-units.md
