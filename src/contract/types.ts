// The Stack Contract — the formal anatomy every Moro stack implements.
//
// A "stack" is a named, opinionated, end-to-end-tested composition of MoroJS
// modules that boots into a working slice of an app. This file defines the
// shared shape so that stacks are interchangeable, introspectable (for docs +
// `eject`), and composable (auth + realtime, etc.).
import type { Moro } from '@morojs/moro';

/**
 * Runtimes a stack can target. Mirrors MoroJS's `RuntimeType`. A stack declares
 * which of these it supports so the CLI/preset can warn on an unsupported combo
 * (e.g. a websocket stack on an edge runtime).
 */
export type StackRuntime = 'node' | 'vercel-edge' | 'aws-lambda' | 'cloudflare-workers';

/** Broad grouping used purely for docs/catalog presentation. */
export type StackCategory = 'core' | 'auth' | 'data' | 'realtime' | 'infra' | 'api';

/**
 * Minimal structured logger handed to a stack's `setup`. Backed by MoroJS's own
 * framework logger so stack output is consistent with the rest of the app.
 */
export interface StackLogger {
  info(message: string, ...meta: unknown[]): void;
  warn(message: string, ...meta: unknown[]): void;
  error(message: string, ...meta: unknown[]): void;
  debug(message: string, ...meta: unknown[]): void;
}

/**
 * The context a stack's `setup` receives. Everything a stack needs to wire
 * itself into an app: the app instance, the fully-resolved config (defaults +
 * user overrides), a scoped logger, and the active runtime.
 */
export interface StackContext<TConfig> {
  app: Moro;
  config: TConfig;
  logger: StackLogger;
  runtime: StackRuntime;
}

/**
 * A single peer dependency a stack pulls in. Consistent with MoroJS's
 * `peerDependenciesMeta` pattern — every integration lib is optional and only
 * required if the relevant stack/option is used.
 */
export interface StackPeerDependency {
  /** npm package name, e.g. `pg`, `resend`, `socket.io`. */
  name: string;
  /** semver range to install. */
  version: string;
  /** Why this stack needs it (shown in docs + install hints). */
  reason: string;
}

/**
 * Static, config-independent identity of a stack. Used for the catalog/registry.
 */
export interface StackMeta {
  /** Short id, e.g. `api`, `auth`, `saas`. */
  name: string;
  /** semver of the stack's wiring. */
  version: string;
  /** One-line summary. */
  description: string;
  /** The job-to-be-done, one sentence. */
  jobToBeDone: string;
  /** Catalog grouping. */
  category: StackCategory;
  /** Runtimes this stack supports. */
  runtimes: StackRuntime[];
}

/**
 * A full, config-aware description of a stack instance — what it composes, which
 * peers it needs, what it provides. Powers `--describe`, docs generation, and
 * the `eject` command.
 */
export interface StackDescription extends StackMeta {
  /** Human-readable list of the MoroJS capabilities this instance wires in. */
  composes: string[];
  /** Optional peer deps required given the resolved config. */
  peerDependencies: StackPeerDependency[];
  /** The resolved config (defaults + overrides) this instance will apply. */
  config: Record<string, unknown>;
  /** Capabilities the stack exposes to the rest of the app (DI keys, helpers). */
  provides: string[];
}

/**
 * The thing you pass to `app.use(...)`. It is a function `(app) => Promise<void>`
 * (so MoroJS's `use()` runs it as a setup function) decorated with metadata so it
 * can also be introspected without booting an app.
 */
export interface StackInstance<TConfig = Record<string, unknown>> extends StackMeta {
  (app: Moro): Promise<void>;
  /** Fully-resolved config (defaults deep-merged with user overrides). */
  readonly config: TConfig;
  /** Capabilities exposed to the app. */
  readonly provides: string[];
  /** Full config-aware description (for docs/eject/CLI). */
  describe(): StackDescription;
  /** Marker so tooling can detect a stack instance. */
  readonly _morojsStack: true;
}

/**
 * The definition handed to {@link defineStack}. `TOptions` is the (partial) shape
 * a user passes; `TConfig` is the fully-resolved shape after defaults are applied
 * (often the same type with everything required).
 */
export interface StackDefinition<TOptions, TConfig = Required<TOptions>> {
  name: string;
  version: string;
  description: string;
  jobToBeDone: string;
  category: StackCategory;
  /** Runtimes supported. Defaults to `['node']` if omitted. */
  runtimes?: StackRuntime[];
  /**
   * Default config. Either a static object or a function of the user's partial
   * options (use the function form when one default depends on another option,
   * e.g. session cookie name derived from app name).
   */
  defaults: TConfig | ((options: TOptions) => TConfig);
  /**
   * Optional normalisation/validation run after defaults are merged. Throw here
   * for invalid combinations (principle: opinionated defaults, fully overridable,
   * but fail loud on genuinely broken config).
   */
  normalize?: (config: TConfig) => TConfig;
  /** Human-readable list of composed capabilities (may depend on config). */
  composes: string[] | ((config: TConfig) => string[]);
  /** Peer deps required for the resolved config. */
  peerDependencies?: StackPeerDependency[] | ((config: TConfig) => StackPeerDependency[]);
  /** Capabilities exposed to the app (DI keys, helpers). */
  provides?: string[] | ((config: TConfig) => string[]);
  /** The wiring. Registers modules, middleware, DB, auth, etc. on `ctx.app`. */
  setup: (ctx: StackContext<TConfig>) => void | Promise<void>;
}

/** Factory produced by {@link defineStack}: `options -> StackInstance`. */
export type StackFactory<TOptions, TConfig = Required<TOptions>> = (
  options?: TOptions
) => StackInstance<TConfig>;
