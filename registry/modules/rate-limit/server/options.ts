// The module's options. The defaults are a generous per-address limit for the whole API, with
// the health routes and sign-in left to their own limits.
import { z } from 'zod';

const by = z.enum(['address', 'user', 'address-and-user']);

const count = z.number().int().min(1).max(100_000_000);
const windowSeconds = z.number().int().min(1).max(86_400);

const prefix = z
  .string()
  .regex(/^\/\S*$/, 'must be a path prefix starting with "/", for example "/api/orders"');

const method = z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);

export const ruleSchema = z.object({
  path: prefix,
  methods: z.array(method).min(1).optional(),
  max: count,
  windowSeconds,
  by: by.optional(),
});

export const optionsSchema = z
  .object({
    /** The limit for every request no rule matches. */
    default: z
      .object({ max: count.default(300), windowSeconds: windowSeconds.default(60) })
      .prefault({}),
    /** Stricter (or looser) limits for some paths. Checked in order; the first match wins. */
    rules: z.array(ruleSchema).default([]),
    /** Path prefixes that are never limited, and carry no rate limit headers. */
    exempt: z.array(prefix).default(['/health', '/api/health', '/api/auth']),
    /** Who a counter belongs to: the client address, the signed-in user, or both. */
    by: by.default('address'),
    /** What to do when the cache cannot be reached: let the request through, or refuse it. */
    onStoreError: z.enum(['allow', 'deny']).default('allow'),
  })
  .prefault({});

export type RateLimitOptions = z.output<typeof optionsSchema>;
export type RateLimitBy = z.output<typeof by>;
