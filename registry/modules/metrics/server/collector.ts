import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { JobObserver } from '@morojs/stacks/kit';
import { Counter, Gauge, Histogram, Registry } from './registry.js';
import type { MetricsOptions } from './options.js';

/** The route label of a request no route matched, so a scan of random URLs adds one series. */
export const UNMATCHED = 'unmatched';
/** Where new routes are folded once the request series hit their cap (should never happen). */
export const OVERFLOW = 'overflow';
/** Upper bound on distinct (method, route, status class) series. */
const MAX_SERIES = 2000;

const KNOWN_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

const statusClass = (status: number): string =>
  status >= 100 && status < 600 ? `${Math.floor(status / 100)}xx` : 'unknown';

export interface RouteEntry {
  method: string;
  path: string;
}

/** Matches a request path against route patterns (`:param` and `*` segments). */
export function createRouteMatcher(routes: () => readonly RouteEntry[]) {
  interface Compiled {
    method: string;
    path: string;
    segments: string[];
    literals: number;
  }
  let compiled: Compiled[] | null = null;
  const split = (path: string): string[] => path.split('/').filter(Boolean);
  return (method: string, path: string): string | undefined => {
    compiled ??= routes()
      .map(r => {
        const segments = split(r.path);
        return {
          method: r.method.toUpperCase(),
          path: r.path,
          segments,
          literals: segments.filter(s => !s.startsWith(':') && s !== '*').length,
        };
      })
      // The route with the most literal segments wins, so /orgs/me beats /orgs/:id.
      .sort((a, b) => b.literals - a.literals);
    const parts = split(path);
    const wanted = method === 'HEAD' ? 'GET' : method;
    for (const route of compiled) {
      if (route.method !== wanted) continue;
      const wildcard = route.segments[route.segments.length - 1] === '*';
      const fixed = route.segments.length - (wildcard ? 1 : 0);
      if (wildcard ? parts.length < fixed : parts.length !== fixed) continue;
      let ok = true;
      for (let i = 0; i < fixed; i++) {
        const s = route.segments[i]!;
        if (s !== parts[i] && !s.startsWith(':')) {
          ok = false;
          break;
        }
      }
      if (ok) return route.path;
    }
    return undefined;
  };
}

export interface CollectorInput {
  options: MetricsOptions;
  processName: string;
  /** Every route the kit knows, for the fallback matcher (called once, at the first request). */
  routes: () => readonly RouteEntry[];
  /** Paths that are never measured, whatever `exclude` says (the metrics route itself). */
  alwaysExclude: readonly string[];
}

export interface Collector {
  registry: Registry;
  /** App-wide `(req, res, next)` middleware that measures requests. */
  middleware(req: any, res: any, next: (err?: unknown) => void): void;
  /** Counts and times every job handler; pass it to `ctx.onJob` (the worker runs the jobs). */
  jobs: JobObserver;
  /** The exposition text. */
  render(): string;
  stop(): void;
}

/** Whether `path` is `prefix` or below it, on a path-segment boundary. */
export function underPrefix(path: string, prefix: string): boolean {
  const p = prefix.length > 1 && prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
  return path === p || path.startsWith(`${p}/`);
}

export function createCollector(input: CollectorInput): Collector {
  const { options } = input;
  const name = (base: string): string => `${options.prefix}${base}`;
  const registry = new Registry({ ...options.defaultLabels, stack_process: input.processName });
  const excluded = [...options.exclude, ...input.alwaysExclude];

  const requests = registry.register(
    new Counter(name('http_requests_total'), 'HTTP requests handled, by route pattern.', [
      'method',
      'route',
      'status_class',
    ])
  );
  const duration = registry.register(
    new Histogram(
      name('http_request_duration_seconds'),
      'HTTP request duration in seconds, by route pattern.',
      ['method', 'route', 'status_class'],
      options.buckets
    )
  );
  const inFlight = registry.register(
    new Gauge(name('http_requests_in_flight'), 'HTTP requests being handled right now.')
  );
  inFlight.set(0);

  // Job series are bounded by the names modules register in code. The first two count attempts:
  // a job that fails and is retried is processed (and failed) once per attempt.
  const jobsProcessed = registry.register(
    new Counter(name('jobs_processed_total'), 'Job attempts that ended, by job name.', ['job'])
  );
  const jobsFailed = registry.register(
    new Counter(name('jobs_failed_total'), 'Job attempts that threw, by job name.', ['job'])
  );
  const jobDuration = registry.register(
    new Histogram(
      name('job_duration_seconds'),
      'Job handler duration in seconds, by job name.',
      ['job'],
      options.buckets
    )
  );
  const jobs: JobObserver = {
    finished(e) {
      jobsProcessed.inc({ job: e.name });
      jobDuration.observe(e.durationMs / 1000, { job: e.name });
    },
    failed(e) {
      jobsProcessed.inc({ job: e.name });
      jobsFailed.inc({ job: e.name });
      jobDuration.observe(e.durationMs / 1000, { job: e.name });
    },
  };

  let stopRuntime = (): void => {};
  if (options.collectRuntime) stopRuntime = registerRuntime(registry, name);

  const match = createRouteMatcher(input.routes);

  const routeOf = (router: any, method: string, path: string): string => {
    let pattern: string | undefined;
    try {
      pattern =
        typeof router?.matchRoute === 'function'
          ? router.matchRoute(method, path)
          : match(method, path);
    } catch {
      pattern = undefined;
    }
    return typeof pattern === 'string' && pattern !== '' ? pattern : UNMATCHED;
  };

  const record = (method: string, route: string, klass: string, seconds: number): void => {
    let labels = { method, route, status_class: klass };
    // A route pattern is bounded by the code; this cap only guards against a bug turning
    // something request-shaped into a pattern.
    if (!requests.has(labels) && requests.size >= MAX_SERIES) {
      labels = { method, route: OVERFLOW, status_class: klass };
    }
    requests.inc(labels);
    duration.observe(seconds, labels);
  };

  function middleware(req: any, res: any, next: (err?: unknown) => void): void {
    const path: string = req.path ?? '/';
    for (const prefix of excluded) {
      if (underPrefix(path, prefix)) {
        next();
        return;
      }
    }
    const upper = String(req.method ?? 'GET').toUpperCase();
    const method = KNOWN_METHODS.has(upper) ? upper : 'OTHER';
    // Taken now: the request object may be reused by the transport once the response ends.
    const router = req._server?.router;
    const started = process.hrtime.bigint();
    inFlight.add(1);
    let done = false;
    const finish = (aborted: boolean): void => {
      if (done) return;
      done = true;
      inFlight.add(-1);
      try {
        const seconds = Number(process.hrtime.bigint() - started) / 1e9;
        const klass = aborted ? 'aborted' : statusClass(res.statusCode);
        record(method, routeOf(router, upper, path), klass, seconds);
      } catch {
        // Measuring must never affect a response.
      }
    };
    res.on('finish', () => finish(false));
    res.on('close', () => finish(true));
    next();
  }

  return {
    registry,
    middleware,
    jobs,
    render: () => registry.render(),
    stop: () => stopRuntime(),
  };
}

function registerRuntime(registry: Registry, name: (base: string) => string): () => void {
  const loop = monitorEventLoopDelay({ resolution: 10 });
  loop.enable();
  const startSeconds = Math.floor(Date.now() / 1000 - process.uptime());

  registry.register(
    new Counter(name('process_cpu_user_seconds_total'), 'User CPU time spent, in seconds.', [], c =>
      c.setTotal(process.cpuUsage().user / 1e6)
    )
  );
  registry.register(
    new Counter(
      name('process_cpu_system_seconds_total'),
      'System CPU time spent, in seconds.',
      [],
      c => c.setTotal(process.cpuUsage().system / 1e6)
    )
  );
  const memory = (base: string, help: string, read: (m: NodeJS.MemoryUsage) => number): void => {
    registry.register(new Gauge(name(base), help, [], g => g.set(read(process.memoryUsage()))));
  };
  memory('process_resident_memory_bytes', 'Resident set size in bytes.', m => m.rss);
  memory('nodejs_heap_size_total_bytes', 'V8 heap reserved, in bytes.', m => m.heapTotal);
  memory('nodejs_heap_size_used_bytes', 'V8 heap in use, in bytes.', m => m.heapUsed);
  memory(
    'nodejs_external_memory_bytes',
    'Memory of C++ objects bound to V8, in bytes.',
    m => m.external
  );
  registry.register(
    new Gauge(
      name('process_start_time_seconds'),
      'Start time of the process, in Unix seconds.',
      [],
      g => g.set(startSeconds)
    )
  );
  registry.register(
    new Gauge(name('nodejs_version_info'), 'Node.js version.', ['version'], g =>
      g.set(1, { version: process.version })
    )
  );

  // Event-loop delay since the previous scrape (the histogram is reset after each one), so a
  // spike shows up in the scrape that follows it. With two scrapers they share the reset.
  const seconds = (ns: number): number => (Number.isFinite(ns) ? ns / 1e9 : 0);
  const lag = (base: string, help: string, read: () => number): void => {
    registry.register(new Gauge(name(base), help, [], g => g.set(read())));
  };
  lag('nodejs_eventloop_lag_min_seconds', 'Smallest event-loop delay since the last scrape.', () =>
    seconds(loop.min)
  );
  lag('nodejs_eventloop_lag_mean_seconds', 'Mean event-loop delay since the last scrape.', () =>
    seconds(loop.mean)
  );
  lag(
    'nodejs_eventloop_lag_p99_seconds',
    '99th percentile event-loop delay since the last scrape.',
    () => seconds(loop.percentile(99))
  );
  lag('nodejs_eventloop_lag_max_seconds', 'Largest event-loop delay since the last scrape.', () =>
    seconds(loop.max)
  );
  // Reset once everything above has been read. Registered last, renders nothing meaningful.
  registry.register({
    name: name('nodejs_eventloop_lag_reset'),
    render: () => {
      loop.reset();
      return [];
    },
  });
  return () => loop.disable();
}
