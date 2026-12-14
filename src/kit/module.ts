// `defineModule` and the context a module's `setup` receives; see docs/spec/kit.md.
import type { Moro } from '@morojs/moro';
import type { z } from 'zod';
import type {
  Capabilities,
  CapabilityName,
  EventHandler,
  JobHandler,
  ProcessOptions,
  StackDb,
  StackRequest,
} from './capabilities.js';
import type { KitLogger } from './logger.js';
import type { StackProcess } from './manifest.js';
import type {
  ContractLike,
  RouteDefinition,
  RouteDescription,
  RouteHandlers,
} from './route-types.js';

export type Schedule = { every: string } | { cron: string };

export type Middleware = (req: any, res: any, next: (err?: unknown) => void) => unknown;

/** The options of a module that declares none: an empty object with no readable keys. */
export type NoOptions = Readonly<Record<never, never>>;

/** What `ctx.onJob` calls around every job handler of every module, in the worker. */
export interface JobObserver {
  /** A handler is about to run. */
  started?(event: { name: string; attempt: number }): void;
  /** The handler returned. */
  finished?(event: { name: string; attempt: number; durationMs: number }): void;
  /**
   * The handler threw. `willRetry` is true when the queue will run the job again; it is false
   * when the job is out of attempts, and also when the queue does not report `maxAttempts`.
   */
  failed?(event: {
    name: string;
    attempt: number;
    durationMs: number;
    error: unknown;
    willRetry: boolean;
  }): void;
}

export interface MiddlewareOptions {
  /**
   * Run before every middleware registered without `first`, whichever module registers it and
   * whenever. Among `first` middleware, and among the others, registration order is kept.
   */
  first?: boolean;
}

export interface ModuleContext<Options = NoOptions> {
  /** The module's name. */
  readonly module: string;
  /**
   * This module's options from the app's `config.modules[<name>]`, parsed by the schema the
   * module passed to `defineModule` (defaults applied). A frozen empty object when it has none.
   */
  readonly options: Readonly<Options>;
  /** Which process this is. */
  readonly process: StackProcess;
  /** This module's declared env keys, validated, defaults applied. */
  readonly env: Readonly<Record<string, string>>;
  readonly log: KitLogger;
  /** True when the stack's environment has `NODE_ENV=production`. */
  readonly production: boolean;
  readonly db: StackDb;
  /** The MoroJS app, as an escape hatch. */
  readonly app: Moro;

  /** Supplies a capability; only names in the manifest's `provides` are allowed. */
  provide<K extends CapabilityName>(name: K, impl: Capabilities[K]): void;
  /** A capability from `requires` (or `db`, `queue`, `events`); throws if not declared. */
  use<K extends CapabilityName>(name: K): Capabilities[K];
  /** A capability from `optional`; `undefined` when no installed module provides it. */
  maybe<K extends CapabilityName>(name: K): Capabilities[K] | undefined;

  /**
   * App-wide `(req, res, next)` middleware. `api` only. The order is: every `first` middleware
   * in registration order, then every other in registration order (modules set up in
   * dependency order, alphabetical among independent ones), then the routes.
   */
  middleware(fn: Middleware, options?: MiddlewareOptions): void;
  /** The name of the installed module that provides a capability, or `undefined`. */
  providerOf(capability: CapabilityName): string | undefined;
  /**
   * Observes every job handler registered by any module with `ctx.job` or `ctx.worker`, in the
   * worker process. Observers cannot change the outcome; one that throws is logged and ignored.
   */
  onJob(observer: JobObserver): void;
  /** One route under `/api/<module>`. `api` only. */
  route(def: RouteDefinition): void;
  /** Every route of a contract; a missing, extra or mistyped handler is a compile error. */
  routes<C extends ContractLike, H extends RouteHandlers<C>>(
    contract: C,
    handlers: H & Record<Exclude<keyof H, keyof C['routes']>, never>
  ): void;

  /**
   * Decides WebSocket upgrades before the socket opens. `pathPrefix` must be `/api/<module>` or
   * below it; the hook whose prefix matches the upgrade path (the longest one, on a path-segment
   * boundary) runs with the request headers and URL. A false result or a throw refuses the
   * upgrade with HTTP 401; a path with no hook is upgraded. `api` and `realtime` only.
   */
  onUpgrade(
    pathPrefix: string,
    verify: (headers: Record<string, unknown>, url: string) => boolean | Promise<boolean>
  ): void;

  /** Subscribes to an event. `worker` only. */
  on(event: string, handler: EventHandler): void;
  /** A scheduled job. `worker` only. */
  job(name: string, schedule: Schedule, handler: JobHandler): void;
  /** A queue processor. `worker` only. */
  worker(name: string, handler: JobHandler, options?: ProcessOptions): void;

  /**
   * Every route registered so far, across all modules, in registration order. Call it when a
   * request arrives (or after boot), not from `setup`: by then every module has registered its
   * routes, so the table is complete. Each call returns a fresh snapshot.
   */
  describeRoutes(): readonly RouteDescription[];

  /** Throws 401 or 403 unless the caller holds the permission. */
  authorize(req: StackRequest, permission: string): Promise<void>;
  /** Runs when the process stops, in reverse setup order. */
  onShutdown(fn: () => void | Promise<void>): void;
}

export const MODULE_BRAND: unique symbol = Symbol.for('@morojs/stacks/module');

export interface ModuleDefinition<OptionsInput = unknown> {
  readonly [MODULE_BRAND]: true;
  /** The raw `module.json` value; the kit validates it in `createStack`. */
  readonly manifest: Readonly<Record<string, unknown>>;
  /** The schema of the module's options, when it declares any. */
  readonly options?: z.ZodType;
  setup(ctx: ModuleContext<any>): void | Promise<void>;
  /** Type-level only: what the module accepts as options (`never` when it declares none). */
  readonly '~optionsInput'?: [OptionsInput];
}

/** What a module accepts under `config.modules.<name>`; `never` when it declares no options. */
export type OptionsOf<D> = D extends { readonly '~optionsInput'?: [infer I] } ? I : never;

export interface ModuleInput {
  manifest: object;
  options?: undefined;
  setup(ctx: ModuleContext): void | Promise<void>;
}

export interface ModuleInputWithOptions<S extends z.ZodType> {
  manifest: object;
  /** Validates the app's `config.modules.<name>`; `ctx.options` is its output. */
  options: S;
  setup(ctx: ModuleContext<z.output<S>>): void | Promise<void>;
}

export function defineModule<S extends z.ZodType>(
  input: ModuleInputWithOptions<S>
): ModuleDefinition<z.input<S>>;
// eslint-disable-next-line no-redeclare
export function defineModule(input: ModuleInput): ModuleDefinition<never>;
// eslint-disable-next-line no-redeclare
export function defineModule(
  input: ModuleInput | ModuleInputWithOptions<z.ZodType>
): ModuleDefinition<never> {
  if (!input || typeof input.setup !== 'function' || !input.manifest) {
    throw new Error('defineModule needs { manifest, setup }');
  }
  if (input.options !== undefined && typeof (input.options as z.ZodType).safeParse !== 'function') {
    throw new Error('defineModule: options must be a zod schema');
  }
  return {
    [MODULE_BRAND]: true,
    manifest: input.manifest as Record<string, unknown>,
    ...(input.options ? { options: input.options as z.ZodType } : {}),
    setup: input.setup as ModuleDefinition['setup'],
  };
}

export function isModuleDefinition(value: unknown): value is ModuleDefinition {
  return !!value && typeof value === 'object' && (value as any)[MODULE_BRAND] === true;
}
