// `defineModule` and the context a module's `setup` receives; see docs/spec/kit.md.
import type { Moro } from '@morojs/moro';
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
import type { ContractLike, RouteDefinition, RouteHandlers } from './route-types.js';

export type Schedule = { every: string } | { cron: string };

export type Middleware = (req: any, res: any, next: (err?: unknown) => void) => unknown;

export interface ModuleContext {
  /** The module's name. */
  readonly module: string;
  /** Which process this is. */
  readonly process: StackProcess;
  /** This module's declared env keys, validated, defaults applied. */
  readonly env: Readonly<Record<string, string>>;
  readonly log: KitLogger;
  readonly db: StackDb;
  /** The MoroJS app, as an escape hatch. */
  readonly app: Moro;

  /** Supplies a capability; only names in the manifest's `provides` are allowed. */
  provide<K extends CapabilityName>(name: K, impl: Capabilities[K]): void;
  /** A capability from `requires` (or `db`, `queue`, `events`); throws if not declared. */
  use<K extends CapabilityName>(name: K): Capabilities[K];
  /** A capability from `optional`; `undefined` when no installed module provides it. */
  maybe<K extends CapabilityName>(name: K): Capabilities[K] | undefined;

  /** App-wide `(req, res, next)` middleware. `api` only. */
  middleware(fn: Middleware): void;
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

  /** Throws 401 or 403 unless the caller holds the permission. */
  authorize(req: StackRequest, permission: string): Promise<void>;
  /** Runs when the process stops, in reverse setup order. */
  onShutdown(fn: () => void | Promise<void>): void;
}

export const MODULE_BRAND: unique symbol = Symbol.for('@morojs/stacks/module');

export interface ModuleDefinition {
  readonly [MODULE_BRAND]: true;
  /** The raw `module.json` value; the kit validates it in `createStack`. */
  readonly manifest: Readonly<Record<string, unknown>>;
  setup(ctx: ModuleContext): void | Promise<void>;
}

export interface ModuleInput {
  manifest: object;
  setup(ctx: ModuleContext): void | Promise<void>;
}

export function defineModule(input: ModuleInput): ModuleDefinition {
  if (!input || typeof input.setup !== 'function' || !input.manifest) {
    throw new Error('defineModule needs { manifest, setup }');
  }
  return {
    [MODULE_BRAND]: true,
    manifest: input.manifest as Record<string, unknown>,
    setup: input.setup,
  };
}

export function isModuleDefinition(value: unknown): value is ModuleDefinition {
  return !!value && typeof value === 'object' && (value as any)[MODULE_BRAND] === true;
}
