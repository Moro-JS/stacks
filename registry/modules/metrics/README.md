# Metrics (Prometheus)

Prometheus metrics for every process of the project. Each process (api, worker, realtime) serves its own numbers at `GET /api/metrics/prometheus`, in the Prometheus text format (`text/plain; version=0.0.4`).

## What is measured

| Metric                                                                                        | Type      | Labels                            |
| --------------------------------------------------------------------------------------------- | --------- | --------------------------------- |
| `http_requests_total`                                                                         | counter   | `method`, `route`, `status_class` |
| `http_request_duration_seconds`                                                               | histogram | `method`, `route`, `status_class` |
| `http_requests_in_flight`                                                                     | gauge     |                                   |
| `jobs_processed_total`, `jobs_failed_total`                                                   | counter   | `job`                             |
| `job_duration_seconds`                                                                        | histogram | `job`                             |
| `process_cpu_user_seconds_total`, `process_cpu_system_seconds_total`                          | counter   |                                   |
| `process_resident_memory_bytes`, `process_start_time_seconds`                                 | gauge     |                                   |
| `nodejs_heap_size_total_bytes`, `nodejs_heap_size_used_bytes`, `nodejs_external_memory_bytes` | gauge     |                                   |
| `nodejs_eventloop_lag_{min,mean,p99,max}_seconds`                                             | gauge     |                                   |
| `nodejs_version_info`                                                                         | gauge     | `version`                         |

Every series also carries `stack_process` (`api`, `worker` or `realtime`) and your `defaultLabels`.

- `route` is the route **pattern** (`/api/tenancy/orgs/:id`), never the raw URL, so the number of series stays bounded. A request no route matched (a 404, a scanner) is counted under the single route `unmatched`.
- `status_class` is `2xx`, `3xx`, `4xx`, `5xx`, or `aborted` when the client went away before the response finished.
- `method` is one of the standard HTTP methods; anything else is `OTHER`.
- Job metrics (`jobs_processed_total`, `jobs_failed_total`, `job_duration_seconds`, label `job`) come from the worker process, which runs the jobs, through the kit's `ctx.onJob`. They count attempts, so a job that fails and is retried adds one to `jobs_processed_total` and `jobs_failed_total` for each try. `job` is the job name a module registered (`billing.process-webhook`). They carry the name and the duration only, never the payload or the error text.
- The request timer is registered to run first (`ctx.middleware(fn, { first: true })`), so the duration includes the time other modules' middleware take.
- Event-loop lag is the delay since the previous scrape (it resets on every scrape), so a spike shows up in the next scrape. If two Prometheus servers scrape one pod they share that reset.
- The scrape route and the health routes are not counted.

## Options

Set them in `apps/api/src/stack.config.ts`:

```ts
import { defineStackConfig } from '@morojs/stacks/kit';
import type { ModuleOptions } from './modules.gen.js';

export const config = defineStackConfig<ModuleOptions>({
  modules: {
    metrics: {
      access: 'token', // 'token' (default) or 'open'
      prefix: 'shop_', // metric names become shop_http_requests_total ...
      buckets: [0.01, 0.05, 0.1, 0.5, 1, 5], // seconds, strictly increasing
      defaultLabels: { environment: 'production' },
      collectRuntime: true,
      exclude: ['/health', '/api/health'], // path prefixes (whole segments) that are not measured
    },
  },
});
```

| Option           | Default                                                     | Meaning                                                                                                    |
| ---------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `access`         | `'token'`                                                   | `'token'` requires `Authorization: Bearer <METRICS_TOKEN>`; `'open'` serves anyone who can reach the route |
| `prefix`         | `''`                                                        | put in front of every metric name                                                                          |
| `buckets`        | `[0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]` | upper bounds of the duration histogram, in seconds                                                         |
| `defaultLabels`  | `{}`                                                        | labels added to every series (`method`, `route`, `status_class`, `stack_process` and `le` are reserved)    |
| `collectRuntime` | `true`                                                      | process and Node.js metrics                                                                                |
| `exclude`        | `['/health', '/api/health']`                                | request paths not measured; giving a list replaces the default                                             |

A mistake in an option stops the process at boot with a message naming it.

## Who can read it

The metrics describe your traffic and must not be public. By default the route needs the bearer token in `METRICS_TOKEN` (at least 16 characters, generated into `.env` at install, kept in the Kubernetes Secret). The comparison is constant time. A missing or short token in `token` mode is a boot error.

Because the ingress sends `/api/*` to the api, the route is reachable from outside unless you block it. Keep the token, or set `access: 'open'` only when the network already restricts the route (for example you also deny `/api/metrics` at the ingress).

## Replicas

Each replica reports its own numbers, which is how Prometheus expects it: Prometheus scrapes every pod and adds them up (`sum by (route) (rate(http_requests_total[5m]))`). Nothing is shared or stored between pods. A pod restart resets its counters, which `rate()` handles.

## Scraping

The worker serves the same route on its health port (`HEALTH_PORT`, 3001 in the chart); it reports runtime metrics only, since it serves no module routes.

```yaml
# prometheus.yml
scrape_configs:
  - job_name: stack-api
    metrics_path: /api/metrics/prometheus
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/secrets/stack-metrics-token
    kubernetes_sd_configs:
      - role: pod
    relabel_configs:
      - source_labels: [__meta_kubernetes_pod_label_app_kubernetes_io_component]
        regex: api|worker
        action: keep
      - source_labels: [__meta_kubernetes_pod_container_port_name]
        regex: http
        action: keep
```

With the Prometheus Operator, the generated chart renders the objects for you. In `deploy/values.yaml`:

```yaml
metrics:
  serviceMonitor:
    enabled: true # a ServiceMonitor for the api Service
  podMonitor:
    enabled: true # a PodMonitor for the worker pods, which have no Service
```

Both are off by default, scrape `/api/metrics/prometheus` on the `http` port, and authorize with the `METRICS_TOKEN` key of the chart's Secret (or of your `existingSecret`, which must then hold that key; they need the `monitoring.coreos.com` CRDs). `interval` defaults to `30s`. The chart only has these values when this module is installed.

For annotation-based discovery (`prometheus.io/scrape` and friends), every unit of the chart takes `podAnnotations` (`api.podAnnotations`, `web.podAnnotations`, `worker.podAnnotations`, and `realtime.podAnnotations` when the realtime unit exists).

## Env keys

| Key             | Meaning                                                                                             |
| --------------- | --------------------------------------------------------------------------------------------------- |
| `METRICS_TOKEN` | secret, generated at install; the bearer token a scraper sends. Not read when `access` is `'open'`. |

## Routes

`GET /api/metrics/prometheus` in the api, the worker and the realtime process. Not part of the route table and not in the OpenAPI contract: it answers plain text, not the JSON envelope. 401 with `WWW-Authenticate: Bearer` when the token is missing or wrong. The token is accepted only in the header, never in the query string.

## Built on

MoroJS ships `middleware.prometheus`, which this module does not use: it labels by method and status only (no route pattern), has no in-flight gauge, prefix or default labels, and serves from the path of its own configuration. The module has its own small registry (no npm dependency) and gets route patterns from MoroJS's router.

## Limits

- Counters live in process memory by nature; Prometheus is the store.
- Jobs are measured in the worker (the process that runs them), by the name of the job; event subscribers (`ctx.on`) are not jobs and are not counted, and the numbers of a job that retries count every attempt.
- Histograms use fixed buckets, so percentiles come from `histogram_quantile` in Prometheus, per route.
- Requests are measured in the api process only; a realtime process reports runtime metrics.
