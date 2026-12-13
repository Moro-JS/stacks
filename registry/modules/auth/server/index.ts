import { defineModule, unauthenticated } from '@morojs/stacks/kit';
import type {
  AuthenticatedIdentity,
  Identity,
  IdentityCapability,
  IdentityUser,
  StackRequest,
} from '@morojs/stacks/kit';
import { inArray, eq } from '@stack/db';
import { createAccountLock } from './account-lock.js';
import { users } from '@stack/db/schema/auth';
import { contract } from '@modules/auth-contract';
import manifest from '../module.json' with { type: 'json' };
import {
  createAuth,
  createSessionReader,
  type CreateAuthOptions,
  type AuthMail,
  type SocialProviderKeys,
} from './auth.js';

const SEND_EMAIL_JOB = 'auth.send-email';

type EmailKind = 'verify-email' | 'reset-password';

interface EmailJob {
  kind: EmailKind;
  to: string;
  url: string;
}

const MESSAGES: Record<EmailKind, { subject: string; lead: string }> = {
  'verify-email': {
    subject: 'Verify your email address',
    lead: 'Open this link to verify your email address:',
  },
  'reset-password': {
    subject: 'Reset your password',
    lead: 'Open this link to choose a new password:',
  },
};

function mailFor(job: EmailJob): { to: string; subject: string; text: string } {
  const { subject, lead } = MESSAGES[job.kind];
  return {
    to: job.to,
    subject,
    text: `${lead}\n\n${job.url}\n\nIf you did not ask for this, you can ignore this message.`,
  };
}

function isEmailJob(value: unknown): value is EmailJob {
  const v = value as Partial<EmailJob> | null;
  return (
    !!v &&
    (v.kind === 'verify-email' || v.kind === 'reset-password') &&
    typeof v.to === 'string' &&
    typeof v.url === 'string'
  );
}

const present = (value: string | undefined): value is string => value !== undefined && value !== '';

function social(
  env: Readonly<Record<string, string>>,
  prefix: string
): SocialProviderKeys | undefined {
  const clientId = env[`${prefix}_CLIENT_ID`];
  const clientSecret = env[`${prefix}_CLIENT_SECRET`];
  return present(clientId) && present(clientSecret) ? { clientId, clientSecret } : undefined;
}

function nonNegativeInt(env: Readonly<Record<string, string>>, key: string): number {
  const value = Number(env[key]);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(
      `Module "auth": env ${key} must be a whole number, 0 or more, got "${env[key]}"`
    );
  }
  return value;
}

function positiveInt(env: Readonly<Record<string, string>>, key: string): number {
  const value = Number(env[key]);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`Module "auth": env ${key} must be a positive integer, got "${env[key]}"`);
  }
  return value;
}

/** Lower-cased addresses from a comma-separated list; blanks are dropped. */
function addressList(value: string | undefined): Set<string> {
  return new Set(
    (value ?? '')
      .split(',')
      .map(item => item.trim().toLowerCase())
      .filter(item => item !== '')
  );
}

export default defineModule({
  manifest,
  async setup(ctx) {
    const db = ctx.db;

    const env = ctx.env;
    const queue = ctx.use('queue');
    const events = ctx.use('events');
    const requireEmailVerification = env.AUTH_REQUIRE_EMAIL_VERIFICATION === 'true';
    const github = social(env, 'AUTH_GITHUB');
    const google = social(env, 'AUTH_GOOGLE');
    const appUrl = env.APP_URL as string;

    // Enqueue without awaiting the outcome in the request path: a failure is logged, and the
    // response must not reveal whether the address belongs to an account.
    // The links point at the web pages, which finish the flow against Better Auth with the token.
    const webBase = appUrl.replace(/\/+$/, '');
    const enqueueEmail = (kind: EmailKind) => (mail: AuthMail) => {
      const url = `${webBase}/${kind}?token=${encodeURIComponent(mail.token)}`;
      queue
        .enqueue(SEND_EMAIL_JOB, { kind, to: mail.user.email, url } satisfies EmailJob)
        .catch(err => ctx.log.error(`Could not queue the ${kind} email`, err));
    };

    const accountLock = createAccountLock(db, {
      maxFailures: nonNegativeInt(env, 'AUTH_ACCOUNT_LOCK_MAX_FAILURES'),
      windowMinutes: positiveInt(env, 'AUTH_ACCOUNT_LOCK_WINDOW_MINUTES'),
      lockMinutes: positiveInt(env, 'AUTH_ACCOUNT_LOCK_MINUTES'),
      secret: env.AUTH_SECRET as string,
    });

    const authOptions: CreateAuthOptions = {
      db,
      secret: env.AUTH_SECRET as string,
      baseURL: appUrl,
      trustedOrigins: [new URL(appUrl).origin],
      requireEmailVerification,
      log: ctx.log,
      accountLock,
      socialProviders: {
        ...(github && { github }),
        ...(google && { google }),
      },
      rateLimit: {
        max: positiveInt(env, 'AUTH_RATE_LIMIT_MAX'),
        window: positiveInt(env, 'AUTH_RATE_LIMIT_WINDOW'),
        sensitiveMax: positiveInt(env, 'AUTH_SENSITIVE_RATE_LIMIT_MAX'),
      },
      sendVerificationEmail: enqueueEmail('verify-email'),
      sendResetPassword: enqueueEmail('reset-password'),
      // Runs outside any transaction (Better Auth writes the user itself), so the event can
      // be lost if the process dies right here. A failure must never fail the sign-up.
      onUserCreated: async user => {
        try {
          await events.emit(null, 'auth.user.created', {
            userId: user.id,
            email: user.email,
            name: user.name ?? null,
          });
        } catch (err) {
          ctx.log.error('Could not emit auth.user.created', err);
        }
      },
    };
    const readSession = createSessionReader(authOptions);

    // What the wrapper put on `req.auth`. Reading it can never throw: a request with no
    // wrapper state (health checks, another process) is simply anonymous.
    const get = (req: StackRequest): Identity => {
      const auth = req?.auth as
        | { isAuthenticated?: boolean; user?: Partial<IdentityUser> | null }
        | undefined;
      const user = auth?.user;
      if (!auth?.isAuthenticated || !user || typeof user.id !== 'string') {
        return { isAuthenticated: false, user: null };
      }
      return {
        isAuthenticated: true,
        user: { id: user.id, email: String(user.email ?? ''), name: user.name ?? null },
      };
    };

    // The platform role. An address counts only once it is verified: with sign-in open to
    // unverified accounts, anyone could otherwise register an operator's address first.
    const operators = addressList(env.AUTH_OPERATOR_EMAILS);
    const getRole = (req: StackRequest): string | null => {
      const auth = req?.auth as
        | {
            isAuthenticated?: boolean;
            user?: { id?: unknown; email?: unknown; emailVerified?: unknown } | null;
          }
        | undefined;
      const user = auth?.user;
      if (!auth?.isAuthenticated || !user || typeof user.id !== 'string') return null;
      const email = typeof user.email === 'string' ? user.email.trim().toLowerCase() : '';
      return user.emailVerified === true && operators.has(email) ? 'operator' : 'user';
    };

    const columns = { id: users.id, email: users.email, name: users.name };

    const identity: IdentityCapability = {
      get,
      getRole,
      require(req): AuthenticatedIdentity {
        const found = get(req);
        if (!found.isAuthenticated || !found.user) throw unauthenticated();
        return { isAuthenticated: true, user: found.user };
      },
      async authenticate(headers) {
        const user = await readSession(headers);
        return user ? { isAuthenticated: true, user } : { isAuthenticated: false, user: null };
      },
      async getUser(id) {
        const rows = await db.select(columns).from(users).where(eq(users.id, id)).limit(1);
        return rows[0] ?? null;
      },
      async getUsers(ids) {
        const unique = [...new Set(ids)];
        if (unique.length === 0) return [];
        return db.select(columns).from(users).where(inArray(users.id, unique));
      },
    };
    ctx.provide('identity', identity);

    // The job runs on a worker; the api only enqueues. Both are declared here so one setup
    // serves every process.
    ctx.worker(SEND_EMAIL_JOB, async job => {
      if (!isEmailJob(job.payload)) {
        ctx.log.error('Dropping a malformed email job', { id: job.id });
        return;
      }
      const message = mailFor(job.payload);
      const mailer = ctx.maybe('mailer');
      if (!mailer) {
        ctx.log.info(
          `No mailer installed; ${job.payload.kind} for ${message.to}: ${job.payload.url}`
        );
        return;
      }
      await mailer.send(message);
    });

    const providers = [
      ...(github ? [{ id: 'github' as const, name: 'GitHub' }] : []),
      ...(google ? [{ id: 'google' as const, name: 'Google' }] : []),
    ];

    ctx.routes(contract, {
      me: ({ req }) => ({ user: get(req).user }),
      providers: () => ({ providers }),
    });

    // Rows only matter while a window or a lock is running; this keeps the table from growing
    // with every address anyone has ever tried.
    ctx.job('auth.purge-account-locks', { every: '1h' }, async () => {
      const removed = await accountLock.purge();
      if (removed > 0) ctx.log.info(`Removed ${removed} expired account lock rows`);
    });

    if (ctx.process !== 'api') return;
    await ctx.app.use(createAuth(authOptions));
  },
});
