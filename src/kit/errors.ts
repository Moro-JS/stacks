// Errors a handler throws, and the single place that turns any thrown value into the wire
// envelope from docs/spec/contract.md.
import type { KitLogger } from './logger.js';

export interface ErrorDetail {
  path: string;
  message: string;
}

/** Shared across copies of the kit, so an HttpError from another copy is still recognised. */
const HTTP_ERROR_BRAND = Symbol.for('@morojs/stacks/http-error');

export class HttpError extends Error {
  readonly [HTTP_ERROR_BRAND] = true;
  readonly status: number;
  readonly code: string;
  readonly details?: ErrorDetail[];

  constructor(status: number, code: string, message: string, details?: ErrorDetail[]) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    if (details) this.details = details;
  }
}

export interface ErrorOptions {
  /** Replaces the factory's default code; lower snake_case, e.g. `plan_required`. */
  code?: string;
  details?: ErrorDetail[];
}

const CODE_PATTERN = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;

function make(
  status: number,
  defaultCode: string,
  defaultMessage: string,
  message: string | undefined,
  options: ErrorOptions = {}
): HttpError {
  const code = options.code ?? defaultCode;
  if (!CODE_PATTERN.test(code)) {
    throw new Error(`Error code "${code}" must be lower snake_case (for example "plan_required")`);
  }
  return new HttpError(status, code, message ?? defaultMessage, options.details);
}

export const badRequest = (message?: string, options?: ErrorOptions): HttpError =>
  make(400, 'bad_request', 'Bad request', message, options);

export const unauthenticated = (message?: string, options?: ErrorOptions): HttpError =>
  make(401, 'unauthenticated', 'Authentication required', message, options);

export const forbidden = (message?: string, options?: ErrorOptions): HttpError =>
  make(403, 'forbidden', 'Forbidden', message, options);

export const notFound = (message?: string, options?: ErrorOptions): HttpError =>
  make(404, 'not_found', 'Not found', message, options);

export const conflict = (message?: string, options?: ErrorOptions): HttpError =>
  make(409, 'conflict', 'Conflict', message, options);

export interface ErrorEnvelope {
  success: false;
  error: string;
  code: string;
  details?: ErrorDetail[];
}

/**
 * Only errors the kit's own factories created are shown to callers. A foreign error with a 4xx
 * status (an upstream SDK's "Incorrect API key ...") may carry secrets, so it is a 500.
 */
function asClientError(err: unknown): HttpError | null {
  if (!err || typeof err !== 'object' || (err as any)[HTTP_ERROR_BRAND] !== true) return null;
  const e = err as HttpError;
  return typeof e.status === 'number' && e.status >= 400 && e.status <= 499 ? e : null;
}

/** Name, message and the first stack frames, in one string, so any logger output keeps them. */
export function describeError(err: unknown): string {
  if (err instanceof Error) {
    const frames = (err.stack ?? '').split('\n').slice(1, 4).join('\n');
    return `${err.name}: ${err.message}${frames ? `\n${frames}` : ''}`;
  }
  try {
    return `Non-error thrown: ${typeof err === 'string' ? err : JSON.stringify(err)}`;
  } catch {
    return `Non-error thrown: ${String(err)}`;
  }
}

/**
 * Turns any thrown value into a status and envelope. Anything that is not a client error is a
 * 500 with a generic message; the detail goes to the log and never to the caller.
 */
export function toErrorResponse(
  err: unknown,
  log?: KitLogger,
  where?: string
): { status: number; body: ErrorEnvelope } {
  const client = asClientError(err);
  if (client) {
    const body: ErrorEnvelope = { success: false, error: client.message, code: client.code };
    if (client.details) body.details = client.details;
    return { status: client.status, body };
  }
  log?.error(`Unhandled error${where ? ` in ${where}` : ''}: ${describeError(err)}`);
  return {
    status: 500,
    body: { success: false, error: 'Internal server error', code: 'internal' },
  };
}
