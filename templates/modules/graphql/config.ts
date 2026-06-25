// graphql configuration — read from env with sensible dev defaults so the module
// serves a real example schema out of the box (zero infra). Getters are lazy so
// env changes are picked up at call time. Introspection + playground default ON
// outside production and OFF in production (NODE_ENV === 'production').

/** True when running in production — disables introspection/playground by default. */
const isProduction = (): boolean => process.env.NODE_ENV === 'production';

export const graphqlConfig = {
  /** Path the GraphQL endpoint is served at. Default `/v1.0.0/graphql` (no /api). */
  get path(): string {
    return process.env.GRAPHQL_PATH || '/v1.0.0/graphql';
  },

  /**
   * JIT-compiled query execution via graphql-jit (compiled + cached per query).
   * Default `true`. Set GRAPHQL_JIT=false to force the graphql-js executor.
   */
  get jit(): boolean {
    return process.env.GRAPHQL_JIT !== 'false';
  },

  /** Schema introspection. Default ON outside production. GRAPHQL_INTROSPECTION overrides. */
  get introspection(): boolean {
    if (process.env.GRAPHQL_INTROSPECTION !== undefined) {
      return process.env.GRAPHQL_INTROSPECTION === 'true';
    }
    return !isProduction();
  },

  /** Interactive playground UI. Default ON outside production. GRAPHQL_PLAYGROUND overrides. */
  get playground(): boolean {
    if (process.env.GRAPHQL_PLAYGROUND !== undefined) {
      return process.env.GRAPHQL_PLAYGROUND === 'true';
    }
    return !isProduction();
  },
};

/**
 * Options for `registerGraphql(app, options)`. All optional — with nothing passed
 * the module serves the example schema from schema.ts so the endpoint always works.
 */
export interface GraphqlOptions {
  /** SDL type definitions (string). Combined with `resolvers` to build the schema. */
  typeDefs?: string;
  /** Resolver map `{ TypeName: { field: fn } }`. Attached onto the SDL schema. */
  resolvers?: Record<string, any>;
  /** A pre-built executable `GraphQLSchema`. Takes precedence over typeDefs/resolvers. */
  schema?: any;
  /** A code-first Pothos schema (a built `GraphQLSchema`). Takes precedence too. */
  pothosSchema?: any;
  /** Custom context builder. Its result is spread under the auth-aware context. */
  context?: (req: any, res: any) => any;
  /** Path override. Defaults to graphqlConfig.path (`/v1.0.0/graphql`). */
  path?: string;
  /** JIT execution override. Defaults to graphqlConfig.jit (`true`). */
  jit?: boolean;
}
