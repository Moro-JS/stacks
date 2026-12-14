# Tracing (OpenTelemetry)

Distributed tracing for the API through OpenTelemetry, without tying the project to a vendor. The module creates the spans; your project chooses the SDK and where the spans go (Jaeger, Tempo, Honeycomb, Datadog, any OTLP endpoint).

Each API request becomes one server span named after the route pattern (`GET /api/tenancy/orgs/:id`) with `http.route`, the method, the status code and the other HTTP semantic-convention attributes. The span stays the active context while the request runs, so spans your own code or instrumented libraries (database, outgoing HTTP) start become its children. An incoming `traceparent` header continues the caller's trace, so a trace can start in the web app or another service and carry through the API.

The module is MoroJS's `middleware.openTelemetry` plus what a Stacks project adds:

| Attribute            | Value                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------- |
| `moro.stack.module`  | the module that owns the route (`tenancy`)                                            |
| `moro.stack.process` | `api`                                                                                 |
| `moro.stack.org_id`  | the organization of the request, when tenancy is installed and the request is for one |
| `enduser.id`         | the signed-in user's id; only with `userId: true`                                     |
| `service.name`       | only when you set `serviceName`                                                       |

A request that ended in a 5xx gets an `exception` event and the span's status is an error. The event carries the real error behind the generic 500 (its type, message and stack), which the kit puts on the request as `req.stackError` before it answers; it never carries the request body, and none of it reaches the client. A 5xx that no route threw (an error raised outside the kit's handlers) has no error to read, so the event is `HttpServerError` with the message `HTTP 500`. All of the module's middleware runs first, ahead of every other module's, so the span also covers what they do.

## Setup in the project

The module is the instrumentation; the SDK is yours. Written against the OpenTelemetry JavaScript documentation as of December 2026 (`@opentelemetry/api` 1.9, SDK 2.x).

1. Install, in `apps/api` (the module adds `@opentelemetry/api` itself):

```sh
pnpm --filter @app/api add @opentelemetry/sdk-node @opentelemetry/exporter-trace-otlp-proto
```

2. Create `apps/api/src/instrumentation.ts` (your file):

```ts
import { NodeSDK } from '@opentelemetry/sdk-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';

// The endpoint, headers and service name come from the standard variables:
//   OTEL_EXPORTER_OTLP_ENDPOINT=http://collector:4318
//   OTEL_EXPORTER_OTLP_HEADERS=x-api-key=...
//   OTEL_SERVICE_NAME=shop-api
const sdk = new NodeSDK({ traceExporter: new OTLPTraceExporter() });
sdk.start();

// Flush the spans still buffered when the pod stops.
process.once('SIGTERM', () => void sdk.shutdown());
```

3. Load it before the app. The SDK must start before anything that should be traced is imported, so use `--import` in the scripts of `apps/api/package.json` (this is your edit; the module does not change the file):

```json
"dev": "tsx watch --import ./src/instrumentation.ts --env-file=../../.env src/api.ts",
"start": "node --import ./dist/instrumentation.js dist/api.js"
```

and make sure the build writes `dist/instrumentation.js` (it is a normal file of `apps/api/src`). The Dockerfile's command, `node dist/api.js`, becomes `node --import ./dist/instrumentation.js dist/api.js`. Without the SDK the module costs almost nothing and produces no data.

4. Check it: start a collector (`docker run -p 4318:4318 -p 16686:16686 jaegertracing/all-in-one`), set `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318`, call the API and open Jaeger on port 16686.

## Options

```ts
export const config = defineStackConfig<ModuleOptions>({
  modules: {
    tracing: {
      serviceName: 'shop-api',
      ignore: ['/health', '/api/health'],
      recordErrors: true,
      attributes: { 'deployment.environment': 'production' },
      propagate: true,
      userId: false,
    },
  },
});
```

| Option         | Default                      | Meaning                                                                                                                                                                     |
| -------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `serviceName`  | none                         | added to each span as `service.name`. The service name of record is the SDK's resource (`OTEL_SERVICE_NAME`); set the same value here only if you want it on every span too |
| `ignore`       | `['/health', '/api/health']` | request paths (whole segments) that get no span; a list replaces the default                                                                                                |
| `recordErrors` | `true`                       | record an exception event on a 5xx                                                                                                                                          |
| `attributes`   | `{}`                         | static attributes on every span (string, number or boolean values)                                                                                                          |
| `propagate`    | `true`                       | continue an incoming `traceparent`; `false` starts a new trace for every request                                                                                            |
| `userId`       | `false`                      | put the signed-in user's id on the span. User ids are personal data in a trace backend, hence off by default                                                                |

Options are checked at boot; a mistake names the option.

## Without the package

If `@opentelemetry/api` is not installed the api stops at boot with: `tracing needs the OpenTelemetry API package ... run "npm install @opentelemetry/api" in apps/api`. The manifest lists it under `dependencies.host` (MoroJS loads it from the api's working directory), so `add` installs it for you.

## Replicas

Nothing is stored in the process. Each pod exports its own spans; the backend joins them by trace id, and `traceparent` carries a trace across pods.

## Limits

- Only the `api` process is traced. Background jobs get no spans and do not continue the trace of the request that enqueued them: the queue has no field to carry the context.
- The span starts ahead of every other module's middleware (the module registers with `{ first: true }`), so what they do, including a refusal by `rate-limit`, is inside it. The organization and user are read when the response finishes, so a request refused before tenancy resolved the organization carries none.
- The exception recorded on a 5xx is the one a route threw (`req.stackError`); a 5xx the kit did not produce from a route has only the status. Its stack trace is exported with the span, so keep the backend's access as tight as your logs.
