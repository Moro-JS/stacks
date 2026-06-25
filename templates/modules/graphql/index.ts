// graphql module — a type-safe GraphQL endpoint you own. Builds an executable
// schema itself (with graphql-js directly) and serves it over HTTP, so it works
// across every runtime/loader without relying on app.graphqlInit. Falls back to
// the example schema in schema.ts so the endpoint always serves something real.
//
// Wire it in your app entry — NOTE registerGraphql is async, so await it:
//   import { registerGraphql } from './modules/graphql/index.js';
//   await registerGraphql(app);                 // mounts /v1.0.0/graphql (GET + POST)
//
// Pass your own schema (any of these — earlier wins): a pre-built `schema`, a
// code-first `pothosSchema`, or SDL `typeDefs` + `resolvers`:
//   import { registerGraphql } from './modules/graphql/index.js';
//   import { typeDefs, resolvers } from './my-schema.js';
//   await registerGraphql(app, { typeDefs, resolvers });
//
// The resolver context is auth-aware: `ctx.auth` and `ctx.user` are populated from
// req.auth (e.g. when the auth module runs first). Any `context` you pass is spread
// underneath. Add the `auth` module first if you want `ctx.user` populated.
//
// Deps: `graphql` (required). Optional: `graphql-jit` (faster, compiled+cached
// execution — used automatically when installed and jit !== false), `@pothos/core`
// (only if you build a code-first pothosSchema).
import { isPackageAvailable } from '@morojs/moro';
import { graphqlConfig, type GraphqlOptions } from './config.js';
import { typeDefs as exampleTypeDefs, resolvers as exampleResolvers } from './schema.js';

export { graphqlConfig, type GraphqlOptions } from './config.js';
export { typeDefs, resolvers } from './schema.js';

// Default schema — keeps the endpoint bootable with zero schema input. Serves
// `query { health }` -> `"ok"`. (Used only if the example schema import is empty;
// registerGraphql normally defaults to the example schema from schema.ts.)
const DEFAULT_TYPE_DEFS = `type Query { health: String! }`;
const DEFAULT_RESOLVERS: Record<string, any> = { Query: { health: () => 'ok' } };

/**
 * Attach a resolver map onto a schema built from SDL (graphql-js `buildSchema`
 * produces a schema with default resolvers only). Sets `field.resolve` for each
 * `{ TypeName: { fieldName: fn } }` entry. Keeps the module dependency-light (no
 * @graphql-tools needed for the common typeDefs + resolvers case).
 */
function attachResolvers(schema: any, resolvers: Record<string, any>): any {
  for (const [typeName, fields] of Object.entries(resolvers)) {
    const type: any = schema.getType?.(typeName);
    if (!type || typeof type.getFields !== 'function' || !fields) continue;
    const typeFields = type.getFields();
    for (const [fieldName, resolver] of Object.entries(fields as Record<string, any>)) {
      if (typeFields[fieldName] && typeof resolver === 'function') {
        typeFields[fieldName].resolve = resolver;
      }
    }
  }
  return schema;
}

type GqlExecutor = (
  source: string,
  variables: Record<string, any> | undefined,
  contextValue: any,
  operationName: string | undefined
) => Promise<any> | any;

/**
 * Build the query executor. Execution prefers graphql-jit (compiled + cached per
 * query) when available and `jit` is on, falling back to graphql-js.
 */
async function buildExecutor(
  schema: any,
  jit: boolean,
  logger: { warn: (m: string) => void }
): Promise<GqlExecutor> {
  const gql: any = await import('graphql');

  if (jit && isPackageAvailable('graphql-jit')) {
    try {
      const { compileQuery, isCompiledQuery }: any = await import('graphql-jit');
      const cache = new Map<string, any>();
      return (source, variables, contextValue, operationName) => {
        let compiled = cache.get(source);
        if (!compiled) {
          const document = gql.parse(source);
          const errors = gql.validate(schema, document);
          if (errors.length) return { errors };
          compiled = compileQuery(schema, document, operationName);
          if (!isCompiledQuery(compiled)) return compiled; // compile produced an error result
          cache.set(source, compiled);
        }
        return compiled.query(undefined, contextValue, variables);
      };
    } catch {
      logger.warn('graphql-jit unavailable; falling back to graphql-js execution.');
    }
  }

  return (source, variables, contextValue, operationName) =>
    gql.graphql({ schema, source, variableValues: variables, contextValue, operationName });
}

/**
 * Register the GraphQL endpoint on `app`. Async — `await` it in your app entry.
 *
 * Builds the executable schema itself (graphql-js `buildSchema` + attachResolvers),
 * then serves it at `path` over GET + POST. Schema precedence (earlier wins):
 *   1. a pre-built `schema`
 *   2. a code-first `pothosSchema`
 *   3. SDL `typeDefs` + `resolvers`
 *   4. the example schema from schema.ts (the default when you pass nothing)
 */
export async function registerGraphql(app: any, options: GraphqlOptions = {}): Promise<void> {
  const logger = (app as any)?.logger ?? console;
  const path = options.path ?? graphqlConfig.path;
  const jit = options.jit ?? graphqlConfig.jit;

  // Auth-aware context: always expose `auth` + `user` to resolvers. Any
  // user-provided context builder is called and spread underneath.
  const userContext = options.context;
  const context = (req: any, res: any) => ({
    ...(userContext ? userContext(req, res) : {}),
    auth: req?.auth,
    user: req?.auth?.user,
  });

  // Build the executable schema with graphql-js directly (self-contained, so the
  // module works across every runtime/loader). graphql is a required dep, so a
  // plain dynamic import is fine.
  const gql: any = await import('graphql');
  let schema: any;
  if (options.schema !== undefined) {
    schema = options.schema;
  } else if (options.pothosSchema !== undefined) {
    schema = options.pothosSchema;
  } else if (options.typeDefs !== undefined) {
    schema = attachResolvers(gql.buildSchema(options.typeDefs), options.resolvers ?? {});
  } else if (exampleTypeDefs) {
    // Default: serve the example schema (typeDefs + resolvers) from schema.ts.
    schema = attachResolvers(gql.buildSchema(exampleTypeDefs), exampleResolvers);
  } else {
    // Last-resort fallback so the endpoint always serves something.
    schema = attachResolvers(gql.buildSchema(DEFAULT_TYPE_DEFS), DEFAULT_RESOLVERS);
  }

  // Serve the schema over HTTP at `path` (GET + POST). The handler reads the query
  // from the JSON body (POST) or the query string (GET), 400s if missing, and runs
  // the executor with the auth-aware context.
  const executor = await buildExecutor(schema, jit, logger);
  const handler = async (req: any, res: any) => {
    const source = req.body?.query ?? req.query?.query;
    if (!source || typeof source !== 'string') {
      res.status(400);
      return { errors: [{ message: 'A GraphQL query is required.' }] };
    }
    return executor(source, req.body?.variables, context(req, res), req.body?.operationName);
  };
  app.post(path, handler);
  app.get(path, handler);

  logger.info?.(`[graphql] mounted at ${path} (GET + POST)${jit ? ' — JIT enabled' : ''}`);
}
