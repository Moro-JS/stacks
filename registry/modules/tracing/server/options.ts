import { z } from 'zod';

/** What the app can set under `modules.tracing` in `stack.config.ts`. */
export const optionsSchema = z
  .strictObject({
    /**
     * Added to every span as `service.name`. The service name of record belongs to the SDK
     * (`OTEL_SERVICE_NAME`, set in the project's instrumentation file); set the same value
     * here only if you also want it on each span.
     */
    serviceName: z.string().trim().min(1).max(128).optional(),
    /** Request paths (by segment prefix) that get no span. */
    ignore: z
      .array(z.string().regex(/^\//, 'each path must start with /'))
      .default(['/health', '/api/health']),
    /** Record an exception event on the span of a request that ended in a 5xx. */
    recordErrors: z.boolean().default(true),
    /** Attributes added to every span. */
    attributes: z
      .record(z.string().min(1), z.union([z.string(), z.number(), z.boolean()]))
      .default({}),
    /** Continue the trace of an incoming `traceparent` header; false starts a new trace. */
    propagate: z.boolean().default(true),
    /** Put the signed-in user's id on the span as `enduser.id`. */
    userId: z.boolean().default(false),
  })
  .prefault({});

export type TracingOptions = z.output<typeof optionsSchema>;
