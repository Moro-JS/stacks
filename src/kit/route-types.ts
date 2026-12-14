// Structural types for a contract and its handlers. The contract package produces exactly this
// shape; the kit does not import it, so the two stay independent.
import type { z } from 'zod';
import type { StackRequest } from './capabilities.js';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type AuthMode = 'required' | 'optional' | 'public';

export interface ContractRoute {
  method: HttpMethod;
  /** Relative to `/api/<module>`. */
  path: string;
  params?: z.ZodType;
  query?: z.ZodType;
  body?: z.ZodType;
  response?: z.ZodType;
  auth?: AuthMode;
  permission?: string;
}

export interface ContractLike {
  module: string;
  routes: Record<string, ContractRoute>;
  /** Payload schema of every event the module emits. */
  events?: Record<string, z.ZodType>;
}

type Out<S> = S extends z.ZodType ? z.output<S> : never;

/** What a contract route's handler receives: only the parts the route declared are present. */
export type RouteInput<R extends ContractRoute> = { req: StackRequest } & (R extends {
  params: infer S;
}
  ? { params: Out<S> }
  : unknown) &
  (R extends { query: infer S } ? { query: Out<S> } : unknown) &
  (R extends { body: infer S } ? { body: Out<S> } : unknown);

/** What a contract route's handler returns: data matching `response`, or anything if none. */
export type RouteOutput<R extends ContractRoute> = R extends { response: infer S }
  ? Out<S>
  : unknown;

export type RouteHandlers<C extends ContractLike> = {
  [K in keyof C['routes']]: (
    input: RouteInput<C['routes'][K]>
  ) => RouteOutput<C['routes'][K]> | Promise<RouteOutput<C['routes'][K]>>;
};

/** A single route registered with `ctx.route`. The handler receives the request directly. */
export interface RouteDefinition {
  method: HttpMethod;
  path: string;
  auth?: AuthMode;
  permission?: string;
  handler: (req: StackRequest) => unknown;
}

/** One route in the table `ctx.describeRoutes()` returns. */
export interface RouteDescription {
  /** The module that registered it. */
  module: string;
  /** The owning module's manifest `title`, when it has one. */
  moduleTitle?: string;
  method: HttpMethod;
  /** The full path as served, `/api/<module>/…`. */
  path: string;
  auth: AuthMode;
  permission?: string;
  /** The route's name in its contract; absent for a plain `ctx.route`. */
  name?: string;
  /** Present only for routes that came from a contract. */
  params?: z.ZodType;
  query?: z.ZodType;
  body?: z.ZodType;
  response?: z.ZodType;
}
