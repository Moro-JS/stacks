import { z } from 'zod';

export const READ_PERMISSION = 'api-docs:read';

export const options = z
  .object({
    /**
     * Who may read the document. Unset, it is `public` unless NODE_ENV is `production`, where it
     * is `signed-in`: an API description tells an attacker where to look.
     */
    access: z.enum(['public', 'signed-in', 'permission']).optional(),
    title: z.string().min(1).default('API'),
    version: z.string().min(1).default('1.0.0'),
    description: z.string().min(1).optional(),
    servers: z
      .array(z.object({ url: z.string().min(1), description: z.string().min(1).optional() }))
      .default([{ url: '/' }]),
    /** Path prefixes left out of the document; a prefix matches whole path segments. */
    exclude: z
      .array(z.string().regex(/^\//, 'must start with "/"'))
      .default(['/api/health', '/api/api-docs']),
    /** Module name to the plain name its tag shows, for example `{ tenancy: 'Organizations' }`. */
    moduleTitles: z.record(z.string(), z.string().min(1)).default({}),
    /** Name of the session cookie the identity module sets. */
    sessionCookie: z.string().min(1).default('better-auth.session_token'),
  })
  .prefault({});
