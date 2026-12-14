import { z } from 'zod';
import { isLabelName, isMetricName } from './registry.js';

/** Label names the module sets itself; a project's default labels may not reuse them. */
export const RESERVED_LABELS = ['method', 'route', 'status_class', 'stack_process', 'le'] as const;

export const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

const bucketsSchema = z
  .array(z.number().positive().finite())
  .min(1)
  .max(40)
  .refine(list => list.every((b, i) => i === 0 || b > list[i - 1]!), {
    message: 'buckets must be strictly increasing',
  });

/** What the app can set under `modules.metrics` in `stack.config.ts`. */
export const optionsSchema = z
  .strictObject({
    /** Who may read the metrics: a bearer token (METRICS_TOKEN), or anyone who can reach the route. */
    access: z.enum(['token', 'open']).default('token'),
    /** Put in front of every metric name, for example `myapp_`. */
    prefix: z
      .string()
      .default('')
      .refine(p => p === '' || isMetricName(p), {
        message:
          'prefix must start with a letter or underscore and use only letters, digits, _ and :',
      }),
    /** Upper bounds, in seconds, of the request duration histogram. */
    buckets: bucketsSchema.default(() => [...DEFAULT_BUCKETS]),
    /** Labels added to every series, for example `{ environment: 'production' }`. */
    defaultLabels: z
      .record(z.string(), z.string())
      .default({})
      .superRefine((labels, ctx) => {
        for (const name of Object.keys(labels)) {
          if (!isLabelName(name)) {
            ctx.addIssue({
              code: 'custom',
              message: `"${name}" is not a valid label name (letters, digits and _, not starting with a digit or __)`,
            });
          } else if ((RESERVED_LABELS as readonly string[]).includes(name)) {
            ctx.addIssue({
              code: 'custom',
              message: `"${name}" is a label the module sets itself`,
            });
          }
        }
      }),
    /** Process and Node.js runtime metrics: memory, CPU, event-loop lag. */
    collectRuntime: z.boolean().default(true),
    /** Request paths (by segment prefix) that are not measured. */
    exclude: z
      .array(z.string().regex(/^\//, 'each path must start with /'))
      .default(['/health', '/api/health']),
  })
  .prefault({});

export type MetricsOptions = z.output<typeof optionsSchema>;
