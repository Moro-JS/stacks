import { createAuthMiddleware, MoroJSAuth } from '@morojs/moro';
import { APIError, createAuthMiddleware as createHook, isAPIError } from 'better-auth/api';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { bearer } from 'better-auth/plugins/bearer';
import { dialect, type Db } from '@stack/db';
import * as schema from '@stack/db/schema/auth';
import type { AccountLock } from './account-lock.js';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '@modules/auth-contract';

export interface AuthMail {
  user: { email: string };
  /** Better Auth's own link, which goes to the api; the module links to its web pages instead. */
  url: string;
  /** The token inside that link. */
  token: string;
}

export interface SocialProviderKeys {
  clientId: string;
  clientSecret: string;
}

export interface CreateAuthOptions {
  db: Db;
  secret: string;
  /** The public origin of the app; OAuth redirect URIs and cookies are built from it. */
  baseURL: string;
  /** Origins allowed to call the state-changing routes. Default: the origin of `baseURL`. */
  trustedOrigins?: string[];
  requireEmailVerification?: boolean;
  /** A provider is enabled by being present here; the caller decides when its keys are complete. */
  socialProviders?: { github?: SocialProviderKeys; google?: SocialProviderKeys };
  /**
   * `window` is in seconds. `sensitiveMax` is the allowance for the routes Better Auth limits
   * more tightly on its own (sign-in, sign-up, password and email changes, reset and
   * verification mail); their windows stay as Better Auth sets them. Default: 10.
   */
  rateLimit?: { max: number; window: number; sensitiveMax?: number };
  /** Per-account throttling of password sign-in; without it only the per-address limiter runs. */
  accountLock?: AccountLock;
  /** Where Better Auth's own log lines go; without it Better Auth prints to the console. */
  log?: AuthLog;
  /** Called instead of sending: the module queues the message. */
  sendVerificationEmail?: (mail: AuthMail) => void | Promise<void>;
  sendResetPassword?: (mail: AuthMail) => void | Promise<void>;
  /** Runs right after a user row is inserted, outside any transaction. */
  onUserCreated?: (user: { id: string; email: string; name: string }) => void | Promise<void>;
}

// Better Auth's names for the three databases.
const PROVIDER = { postgres: 'pg', mysql: 'mysql', sqlite: 'sqlite' } as const;

type AuthConfig = Parameters<typeof createAuthMiddleware>[0];

export interface AuthLog {
  debug(message: string, ...meta: unknown[]): void;
  info(message: string, ...meta: unknown[]): void;
  warn(message: string, ...meta: unknown[]): void;
  error(message: string, ...meta: unknown[]): void;
}

// Better Auth logs these at warning level when a caller sends something wrong. They are normal
// input, anyone can flood them, and they say nothing about the health of the service, so they
// are kept at debug level. Everything else keeps the level Better Auth gave it.
const EXPECTED_FAILURES = new Set([
  'User not found',
  'Password not found',
  'Invalid password',
  'Reset Password: User not found',
  'Email is the same',
  'Invalid id token',
]);

function betterAuthLogger(log: AuthLog) {
  return {
    // Better Auth filters by this level before calling `log`; the module's logger filters after.
    level: 'debug' as const,
    log: (level: 'debug' | 'info' | 'warn' | 'error', message: string, ...meta: unknown[]) => {
      const as = level === 'warn' && EXPECTED_FAILURES.has(message) ? 'debug' : level;
      log[as](`[Better Auth] ${message}`, ...meta);
    },
  };
}

const SENSITIVE_PATHS = [
  '/sign-in/*',
  '/sign-up/*',
  '/change-password',
  '/change-email',
  '/request-password-reset',
  '/send-verification-email',
  '/forget-password',
  '/forget-password/*',
];

// The default allowance is 10 per window per client address and route (Better Auth's own is 3).
// The count is per address, not per account, so people behind one address (an office, a campus)
// share it: 3 per 10 seconds refused two colleagues registering one after the other. 10 per 10
// seconds still holds a script to about one guess a second from one address, which with
// password hashing that takes tens of milliseconds is no use for guessing, and an attacker who
// spreads guesses over many addresses is not stopped by any per-address number. Better Auth has
// no per-account limit (its limiter key is the address and the path), so none is on; an account
// lockout would need its own table and is not part of this module.
/** Keeps each sensitive route's window and replaces only how many requests it allows. */
function sensitiveRules(max: number) {
  return Object.fromEntries(
    SENSITIVE_PATHS.map(path => [
      path,
      (_req: Request, current: { window: number }) => ({ window: current.window, max }),
    ])
  );
}

const emailOf = (body: unknown): string | null => {
  const email = (body as { email?: unknown } | null | undefined)?.email;
  return typeof email === 'string' && email.trim() !== '' ? email : null;
};

/**
 * Better Auth's hooks run on every call to the email sign-in endpoint, the HTTP route and a
 * direct `auth.api` call alike, and the before hook runs ahead of any password work. A locked
 * identifier is refused exactly as the per-address limiter refuses: same status, same message.
 * One password hash is spent first, so the refusal takes about as long as a wrong password and
 * the time does not say whether the identifier is locked.
 */
function signInHooks(lock: AccountLock) {
  return {
    before: createHook(async ctx => {
      if (ctx.path !== '/sign-in/email') return;
      const email = emailOf(ctx.body);
      if (!email || !(await lock.isLocked(email))) return;
      await ctx.context.password.hash('a password nobody has chosen').catch(() => undefined);
      throw new APIError('TOO_MANY_REQUESTS', {
        message: 'Too many requests. Please try again later.',
      });
    }),
    after: createHook(async ctx => {
      if (ctx.path !== '/sign-in/email') return;
      const email = emailOf(ctx.body);
      if (!email) return;
      const returned = ctx.context.returned;
      if (isAPIError(returned)) {
        // Only a wrong email or password counts: a right password with an unverified address
        // is refused for another reason and says nothing about guessing.
        const code = (returned.body as { code?: unknown } | undefined)?.code;
        if (code === 'INVALID_EMAIL_OR_PASSWORD') await lock.recordFailure(email);
      } else if (returned !== undefined) {
        await lock.clear(email);
      }
    }),
  };
}

/** The single place the Better Auth options are built. */
export function authConfig(options: CreateAuthOptions): AuthConfig {
  const rateLimit = options.rateLimit ?? { max: 100, window: 60 };
  const { sendVerificationEmail, sendResetPassword } = options;
  return {
    secret: options.secret,
    baseURL: options.baseURL,
    basePath: '/api/auth',
    trustedOrigins: options.trustedOrigins ?? [new URL(options.baseURL).origin],
    betterAuth: {
      database: drizzleAdapter(options.db, {
        provider: PROVIDER[dialect],
        // Keyed by Better Auth model name; the SQL table names are ours.
        schema: {
          user: schema.users,
          session: schema.sessions,
          account: schema.accounts,
          verification: schema.verifications,
          rateLimit: schema.rateLimits,
        },
      }),
      emailAndPassword: {
        enabled: true,
        requireEmailVerification: options.requireEmailVerification ?? false,
        minPasswordLength: PASSWORD_MIN_LENGTH,
        maxPasswordLength: PASSWORD_MAX_LENGTH,
        // A completed reset proves the owner is here: it ends any lock on the account.
        ...(options.accountLock?.enabled && {
          onPasswordReset: async ({ user }: { user: { email: string } }) => {
            await options.accountLock?.clear(user.email);
          },
        }),
        ...(sendResetPassword && {
          // Better Auth advises against awaiting mail: the response time would reveal whether
          // the address exists. The callbacks only enqueue, so they are cheap either way.
          sendResetPassword: async (mail: AuthMail) => {
            await sendResetPassword(mail);
          },
        }),
      },
      ...(sendVerificationEmail && {
        emailVerification: {
          sendOnSignUp: options.requireEmailVerification ?? false,
          sendVerificationEmail: async (mail: AuthMail) => {
            await sendVerificationEmail(mail);
          },
        },
      }),
      ...(options.socialProviders && { socialProviders: options.socialProviders }),
      ...(options.accountLock?.enabled && { hooks: signInHooks(options.accountLock) }),
      ...(options.log && { logger: betterAuthLogger(options.log) }),
      plugins: [bearer()],
      // The limiter counts per client address. The address is the one the framework worked out
      // (`req.ip`, which honours the app's `server.trustProxy`), handed over in this header, and
      // nothing a request says about forwarding: Better Auth reads a multi-hop X-Forwarded-For
      // as "no address" and a single-hop one as the client's word, so a caller could pick their
      // own bucket. A request with no usable address still lands in a shared bucket, never none.
      advanced: { ipAddress: { ipAddressHeaders: ['x-moro-client-ip'] } },
      // Better Auth reads the limiter only when it is on; in development it is off by default.
      rateLimit: {
        enabled: true,
        storage: 'database',
        window: rateLimit.window,
        max: rateLimit.max,
        // Better Auth's own tighter rules would otherwise ignore `max` for these routes.
        customRules: sensitiveRules(rateLimit.sensitiveMax ?? 10),
      },
      databaseHooks: {
        user: {
          create: {
            after: async (user: { id: string; email: string; name: string }) => {
              await options.onUserCreated?.(user);
            },
          },
        },
      },
    },
  };
}

/** Mounts Better Auth's routes and fills `req.auth`; for the api process. */
export function createAuth(options: CreateAuthOptions) {
  return createAuthMiddleware(authConfig(options));
}

export interface SessionUser {
  id: string;
  email: string;
  name: string | null;
}

/**
 * Resolves the user a set of request headers belongs to, for transports that do not pass
 * through HTTP middleware. It builds its own Better Auth instance (through the wrapper's
 * `MoroJSAuth`, lazily on first use) so it works in processes that mount no routes.
 * Never throws: anything invalid is anonymous.
 */
export function createSessionReader(options: CreateAuthOptions) {
  let instance:
    | Promise<{ api: { getSession(input: { headers: Headers }): Promise<any> } }>
    | undefined;
  const load = () =>
    (instance ??= MoroJSAuth({ ...authConfig(options), mountRoutes: false }).then(
      handlers => handlers.instance
    ));

  return async (headers: Record<string, unknown>): Promise<SessionUser | null> => {
    try {
      const web = new Headers();
      for (const [name, value] of Object.entries(headers ?? {})) {
        for (const item of Array.isArray(value) ? value : [value]) {
          if (typeof item === 'string') web.append(name, item);
        }
      }
      const found = await (await load()).api.getSession({ headers: web });
      const user = found?.user;
      if (!user || typeof user.id !== 'string') return null;
      return { id: user.id, email: String(user.email ?? ''), name: user.name ?? null };
    } catch {
      return null;
    }
  };
}
