// Turns a module's route handlers into MoroJS handlers: identity, permission, input parsing,
// the response envelope and error mapping.
import type { z } from 'zod';
import type { Moro } from '@morojs/moro';
import type { Capabilities, StackRequest } from './capabilities.js';
import type { Authorize } from './authorize.js';
import { HttpError, toErrorResponse, type ErrorDetail } from './errors.js';
import type { KitLogger } from './logger.js';
import type { AuthMode, HttpMethod } from './route-types.js';

export interface RouteSpec {
  method: HttpMethod;
  module: string;
  path: string;
  auth: AuthMode;
  permission?: string;
  params?: z.ZodType;
  query?: z.ZodType;
  body?: z.ZodType;
  response?: z.ZodType;
  /** Contract routes get `{ req, params, query, body }`; plain routes get the request. */
  call(req: StackRequest, input: Record<string, unknown>): unknown;
}

export interface RouteEnv {
  app: Moro;
  capabilities: Partial<Capabilities>;
  authorize: Authorize;
  log: KitLogger;
  checkResponses: boolean;
}

export const mountPath = (module: string, path: string): string =>
  `/api/${module}${path === '/' ? '' : path}`;

function parseInput(schema: z.ZodType, value: unknown, issues: ErrorDetail[]): unknown {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  for (const issue of result.error.issues) {
    issues.push({ path: issue.path.join('.'), message: issue.message });
  }
  return undefined;
}

/**
 * Makes the error behind an unexpected 500 readable as `req.stackError`: non-enumerable, so it
 * is never serialised, and never part of the response.
 */
function exposeError(req: StackRequest, error: unknown): void {
  try {
    Object.defineProperty(req, 'stackError', {
      value: error,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  } catch {
    // A frozen request: the response is unaffected.
  }
}

export function mountRoute(env: RouteEnv, spec: RouteSpec): void {
  const where = `${spec.module} ${spec.method} ${spec.path}`;

  const handler = async (req: StackRequest, res: any): Promise<void> => {
    try {
      if (spec.auth === 'required') env.capabilities.identity!.require(req);
      else if (spec.auth === 'optional') env.capabilities.identity?.get(req);
      if (spec.permission) await env.authorize(req, spec.permission);

      const input: Record<string, unknown> = {};
      const issues: ErrorDetail[] = [];
      for (const key of ['params', 'query', 'body'] as const) {
        const schema = spec[key];
        if (schema) input[key] = parseInput(schema, req[key], issues);
      }
      if (issues.length > 0) {
        throw new HttpError(400, 'validation_failed', 'Validation failed', issues);
      }

      const data = await spec.call(req, input);

      // Mismatches are bugs in the handler, so they stop development and tests at once and
      // cost nothing in production.
      if (env.checkResponses && spec.response) {
        const check = spec.response.safeParse(data);
        if (!check.success) {
          const why = check.error.issues
            .map(i => `${i.path.join('.') || '(root)'}: ${i.message}`)
            .join('; ');
          throw new Error(`Response of ${where} does not match its contract: ${why}`);
        }
      }
      res.status(200).json({ success: true, data: data === undefined ? null : data });
    } catch (err) {
      const { status, body } = toErrorResponse(err, env.log, where);
      // The client gets the generic body only. Code already listening on the response
      // (a tracing middleware's 'finish' listener) can read the real error from the request.
      if (status >= 500) exposeError(req, err);
      res.status(status).json(body);
    }
  };

  const verb = spec.method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete';
  env.app[verb](mountPath(spec.module, spec.path), handler as any);
}
