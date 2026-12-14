// Builds the `ModuleContext` a module's `setup` receives. Every rule that names the module
// (what it may provide, use or emit) is enforced here so errors point at the right module.
import type { Moro } from '@morojs/moro';
import type {
  Capabilities,
  CapabilityName,
  Job,
  JobHandler,
  EventsCapability,
  QueueCapability,
  RealtimeCapability,
  StackDb,
  StackRequest,
} from './capabilities.js';
import { assertKnownPermission, type Authorize } from './authorize.js';
import { describeError } from './errors.js';
import type { EventRuntime } from './events.js';
import type { KitLogger } from './logger.js';
import type { StackProcess } from './manifest.js';
import type { JobObserver, ModuleContext, Middleware, MiddlewareOptions } from './module.js';
import type { QueueFacade } from './queue-facade.js';
import { KIT_CAPABILITIES, type PlannedModule } from './resolve.js';
import type { AuthMode, ContractLike, RouteDefinition, RouteDescription } from './route-types.js';
import { mountPath, mountRoute, type RouteEnv } from './routes.js';
import { parseSchedule, type Scheduler } from './schedule.js';

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const AUTH_MODES: readonly string[] = ['required', 'optional', 'public'];
const PERMISSION = /^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/;

export type UpgradeVerify = (
  headers: Record<string, unknown>,
  url: string
) => boolean | Promise<boolean>;

export interface Kernel {
  process: StackProcess;
  app: Moro;
  db: StackDb;
  capabilities: Partial<Capabilities>;
  facade: QueueFacade;
  events: EventRuntime;
  scheduler: Scheduler;
  authorize: Authorize;
  knownPermissions: ReadonlySet<string>;
  /** Upgrade hooks from every module; the app's one verifier reads this list. */
  upgradeHooks: Array<{ prefix: string; verify: UpgradeVerify }>;
  shutdownHooks: Array<{ module: string; fn: () => void | Promise<void> }>;
  routeEnv: RouteEnv;
  /** Every route registered so far by any module, in registration order. */
  routes: RouteDescription[];
  /** App-wide middleware as modules registered it; the kit hands it to the app, in order, once every module is set up. */
  middleware: Array<{ fn: Middleware; first: boolean }>;
  /** Installed module that provides each capability (every installed module, whichever process it runs in). */
  providers: ReadonlyMap<CapabilityName, string>;
  production: boolean;
  jobObservers: JobObserver[];
  now: () => number;
  /** The module that supplied the queue; null while the in-memory queue is in use. */
  queueProvidedBy: string | null;
  /** True when this process runs subscribers, jobs and workers (a worker, or a dev api). */
  background: boolean;
  logFor(module: string): KitLogger;
}

export function buildContext(
  kernel: Kernel,
  planned: PlannedModule,
  env: Record<string, string>,
  options: unknown
): ModuleContext {
  const { manifest } = planned;
  const name = manifest.name;
  const log = kernel.logFor(name);
  const fail = (what: string): never => {
    throw new Error(`Module "${name}" ${what}`);
  };
  const prefixed = (kind: string, value: string) => {
    if (!value.startsWith(`${name}.`)) fail(`${kind} "${value}" must start with "${name}."`);
  };

  // The events capability a module sees refuses names that belong to another module.
  const scopedEvents: EventsCapability = {
    async emit(tx, event, payload) {
      prefixed('emits event', event);
      return kernel.events.capability.emit(tx, event, payload);
    },
  };
  // A module sees the queue only through its own names; `stack.` is the kit's, and only the
  // kit starts and stops the queue.
  const checkQueueName = (value: string) => {
    if (value.startsWith('stack.')) fail(`queue name "${value}" is reserved for the kit`);
    prefixed('queue name', value);
  };
  const scopedQueue: QueueCapability = {
    async enqueue(jobName, payload, options) {
      checkQueueName(jobName);
      return kernel.facade.enqueue(jobName, payload, options);
    },
    process(jobName, handler, options) {
      checkQueueName(jobName);
      kernel.facade.process(jobName, handler, options);
    },
    async start() {
      fail('cannot start the queue; the kit does that');
    },
    async stop() {
      fail('cannot stop the queue; the kit does that');
    },
  };
  // Other modules define rooms only under their own name; `user` and `org` belong to the
  // realtime module. The module that provides realtime sees the real object.
  const scopeRealtime = (real: RealtimeCapability): RealtimeCapability => ({
    publish: (room, event, data) => real.publish(room, event, data),
    defineRoom(prefix, authorize) {
      if (prefix === 'user' || prefix === 'org') {
        fail(`cannot define rooms with the prefix "${prefix}"; it belongs to the realtime module`);
      }
      if (prefix !== name) fail(`room prefix "${prefix}" must be "${name}"`);
      real.defineRoom(prefix, authorize);
    },
  });
  const read = <K extends CapabilityName>(cap: K): Capabilities[K] | undefined => {
    if (cap === 'events') return scopedEvents as Capabilities[K];
    if (cap === 'queue') return scopedQueue as Capabilities[K];
    const real = kernel.capabilities[cap];
    if (cap === 'realtime' && real && !manifest.provides.includes('realtime')) {
      return scopeRealtime(real as RealtimeCapability) as Capabilities[K];
    }
    return real;
  };

  // Anything unrecognised must stop boot: an unknown `auth` would otherwise be served public.
  const checkRoute = (
    label: string,
    r: { method: unknown; path: unknown; auth?: unknown; permission?: unknown }
  ): AuthMode => {
    if (!HTTP_METHODS.includes(r.method as string)) {
      fail(
        `route ${label}: method ${JSON.stringify(r.method)} must be one of ${HTTP_METHODS.join(', ')}`
      );
    }
    if (typeof r.path !== 'string' || !r.path.startsWith('/')) {
      fail(`route ${label}: path ${JSON.stringify(r.path)} must start with "/"`);
    }
    if (r.auth !== undefined && !AUTH_MODES.includes(r.auth as AuthMode)) {
      fail(
        `route ${label}: auth ${JSON.stringify(r.auth)} must be 'required', 'optional' or 'public'`
      );
    }
    if (
      r.permission !== undefined &&
      (typeof r.permission !== 'string' || !PERMISSION.test(r.permission))
    ) {
      fail(
        `route ${label}: permission ${JSON.stringify(r.permission)} must look like "resource:action"`
      );
    }
    return (r.auth as AuthMode | undefined) ?? 'required';
  };

  const requireIdentity = (route: string, auth: string, permission: string | undefined) => {
    // A capability the module provides itself counts as available to it.
    const has = (list: readonly string[]) =>
      list.includes('identity') || manifest.provides.includes('identity');
    const needs = auth === 'required' || permission !== undefined;
    if (needs && !has(manifest.requires)) {
      const label = `route ${route} needs identity (auth "${auth}"${permission ? `, permission "${permission}"` : ''})`;
      if (!manifest.optional.includes('identity')) {
        fail(`${label}; list "identity" in requires or optional, or use auth: 'public'`);
      }
      // Optional identity: protecting the route needs a provider, and an unprotected route is
      // never the fallback, so the module has to register it only when one is installed.
      if (!kernel.capabilities.identity) {
        fail(
          `${label} but no installed module provides "identity"; register this route only when ctx.maybe('identity') is defined`
        );
      }
    }
    if (auth === 'optional' && !has([...manifest.requires, ...manifest.optional])) {
      fail(`route ${route} uses auth "optional"; list "identity" in requires or optional`);
    }
  };

  const mount = (route: Parameters<typeof mountRoute>[1]) => mountRoute(kernel.routeEnv, route);
  const moduleTitle = manifest.title ? { moduleTitle: manifest.title } : {};

  // Wraps a job handler so observers see it start, finish or fail. Observers never change the
  // outcome, and one that throws is logged and skipped.
  const observed =
    (jobName: string, handler: JobHandler): JobHandler =>
    async (job: Job) => {
      const notify = (call: (o: JobObserver) => void): void => {
        for (const o of kernel.jobObservers) {
          try {
            call(o);
          } catch (err) {
            log.error(`A job observer threw: ${describeError(err)}`);
          }
        }
      };
      if (kernel.jobObservers.length === 0) return handler(job);
      const begun = kernel.now();
      notify(o => o.started?.({ name: jobName, attempt: job.attempt }));
      try {
        await handler(job);
      } catch (error) {
        const durationMs = kernel.now() - begun;
        notify(o =>
          o.failed?.({
            name: jobName,
            attempt: job.attempt,
            durationMs,
            error,
            willRetry: job.maxAttempts !== undefined && job.attempt < job.maxAttempts,
          })
        );
        throw error;
      }
      const durationMs = kernel.now() - begun;
      notify(o => o.finished?.({ name: jobName, attempt: job.attempt, durationMs }));
    };

  return {
    module: name,
    process: kernel.process,
    options: options ?? Object.freeze({}),
    production: kernel.production,
    env,
    log,
    db: kernel.db,
    app: kernel.app,

    provide(cap, impl) {
      if (!manifest.provides.includes(cap))
        fail(`cannot provide "${cap}": it is not in its manifest's provides`);
      if (cap === 'db' || cap === 'events') fail(`cannot provide "${cap}": the kit creates it`);
      if (cap === 'queue') {
        if (kernel.queueProvidedBy) fail('provided "queue" twice');
        kernel.facade.setTarget(impl as Capabilities['queue']);
        kernel.queueProvidedBy = name;
      } else {
        if (kernel.capabilities[cap]) fail(`provided "${cap}" twice`);
        kernel.capabilities[cap] = impl as never;
      }
    },

    use(cap) {
      if (
        !manifest.requires.includes(cap) &&
        !manifest.provides.includes(cap) &&
        !KIT_CAPABILITIES.includes(cap)
      ) {
        fail(`cannot use "${cap}": it is not in its manifest's requires`);
      }
      return (read(cap) ??
        fail(
          manifest.provides.includes(cap)
            ? `used its own "${cap}" before calling ctx.provide('${cap}', ...)`
            : `needs "${cap}" but it has not been provided`
        )) as Capabilities[typeof cap];
    },

    maybe(cap) {
      if (
        !manifest.optional.includes(cap) &&
        !manifest.provides.includes(cap) &&
        !KIT_CAPABILITIES.includes(cap)
      ) {
        fail(`cannot use "${cap}" with maybe(): it is not in its manifest's optional`);
      }
      return read(cap);
    },

    onUpgrade(pathPrefix, verify) {
      const own = `/api/${name}`;
      if (pathPrefix !== own && !pathPrefix.startsWith(`${own}/`)) {
        fail(`onUpgrade prefix "${pathPrefix}" must be "${own}" or below it`);
      }
      if (typeof verify !== 'function') fail('onUpgrade needs a verify function');
      if (kernel.process !== 'api' && kernel.process !== 'realtime') return;
      kernel.upgradeHooks.push({ prefix: pathPrefix, verify });
    },

    middleware(fn: Middleware, middlewareOptions?: MiddlewareOptions) {
      if (kernel.process !== 'api') return;
      if (typeof fn !== 'function' || fn.length < 3) fail('middleware must be (req, res, next)');
      kernel.middleware.push({ fn, first: middlewareOptions?.first === true });
    },

    providerOf: cap => kernel.providers.get(cap),

    onJob(observer: JobObserver) {
      if (!observer || typeof observer !== 'object') fail('onJob needs an observer object');
      kernel.jobObservers.push(observer);
    },

    route(def: RouteDefinition) {
      const auth = checkRoute(`${def.method} ${def.path}`, def);
      requireIdentity(`${def.method} ${def.path}`, auth, def.permission);
      if (def.permission)
        assertKnownPermission(
          kernel.knownPermissions,
          def.permission,
          `Module "${name}" route ${def.method} ${def.path}`
        );
      kernel.routes.push(
        Object.freeze({
          module: name,
          ...moduleTitle,
          method: def.method,
          path: mountPath(name, def.path),
          auth,
          ...(def.permission ? { permission: def.permission } : {}),
        })
      );
      if (kernel.process !== 'api') return;
      mount({
        method: def.method,
        module: name,
        path: def.path,
        auth,
        permission: def.permission,
        call: req => def.handler(req),
      });
    },

    routes(contract: ContractLike, handlers: Record<string, unknown>) {
      if (contract.module !== name) fail(`was given the contract of module "${contract.module}"`);
      for (const [event, schema] of Object.entries(contract.events ?? {})) {
        prefixed('contract event', event);
        kernel.events.registerSchema(event, schema);
      }
      const keys = Object.keys(contract.routes);
      const missing = keys.filter(k => typeof handlers[k] !== 'function');
      const extra = Object.keys(handlers).filter(k => !keys.includes(k));
      if (missing.length > 0) fail(`has no handler for contract routes: ${missing.join(', ')}`);
      if (extra.length > 0) fail(`has handlers that are not contract routes: ${extra.join(', ')}`);
      for (const key of keys) {
        const r = contract.routes[key];
        const auth = checkRoute(`${key} (${r.method} ${r.path})`, r);
        requireIdentity(`${key} (${r.method} ${r.path})`, auth, r.permission);
        if (r.permission)
          assertKnownPermission(
            kernel.knownPermissions,
            r.permission,
            `Module "${name}" route ${key}`
          );
      }
      for (const key of keys) {
        const r = contract.routes[key];
        kernel.routes.push(
          Object.freeze({
            module: name,
            ...moduleTitle,
            method: r.method,
            path: mountPath(name, r.path),
            auth: r.auth ?? 'required',
            ...(r.permission ? { permission: r.permission } : {}),
            name: key,
            ...(r.params ? { params: r.params } : {}),
            ...(r.query ? { query: r.query } : {}),
            ...(r.body ? { body: r.body } : {}),
            ...(r.response ? { response: r.response } : {}),
          })
        );
      }
      if (kernel.process !== 'api') return;
      for (const key of keys) {
        const r = contract.routes[key];
        const handler = handlers[key] as (input: unknown) => unknown;
        mount({
          method: r.method,
          module: name,
          path: r.path,
          auth: r.auth ?? 'required',
          permission: r.permission,
          params: r.params,
          query: r.query,
          body: r.body,
          response: r.response,
          call: (req: StackRequest, input) => handler({ req, ...input }),
        });
      }
    },

    on(event, handler) {
      if (!kernel.background) return;
      kernel.events.subscribe(name, event, handler);
    },

    job(jobName, schedule, handler) {
      prefixed('job', jobName);
      const parsed = parseSchedule(schedule);
      if (!kernel.background) return;
      kernel.scheduler.add(jobName, parsed);
      // One at a time: a slow run must not overlap the next tick of the same job.
      kernel.facade.process(jobName, observed(jobName, handler), { concurrency: 1 });
    },

    worker(queueName, handler, options) {
      prefixed('queue', queueName);
      if (!kernel.background) return;
      kernel.facade.process(queueName, observed(queueName, handler), options);
    },

    describeRoutes: () => [...kernel.routes],

    authorize: kernel.authorize,

    onShutdown(fn) {
      kernel.shutdownHooks.push({ module: name, fn });
    },
  } as ModuleContext;
}
