// The capabilities a module can provide or require. Names and shapes are owned by the kit and
// versioned with it; see docs/spec/capabilities.md.

/**
 * Types supplied by the project. The generated `@stack/db` package augments this interface with
 * the project's Drizzle database and transaction types, so `ctx.db` is typed without casts:
 *
 *   declare module '@morojs/stacks/kit' {
 *     interface StackTypes { db: Db; tx: Tx }
 *   }
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface StackTypes {}

export type StackDb = StackTypes extends { db: infer D } ? D : unknown;
export type StackTx = StackTypes extends { tx: infer T } ? T : unknown;
export type StackDbOrTx = StackDb | StackTx;

export type Dialect = 'postgres' | 'mysql' | 'sqlite';

/** A MoroJS request. Kept loose so the kit's types do not depend on the framework's internals. */
export type StackRequest = {
  headers: Record<string, unknown>;
  params?: Record<string, string>;
  query?: Record<string, unknown>;
  body?: unknown;
  /**
   * The error behind an unexpected 500, set (non-enumerable) just before the generic response
   * is sent, so a middleware listening for the response to finish can record it. Never sent to
   * the client.
   */
  stackError?: unknown;
  [key: string]: any;
};

// ---- db -------------------------------------------------------------------------------------

export interface DbCapability {
  db: StackDb;
  dialect: Dialect;
}

// ---- identity ---------------------------------------------------------------------------------

export interface IdentityUser {
  id: string;
  email: string;
  name: string | null;
}

export interface Identity {
  isAuthenticated: boolean;
  user: IdentityUser | null;
}

export interface AuthenticatedIdentity {
  isAuthenticated: true;
  user: IdentityUser;
}

export interface IdentityCapability {
  /** Who is making the request. Never throws. */
  get(req: StackRequest): Identity;
  /** Throws a 401 when nobody is signed in. */
  require(req: StackRequest): AuthenticatedIdentity;
  getUser(id: string): Promise<IdentityUser | null>;
  getUsers(ids: readonly string[]): Promise<IdentityUser[]>;
  /**
   * Who a set of request headers belongs to, for transports that do not pass through HTTP
   * middleware (a WebSocket handshake). Never throws; a provider without it cannot be used
   * with realtime.
   */
  authenticate?(headers: Record<string, unknown>): Promise<Identity>;
  /** A role held by the user outside any organization, when the provider has one. */
  getRole?(req: StackRequest): Promise<string | null> | string | null;
}

// ---- tenant -----------------------------------------------------------------------------------

export interface TenantContext {
  orgId: string;
  role: string;
}

export interface TenantCapability {
  get(req: StackRequest): TenantContext | null;
  /** Throws a 403 when the request is not for an organization the caller belongs to. */
  require(req: StackRequest): TenantContext;
  /** The user's role in an organization, or `null` when they are not a member. */
  roleIn?(userId: string, orgId: string): Promise<string | null>;
}

// ---- queue ------------------------------------------------------------------------------------

export interface EnqueueOptions {
  /** Enqueue inside this transaction: the job exists only if it commits. */
  tx?: StackTx;
  /** Earliest time the job may run. Default: now. */
  runAt?: Date;
  /** Makes the enqueue idempotent: a second enqueue with the same key is a no-op. */
  dedupeKey?: string;
  /** Default 5. */
  maxAttempts?: number;
}

export interface Job<T = unknown> {
  id: string;
  name: string;
  payload: T;
  /** 1 on the first run. */
  attempt: number;
  /** How many attempts the job gets in all, when the queue says (`attempt < maxAttempts` means a failure is retried). */
  maxAttempts?: number;
}

export type JobHandler<T = unknown> = (job: Job<T>) => Promise<void> | void;

export interface ProcessOptions {
  /** How many jobs of this name one worker runs at once. Default 5. */
  concurrency?: number;
}

export interface QueueCapability {
  /** `enqueued` is false when `dedupeKey` matched an existing job. */
  enqueue(
    name: string,
    payload: unknown,
    options?: EnqueueOptions
  ): Promise<{ id: string | null; enqueued: boolean }>;
  /** Registers the handler for a job name. Handlers run only after `start()`. */
  process(name: string, handler: JobHandler, options?: ProcessOptions): void;
  /** Begins claiming and running jobs. Called by the kit in worker processes only. */
  start(): Promise<void>;
  /** Stops claiming and waits for running handlers to finish. */
  stop(): Promise<void>;
}

// ---- events -----------------------------------------------------------------------------------

export interface StackEvent<T = unknown> {
  /** Stable across retries of one delivery; usable as an idempotency key. */
  deliveryId: string;
  name: string;
  payload: T;
  attempt: number;
}

export type EventHandler<T = unknown> = (event: StackEvent<T>) => Promise<void> | void;

export interface EventsCapability {
  /**
   * Emits inside the caller's transaction. Pass `null` only when there is genuinely no
   * transaction to join; the event can then be lost if the process dies before it is written.
   */
  emit(tx: StackTx | null, name: string, payload: unknown): Promise<void>;
}

// ---- mailer, cache, realtime, storage -----------------------------------------------------------

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface MailerCapability {
  send(message: MailMessage): Promise<void>;
}

export interface CacheIncrementOptions {
  /** What to add; a safe integer, default 1 (negative values count down). */
  by?: number;
  /**
   * Seconds until the key expires, set only when this call creates the key: a fixed window that
   * starts at the first increment and is not extended by later ones.
   */
  ttlSeconds?: number;
}

export interface CacheCapability {
  get<T = unknown>(key: string): Promise<T | null>;
  set(key: string, value: unknown, ttlSeconds?: number): Promise<void>;
  delete(key: string): Promise<void>;
  /**
   * Atomically adds `by` (default 1) to the integer at `key`, creating it from 0, and returns
   * the new value. Atomic across every replica that shares the provider. Optional because a
   * cache provider written for kit 1.0 does not have it: check before relying on it. Throws a
   * TypeError when the key holds something other than an integer.
   */
  increment?(key: string, options?: CacheIncrementOptions): Promise<number>;
}

export interface RealtimeCapability {
  /** Sends an event to every socket in a room, on every replica. */
  publish(room: string, event: string, data: unknown): Promise<void>;
  /**
   * Declares who may join rooms named `<prefix>:<rest>`. A module's own rooms use its name as
   * the prefix. Joining a room nobody has defined is refused.
   */
  defineRoom(
    prefix: string,
    authorize: (who: AuthenticatedIdentity, room: string) => boolean | Promise<boolean>
  ): void;
}

/** Messages between processes. Provided by a pub/sub provider; values are JSON. */
export interface PubSubCapability {
  publish(channel: string, message: unknown): Promise<void>;
  /** Resolves once subscribed, with a function that unsubscribes. */
  subscribe(channel: string, handler: (message: unknown) => void): Promise<() => Promise<void>>;
}

export interface SignedUrlOptions {
  /**
   * The file name a browser saves the download under, instead of one taken from the key. Line
   * breaks, quotes and path separators are removed before it reaches a header.
   */
  downloadName?: string;
}

export interface StorageCapability {
  put(key: string, body: Uint8Array, options?: { contentType?: string }): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  signedUrl(key: string, expiresInSeconds: number, options?: SignedUrlOptions): Promise<string>;
  /**
   * Removes the object and anything stored with it. Succeeds when the key does not exist. Optional
   * because a storage provider written for kit 1.0 does not have it: check before relying on it.
   */
  delete?(key: string): Promise<void>;
}

// ---- entitlements -------------------------------------------------------------------------------

/**
 * What the caller's plan allows. Provided by a billing module; other modules gate features on
 * it without knowing how plans are sold. The subject is the organization a request is for when
 * tenancy is installed, otherwise the signed-in user.
 */
export interface EntitlementsCapability {
  /** The plan name for this request's subject, e.g. `free`. */
  plan(req: StackRequest): Promise<string>;
  /** Whether the plan includes a feature. */
  has(req: StackRequest, feature: string): Promise<boolean>;
  /** Throws a 403 with code `plan_required` when the plan does not include the feature. */
  require(req: StackRequest, feature: string): Promise<void>;
  /** A numeric limit of the plan, or `null` when unlimited. */
  limit(req: StackRequest, name: string): Promise<number | null>;
}

// ---- the set ----------------------------------------------------------------------------------

export interface Capabilities {
  db: DbCapability;
  identity: IdentityCapability;
  tenant: TenantCapability;
  queue: QueueCapability;
  events: EventsCapability;
  mailer: MailerCapability;
  cache: CacheCapability;
  realtime: RealtimeCapability;
  storage: StorageCapability;
  entitlements: EntitlementsCapability;
  pubsub: PubSubCapability;
}

export type CapabilityName = keyof Capabilities;

export const CAPABILITY_NAMES: readonly CapabilityName[] = [
  'db',
  'identity',
  'tenant',
  'queue',
  'events',
  'mailer',
  'cache',
  'realtime',
  'storage',
  'entitlements',
  'pubsub',
];
