# graphql module

> A type-safe GraphQL endpoint you own — a graphql-js schema served over HTTP, optional graphql-jit acceleration, and an auth-aware resolver context. Works out of the box on an example schema with zero external infrastructure.

```bash
npx morojs-stacks add graphql      # or: morojs-cli add graphql
```

`add` copies the module into `src/modules/graphql/`, adds `graphql` +
`graphql-jit` to your deps, appends the `GRAPHQL_PATH` env key, and wires
`await registerGraphql(app)` into `src/index.ts`. The module builds an executable
schema itself (with graphql-js directly) and serves it over HTTP, so it works
across every runtime/loader.

## What you get

`registerGraphql(app)` mounts a single GraphQL endpoint over **GET + POST** at
`GRAPHQL_PATH` (default `/v1.0.0/graphql`):

| Endpoint | Behavior |
|---|---|
| `POST /v1.0.0/graphql` | Reads `query` / `variables` / `operationName` from the JSON body, executes against the schema, returns the result. A request with no `query` returns **400**. |
| `GET /v1.0.0/graphql` | Same handler — reads `query` from the query string. |

With nothing passed it serves the **example schema** in `schema.ts`
(`Query { hello, me }`), so the endpoint always serves something real out of the
box:

```bash
curl -X POST localhost:3000/v1.0.0/graphql \
  -H 'content-type: application/json' \
  -d '{"query":"{ hello }"}'                 # -> { "data": { "hello": "world" } }
```

**Auth-aware context.** Every resolver receives `ctx.auth` and `ctx.user`,
populated from `req.auth` (set by the auth module's `authMiddleware`). That's why
the example `me` resolver can read `ctx.user?.email`. Any `context` builder you
pass is spread underneath. Add the `auth` module first (`morojs-stacks add auth`)
if you want `ctx.user` populated.

## Wiring

`add` inserts this into `src/index.ts` for you. **`registerGraphql` is async — `await` it** (the app entry is top-level async):

```ts
import { registerGraphql } from './modules/graphql/index.js';

await registerGraphql(app);        // mounts /v1.0.0/graphql (GET + POST)
```

Pass your own schema — any of these, earlier wins: a pre-built `schema`, a
code-first `pothosSchema`, or SDL `typeDefs` + `resolvers`:

```ts
import { registerGraphql } from './modules/graphql/index.js';
import { typeDefs, resolvers } from './my-schema.js';

await registerGraphql(app, { typeDefs, resolvers });
```

## Options

`registerGraphql(app, options)` overrides are layered on top of the env-driven
defaults (`graphqlConfig` in `config.ts`). All optional.

| Option | Env | Default | Description |
|---|---|---|---|
| `path` | `GRAPHQL_PATH` | `/v1.0.0/graphql` | Path the GraphQL endpoint is served at (GET + POST). |
| `typeDefs` | — | `undefined` | SDL type definitions (string). Combined with `resolvers` to build the schema. |
| `resolvers` | — | `undefined` | Resolver map `{ TypeName: { field: fn } }`, attached onto the SDL schema. |
| `schema` | — | `undefined` | A pre-built executable `GraphQLSchema`. Takes precedence over `typeDefs`/`resolvers`. |
| `pothosSchema` | — | `undefined` | A code-first Pothos schema (a built `GraphQLSchema`). Takes precedence too. |
| `context` | — | `undefined` | Custom context builder; its result is spread under the auth-aware context. |
| `jit` | `GRAPHQL_JIT` | `true` | graphql-jit execution (compiled + cached per query). Set `GRAPHQL_JIT=false` to force the graphql-js executor. |

Schema precedence (earlier wins): `schema` > `pothosSchema` > `typeDefs` +
`resolvers` > the example schema from `schema.ts`. Config getters are lazy, so a
changed env var is reflected the next time it's read.

> **Introspection & playground.** `graphqlConfig` also exposes `introspection`
> and `playground`, both default **on** outside production and **off** when
> `NODE_ENV === 'production'` (override with `GRAPHQL_INTROSPECTION` /
> `GRAPHQL_PLAYGROUND`). They are config getters you can read and wire into a
> playground UI; `registerGraphql` itself serves the raw GET/POST endpoint.

## Env

| Key | Default | Purpose |
|---|---|---|
| `GRAPHQL_PATH` | `/v1.0.0/graphql` | Path the GraphQL endpoint is served at (GET + POST). |

The manifest seeds `GRAPHQL_PATH`. `GRAPHQL_JIT`, `GRAPHQL_INTROSPECTION` and
`GRAPHQL_PLAYGROUND` are also read from env when present.

## Files (all yours to edit)

```
src/modules/graphql/
  config.ts   # graphqlConfig (path, jit, introspection, playground) + GraphqlOptions
  schema.ts   # the example typeDefs + resolvers (Query { hello, me })  <- edit or replace with your schema
  index.ts    # registerGraphql(app, options?) — builds the executable schema and serves it over GET + POST
```

## Production notes

- **Edit the schema**: `schema.ts` is the example served by default. Replace its `typeDefs` + `resolvers` with your own, or pass a schema to `registerGraphql(app, { typeDefs, resolvers })` / `{ schema }` / `{ pothosSchema }`.
- **graphql-jit acceleration**: enabled by default and used automatically when `graphql-jit` is installed. It compiles + caches each query for faster execution and **degrades gracefully** to the graphql-js executor if the package is unavailable. Force the fallback with `GRAPHQL_JIT=false`.
- **Pothos (code-first)**: pass `{ pothosSchema }` to use a code-first builder. Install `@pothos/core` if you go this route — the module's `attachResolvers` path is only for the SDL `typeDefs` + `resolvers` case.
- **Auth-aware context**: `ctx.auth` / `ctx.user` come from `req.auth`. Add the `auth` module first if your resolvers need the signed-in user; otherwise they're `undefined`/`null`.
- **Production hardening**: introspection and the playground default off in production. If you expose user-facing GraphQL, add depth/complexity limits in your resolvers/context as needed.
