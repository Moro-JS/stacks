import { table, t } from '@morojs/stacks/kit';

// Property keys are Better Auth's own field names: its Drizzle adapter looks fields up by key.

export const users = table('auth_users', {
  id: t.id(),
  name: t.string(255),
  email: t.string(255).unique(),
  emailVerified: t.bool().default(false),
  image: t.text().nullable(),
  createdAt: t.createdAt(),
  updatedAt: t.updatedAt(),
});

export const sessions = table(
  'auth_sessions',
  {
    id: t.id(),
    expiresAt: t.timestamp(),
    token: t.token(255).unique(),
    createdAt: t.createdAt(),
    updatedAt: t.updatedAt(),
    ipAddress: t.string(64).nullable(),
    userAgent: t.text().nullable(),
    userId: t.fk(() => users, { onDelete: 'cascade' }),
  },
  { indexes: [['userId']] }
);

export const accounts = table(
  'auth_accounts',
  {
    id: t.id(),
    accountId: t.string(255),
    providerId: t.string(64),
    userId: t.fk(() => users, { onDelete: 'cascade' }),
    accessToken: t.text().nullable(),
    refreshToken: t.text().nullable(),
    idToken: t.text().nullable(),
    accessTokenExpiresAt: t.timestamp().nullable(),
    refreshTokenExpiresAt: t.timestamp().nullable(),
    scope: t.text().nullable(),
    password: t.text().nullable(),
    createdAt: t.createdAt(),
    updatedAt: t.updatedAt(),
  },
  { indexes: [['userId']] }
);

export const verifications = table(
  'auth_verifications',
  {
    id: t.id(),
    identifier: t.string(255),
    value: t.text(),
    expiresAt: t.timestamp(),
    createdAt: t.createdAt(),
    updatedAt: t.updatedAt(),
  },
  { indexes: [['identifier']] }
);

export const rateLimits = table('auth_rate_limits', {
  id: t.id(),
  key: t.string(255).unique(),
  count: t.int(),
  lastRequest: t.bigint(),
});

/** One row per account identifier (a keyed hash of the address, which need not have an account). */
export const accountLocks = table('auth_account_locks', {
  id: t.id(),
  key: t.token(64).unique(),
  failures: t.int(),
  windowStart: t.timestamp(),
  lockedUntil: t.timestamp().nullable(),
  createdAt: t.createdAt(),
  updatedAt: t.updatedAt(),
});
