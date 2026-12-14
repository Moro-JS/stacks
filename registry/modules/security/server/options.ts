// The module's options. Everything has a default suited to a JSON API behind a same-origin web
// app; each header can be changed or turned off with `false`.
import { z } from 'zod';

export const DEFAULT_CSP =
  "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

export const DEFAULT_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

/** A header value: no control characters, so an option can never split a response. */
const headerText = z
  .string()
  .min(1)
  // eslint-disable-next-line no-control-regex
  .regex(/^[^\u0000-\u001f\u007f]+$/, 'must not contain line breaks or control characters');

const token = z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/, 'must be a valid header name');

const hsts = z.object({
  maxAgeSeconds: z.number().int().min(0).default(31_536_000),
  includeSubDomains: z.boolean().default(false),
  preload: z.boolean().default(false),
});

const headers = z.object({
  contentTypeOptions: z.literal('nosniff').or(z.literal(false)).default('nosniff'),
  referrerPolicy: headerText.or(z.literal(false)).default('no-referrer'),
  frameOptions: z.enum(['DENY', 'SAMEORIGIN']).or(z.literal(false)).default('DENY'),
  strictTransportSecurity: hsts.or(z.literal(false)).default({
    maxAgeSeconds: 31_536_000,
    includeSubDomains: false,
    preload: false,
  }),
  crossOriginResourcePolicy: z
    .enum(['same-origin', 'same-site', 'cross-origin'])
    .or(z.literal(false))
    .default('same-origin'),
  contentSecurityPolicy: headerText.or(z.literal(false)).default(DEFAULT_CSP),
  /** Removes `Server` and `X-Powered-By` from every response. */
  hideServer: z.boolean().default(true),
});

const cors = z
  .object({
    origins: z.array(z.string().min(1)).default([]),
    credentials: z.boolean().optional(),
    methods: z
      .array(z.string().regex(/^[A-Z]+$/, 'must be upper case'))
      .default([...DEFAULT_METHODS]),
    allowedHeaders: z.array(token).default(['Content-Type', 'Authorization']),
    exposedHeaders: z.array(token).default([]),
    maxAgeSeconds: z.number().int().min(0).max(86_400).default(600),
  })
  .superRefine((value, ctx) => {
    const wildcard = value.origins.includes('*');
    for (const [index, origin] of value.origins.entries()) {
      if (origin === '*') continue;
      let parsed: URL | null = null;
      try {
        parsed = new URL(origin);
      } catch {
        // reported below
      }
      if (
        !parsed ||
        (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
        parsed.origin !== origin
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['origins', index],
          message: `"${origin}" must be an exact origin such as "https://www.example.com" (scheme, host and optional port; no path, no trailing slash)`,
        });
      }
    }
    const credentials = value.credentials ?? value.origins.length > 0;
    if (wildcard && credentials) {
      ctx.addIssue({
        code: 'custom',
        path: ['origins'],
        message:
          'a wildcard origin ("*") cannot be combined with credentials: browsers refuse it and it would let any site act as the signed-in user. List the exact origins, or set credentials: false to allow any site without cookies',
      });
    }
    if (wildcard && value.origins.length > 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['origins'],
        message: 'a wildcard origin ("*") cannot be listed with other origins',
      });
    }
  });

export const optionsSchema = z
  .object({
    headers: headers.prefault({}),
    cors: cors.prefault({}),
    /** Largest request body the API accepts, in bytes; `null` leaves it to the server's own limit. */
    maxBodyBytes: z.number().int().min(1).nullable().default(null),
  })
  .prefault({});

export type SecurityOptions = z.output<typeof optionsSchema>;
