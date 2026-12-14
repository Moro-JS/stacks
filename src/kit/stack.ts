// `createStack`: turns a list of modules into a running MoroJS process; see docs/spec/kit.md.
import { createApp, type Moro, type MoroOptions } from '@morojs/moro';
import type { Capabilities, Dialect, StackDb } from './capabilities.js';
import { createAuthorizer, type Roles } from './authorize.js';
import { buildContext, type Kernel, type UpgradeVerify } from './context.js';
import { describeError } from './errors.js';
import { createEventRuntime } from './events.js';
import { HOST_ENV_KEYS, parseTrustProxy } from './env-keys.js';
import { createLogger, tagLogger, type KitLogger } from './logger.js';
import { realTimers, type Timers } from './manual-time.js';
import { createMemoryQueue } from './memory-queue.js';
import type { StackProcess } from './manifest.js';
import type { ModuleDefinition } from './module.js';
import { createQueueFacade } from './queue-facade.js';
import {
  checkCapabilities,
  loadModules,
  orderModules,
  resolveEnv,
  resolveOptions,
  runningIn,
  StackBootError,
  type Env,
} from './resolve.js';
import { registerHealth } from './health.js';
import { registerSession } from './session.js';
import { createScheduler } from './schedule.js';

/** The generated `@stack/db` namespace. */
export interface DbNamespace {
  createDb(
    url: string
  ):
    | { db: StackDb; close(): void | Promise<void> }
    | Promise<{ db: StackDb; close(): void | Promise<void> }>;
  dialect: Dialect;
  /** A trivial query; readiness reports 503 when it rejects. */
  ping?(db: StackDb): unknown;
}

export interface CreateStackOptions {
  process: StackProcess;
  modules: readonly ModuleDefinition[];
  db: DbNamespace;
  /** Role name to permission list; `'*'` grants everything. */
  roles?: Roles;
  /**
   * The app's configuration of installed modules (`apps/api/src/stack.config.ts`): each
   * module's options by module name. Optional; every module then runs on its defaults.
   */
  config?: { modules?: Record<string, unknown> };
  /** Defaults to `process.env`. */
  env?: Env;
  /** Options passed to MoroJS `createApp`. */
  moro?: MoroOptions;
  logger?: KitLogger;
  /** Check handler results against contract `response` schemas. Default: unless NODE_ENV is production. */
  checkResponses?: boolean;
  /** Clock and timers for the in-memory queue and the scheduler; injected by tests. */
  time?: { now: () => number; timers: Timers };
  /** How often the scheduler looks for a new tick. Default 1000 ms. */
  schedulePollMs?: number;
  /** How old a missed schedule tick may be and still run when a worker starts. Default: the interval (24 h for cron). */
  scheduleCatchUpMs?: number;
}

export interface Stack {
  app: Moro;
  /** Starts listening (and, in a worker, the queue and scheduler). */
  listen(port?: number): Promise<void>;
  /** Idempotent. */
  close(): Promise<void>;
  capabilities: Partial<Capabilities>;
}

/** A non-negative integer env value; a malformed one stops boot and names the key. */
function envMs(env: Env, key: 'SHUTDOWN_DELAY_MS' | 'SHUTDOWN_DRAIN_MS'): number {
  const raw = env[key] ?? HOST_ENV_KEYS[key].default;
  if (!/^\d+$/.test(raw.trim()) || !Number.isSafeInteger(Number(raw))) {
    throw new StackBootError('Invalid environment', [
      `${key} must be a non-negative integer number of milliseconds, got "${raw}"`,
    ]);
  }
  return Number(raw);
}

/** Largest incoming WebSocket message unless the host chose another. */
const MAX_WS_FRAME = 1024 * 1024;

export async function createStack(options: CreateStackOptions): Promise<Stack> {
  const env: Env = options.env ?? globalThis.process.env;
  const processName = options.process;
  const log = options.logger ?? createLogger('Stack');
  const logFor = (module: string) =>
    options.logger ? tagLogger(options.logger, module) : createLogger(module);
  const time = options.time ?? { now: Date.now, timers: realTimers };
  // A host that set `server.shutdown` itself keeps what it set. A worker has nothing routed to
  // it, so only the drain applies there.
  const hostServer = options.moro?.server as { trustProxy?: unknown } | undefined;
  let trustProxy: ReturnType<typeof parseTrustProxy> | undefined;
  if (hostServer?.trustProxy === undefined) {
    try {
      trustProxy = parseTrustProxy(env.TRUST_PROXY);
    } catch (err) {
      throw new StackBootError('Invalid environment', [(err as Error).message]);
    }
  }
  const hostShutdown = (options.moro?.server as { shutdown?: { delay?: number; timeout?: number } })
    ?.shutdown;
  const drainMs = hostShutdown?.timeout ?? envMs(env, 'SHUTDOWN_DRAIN_MS');
  const delayMs =
    hostShutdown?.delay ?? (processName === 'worker' ? 0 : envMs(env, 'SHUTDOWN_DELAY_MS'));
  if (processName === 'worker') envMs(env, 'SHUTDOWN_DELAY_MS');

  // Steps 1-5: plan everything that can be checked before anything is created.
  const all = loadModules(options.modules);
  const queueHere = all.some(
    m => m.manifest.provides.includes('queue') && m.manifest.server.runs.includes(processName)
  );
  const memoryQueue = !queueHere;
  if (memoryQueue && env.NODE_ENV === 'production') {
    throw new StackBootError('Queue is not configured', [
      `no installed module provides "queue" for the ${processName} process; the in-memory queue loses jobs on exit and is not shared between processes, so it is refused when NODE_ENV is production. Install a queue provider (for example queue-db).`,
    ]);
  }
  // With no queue provider a lone api process is the whole development setup: it also runs
  // the subscribers, jobs and workers that would otherwise belong to the worker process.
  const background = processName === 'worker' || (memoryQueue && processName === 'api');
  const running = runningIn(
    all,
    memoryQueue && processName === 'api' ? ['api', 'worker'] : [processName]
  );
  const providers = checkCapabilities(all, running, processName);
  const order = orderModules(running, providers);
  const moduleEnv = resolveEnv(order, env);
  // Parsed for every installed module, not only those this process runs, so a bad option stops
  // all processes the same way.
  const moduleOptions = resolveOptions(all, options.config);
  const platformPermissions = new Set(all.flatMap(m => m.manifest.platformPermissions));
  const knownPermissions = new Set([
    ...all.flatMap(m => m.manifest.permissions),
    ...platformPermissions,
  ]);

  // Step 6: the app and the capabilities the kit builds.
  // The realtime module needs sockets, so the kit turns them on for it without asking the host
  // app to; what the host configured always wins. Frames are capped at 1 MiB unless it chose.
  const upgradeHooks: Array<{ prefix: string; verify: UpgradeVerify }> = [];
  const hostWs = options.moro?.websocket as Record<string, any> | undefined;
  const wantsSockets =
    processName !== 'worker' && all.some(m => m.manifest.provides.includes('realtime'));
  const websocketEnabled = hostWs?.enabled ?? wantsSockets;
  const moroOptions: MoroOptions = {
    ...options.moro,
    server: {
      ...options.moro?.server,
      ...(trustProxy !== undefined ? { trustProxy } : {}),
      shutdown: { ...hostShutdown, delay: delayMs, timeout: drainMs },
    } as MoroOptions['server'],
  };
  if (websocketEnabled) {
    const hostVerify = hostWs?.options?.verifyClient;
    // The native engine (no adapter named) caps messages with server.limits.wsMaxMessageSize and
    // warns about maxPayloadLength; the ws and Socket.IO adapters read maxPayloadLength instead.
    const nativeEngine = hostWs?.adapter === undefined || hostWs.adapter === 'uws';
    const hostSetCap =
      hostWs?.options?.maxPayloadLength !== undefined ||
      (options.moro?.server as { limits?: { wsMaxMessageSize?: unknown } } | undefined)?.limits
        ?.wsMaxMessageSize !== undefined;
    const engineCap = nativeEngine && !hostSetCap;
    const capOption = nativeEngine ? {} : { maxPayloadLength: MAX_WS_FRAME };
    // One verifier for the whole app: the module hook for the path, then the host's own.
    const verifyClient = async (info: { req: any; [key: string]: unknown }) => {
      const url = String(info.req?.url ?? '');
      const pathname = url.split('?')[0];
      let hook: (typeof upgradeHooks)[number] | undefined;
      for (const h of upgradeHooks) {
        const matches = pathname === h.prefix || pathname.startsWith(`${h.prefix}/`);
        if (matches && (!hook || h.prefix.length > hook.prefix.length)) hook = h;
      }
      if (hook) {
        try {
          if (!(await hook.verify(info.req?.headers ?? {}, url))) return false;
        } catch (err) {
          log.debug(`Upgrade hook for ${hook.prefix} threw: ${describeError(err)}`);
          return false;
        }
      }
      return typeof hostVerify === 'function' ? hostVerify(info) : true;
    };
    (moroOptions as Record<string, unknown>).websocket = {
      ...hostWs,
      enabled: true,
      options: { ...capOption, ...hostWs?.options, verifyClient },
    };
    if (engineCap) {
      const server = moroOptions.server as { limits?: Record<string, unknown> };
      server.limits = { wsMaxMessageSize: MAX_WS_FRAME, ...server.limits };
    }
  }
  const app = await createApp(moroOptions);
  const dbHandle = await Promise.resolve(options.db.createDb(env.DATABASE_URL as string)).catch(
    async err => {
      await app.close().catch(() => undefined);
      throw err;
    }
  );

  const capabilities: Partial<Capabilities> = {
    db: { db: dbHandle.db, dialect: options.db.dialect },
  };
  const facade = createQueueFacade();
  capabilities.queue = facade;
  if (memoryQueue) {
    facade.setTarget(createMemoryQueue({ now: time.now, timers: time.timers }));
    log.warn(
      `No module provides "queue"; using the in-memory queue, which is only suitable for a single process${
        processName === 'api'
          ? '. This api process also runs subscribers, jobs and workers itself, so one process is a complete development setup'
          : ''
      }`
    );
  }
  const events = createEventRuntime(facade, log);
  capabilities.events = events.capability;
  const scheduler = createScheduler({
    queue: facade,
    now: time.now,
    timers: time.timers,
    log,
    pollMs: options.schedulePollMs,
    catchUpMs: options.scheduleCatchUpMs,
  });

  const authorize = createAuthorizer({
    roles: options.roles ?? {},
    known: knownPermissions,
    platform: platformPermissions,
    capabilities,
    log,
  });
  const shutdownHooks: Kernel['shutdownHooks'] = [];
  let closing = false;
  let closed: Promise<void> | null = null;
  let listening = false;
  const appClose = app.close.bind(app);

  const kernel: Kernel = {
    process: processName,
    app,
    db: dbHandle.db,
    capabilities,
    facade,
    events,
    scheduler,
    authorize,
    knownPermissions,
    upgradeHooks,
    shutdownHooks,
    routes: [],
    middleware: [],
    providers: new Map(
      all.flatMap(m => m.manifest.provides.map(cap => [cap, m.manifest.name] as const)).reverse()
    ),
    production: env.NODE_ENV === 'production',
    jobObservers: [],
    now: time.now,
    queueProvidedBy: null,
    background,
    logFor,
    routeEnv: {
      app,
      capabilities,
      authorize,
      log,
      checkResponses: options.checkResponses ?? env.NODE_ENV !== 'production',
    },
  };

  // Stop taking requests and drain them first, so nothing in flight meets a resource that a
  // later step has already released; then the queue, the modules' hooks, the database.
  const close = (): Promise<void> => {
    closed ??= (async () => {
      closing = true;
      scheduler.stop();
      await appClose().catch(err => log.error(`App did not close cleanly: ${describeError(err)}`));
      // Running job handlers get the drain time; after that the queue stop is abandoned.
      let giveUp: ReturnType<typeof setTimeout> | undefined;
      const gaveUp = new Promise<void>(resolve => {
        giveUp = setTimeout(() => {
          log.warn(`Queue did not stop within ${drainMs} ms; shutting down anyway`);
          resolve();
        }, drainMs);
        giveUp.unref?.();
      });
      await Promise.race([
        facade.stop().catch(err => log.error(`Queue did not stop cleanly: ${describeError(err)}`)),
        gaveUp,
      ]);
      clearTimeout(giveUp);
      for (const hook of [...shutdownHooks].reverse()) {
        try {
          await hook.fn();
        } catch (err) {
          log.error(`Shutdown hook of module "${hook.module}" failed: ${describeError(err)}`);
        }
      }
      await Promise.resolve(dbHandle.close()).catch(err =>
        log.error(`Database did not close cleanly: ${describeError(err)}`)
      );
    })();
    return closed;
  };
  // MoroJS calls `close()` itself on SIGINT/SIGTERM; route that through the same sequence.
  (app as { close: () => Promise<void> }).close = close;

  // Step 7: set modules up in order.
  try {
    for (const planned of order) {
      const name = planned.manifest.name;
      const ctx = buildContext(kernel, planned, moduleEnv.get(name)!, moduleOptions.get(name));
      try {
        await planned.definition.setup(ctx);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes(`"${name}"`)) throw err;
        throw new Error(`Module "${name}" failed during setup: ${message}`, { cause: err });
      }
      for (const cap of planned.manifest.provides) {
        const supplied =
          cap === 'db' || (cap === 'queue' ? kernel.queueProvidedBy === name : capabilities[cap]);
        if (!supplied) {
          throw new Error(
            `Module "${name}" lists "${cap}" in provides but never called ctx.provide('${cap}', ...)`
          );
        }
      }
    }
    // Middleware goes to the app now, every module being set up: the ones that asked to run
    // first, then the others, each group in registration order.
    for (const { fn } of [
      ...kernel.middleware.filter(m => m.first),
      ...kernel.middleware.filter(m => !m.first),
    ]) {
      try {
        await app.use(fn);
      } catch (err) {
        log.error(`Could not register middleware: ${describeError(err)}`);
      }
    }
    if (background) events.registerProcessors();
    facade.flush();
  } catch (err) {
    await close();
    throw err;
  }

  // Step 8: health routes.
  registerHealth(app, {
    ping: () => options.db.ping?.(dbHandle.db),
    isClosing: () => closing || app.isShuttingDown,
  });
  registerSession(app, {
    roles: options.roles ?? {},
    capabilities,
    scope: { platform: platformPermissions, known: knownPermissions },
    log,
  });

  return {
    app,
    capabilities,
    close,
    async listen(port) {
      if (listening) throw new Error('listen() was already called');
      listening = true;
      const fromEnv = Number(env[processName === 'worker' ? 'HEALTH_PORT' : 'PORT']);
      const chosen = port ?? (fromEnv > 0 ? fromEnv : processName === 'worker' ? 3001 : 3000);
      await new Promise<void>((resolve, reject) => {
        try {
          app.listen(chosen, () => resolve());
        } catch (err) {
          reject(err);
        }
      });
      if (background) {
        await facade.start();
        scheduler.start();
      }
    },
  };
}
