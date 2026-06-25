// Persistence for the auth module. Self-contained SQLite (better-sqlite3) so the
// module works with zero infra — tables are created on first run. For production,
// point AUTH_DB_FILE at a durable volume, or swap this file for your own DB layer
// (the rest of the module only depends on the `store` interface below).
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export interface UserRow {
  id: string;
  email: string;
  name: string | null;
  password: string | null;
  role: string;
  is_active: number;
  email_verified: number;
  failed_login_attempts: number;
  locked_until: number | null;
  last_login_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface SessionRow {
  id: string;
  session_token: string;
  refresh_token: string | null;
  user_id: string;
  expires: number;
  refresh_expires: number | null;
  created_at: number;
}

export interface VerificationTokenRow {
  id: string;
  /** The user id this token belongs to. */
  identifier: string;
  token: string;
  /** 'email_verification' | 'password_reset' */
  type: string;
  expires: number;
  created_at: number;
}

const file = process.env.AUTH_DB_FILE || './data/auth.db';
mkdirSync(dirname(file), { recursive: true });

const db = new Database(file);
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    name TEXT,
    password TEXT,
    role TEXT NOT NULL DEFAULT 'user',
    is_active INTEGER NOT NULL DEFAULT 1,
    email_verified INTEGER NOT NULL DEFAULT 0,
    failed_login_attempts INTEGER NOT NULL DEFAULT 0,
    locked_until INTEGER,
    last_login_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    session_token TEXT UNIQUE NOT NULL,
    refresh_token TEXT UNIQUE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires INTEGER NOT NULL,
    refresh_expires INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);
  CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    provider_account_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(provider, provider_account_id)
  );
  CREATE INDEX IF NOT EXISTS accounts_user_idx ON accounts(user_id);
  CREATE TABLE IF NOT EXISTS verification_tokens (
    id TEXT PRIMARY KEY,
    identifier TEXT NOT NULL,
    token TEXT UNIQUE NOT NULL,
    type TEXT NOT NULL,
    expires INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS verification_tokens_identifier_idx ON verification_tokens(identifier);
`);

const now = () => Date.now();

export const store = {
  createUser(input: { email: string; name?: string; password: string; role?: string }): UserRow {
    const id = randomUUID();
    const ts = now();
    db.prepare(
      `INSERT INTO users (id, email, name, password, role, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)`
    ).run(id, input.email.toLowerCase(), input.name ?? null, input.password, input.role ?? 'user', ts, ts);
    return this.getUserById(id)!;
  },

  /** Create a user with no password (signed up via OAuth). */
  createOAuthUser(input: { email: string; name?: string; role?: string }): UserRow {
    const id = randomUUID();
    const ts = now();
    db.prepare(
      `INSERT INTO users (id, email, name, password, role, is_active, created_at, updated_at)
       VALUES (?, ?, ?, NULL, ?, 1, ?, ?)`
    ).run(id, input.email.toLowerCase(), input.name ?? null, input.role ?? 'user', ts, ts);
    return this.getUserById(id)!;
  },

  /** Link an OAuth account to a user (idempotent on provider + account id). */
  upsertAccount(input: { userId: string; provider: string; providerAccountId: string }): void {
    const existing = db
      .prepare('SELECT id FROM accounts WHERE provider = ? AND provider_account_id = ?')
      .get(input.provider, input.providerAccountId) as { id: string } | undefined;
    if (existing) return;
    db.prepare(
      'INSERT INTO accounts (id, user_id, provider, provider_account_id, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(randomUUID(), input.userId, input.provider, input.providerAccountId, now());
  },

  /** Find the user linked to a provider account, if any. */
  getUserByAccount(provider: string, providerAccountId: string): UserRow | undefined {
    const row = db
      .prepare('SELECT user_id FROM accounts WHERE provider = ? AND provider_account_id = ?')
      .get(provider, providerAccountId) as { user_id: string } | undefined;
    return row ? this.getUserById(row.user_id) : undefined;
  },

  getUserByEmail(email: string): UserRow | undefined {
    return db.prepare('SELECT * FROM users WHERE email = ?').get(email.toLowerCase()) as
      | UserRow
      | undefined;
  },

  getUserById(id: string): UserRow | undefined {
    return db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
  },

  recordLoginSuccess(id: string): void {
    db.prepare(
      'UPDATE users SET failed_login_attempts = 0, locked_until = NULL, last_login_at = ?, updated_at = ? WHERE id = ?'
    ).run(now(), now(), id);
  },

  recordLoginFailure(id: string): UserRow | undefined {
    const user = this.getUserById(id);
    if (!user) return undefined;
    const attempts = user.failed_login_attempts + 1;
    const lockedUntil = attempts >= 5 ? now() + 15 * 60 * 1000 : null;
    db.prepare(
      'UPDATE users SET failed_login_attempts = ?, locked_until = ?, updated_at = ? WHERE id = ?'
    ).run(attempts, lockedUntil, now(), id);
    return this.getUserById(id);
  },

  createSession(input: {
    userId: string;
    token: string;
    expires: number;
    refreshToken: string;
    refreshExpires: number;
  }): SessionRow {
    const id = randomUUID();
    db.prepare(
      `INSERT INTO sessions (id, session_token, refresh_token, user_id, expires, refresh_expires, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      input.token,
      input.refreshToken,
      input.userId,
      input.expires,
      input.refreshExpires,
      now()
    );
    return db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow;
  },

  getSessionByToken(token: string): SessionRow | undefined {
    const session = db.prepare('SELECT * FROM sessions WHERE session_token = ?').get(token) as
      | SessionRow
      | undefined;
    if (session && session.expires < now()) {
      this.deleteSession(token);
      return undefined;
    }
    return session;
  },

  getSessionByRefresh(refreshToken: string): SessionRow | undefined {
    return db.prepare('SELECT * FROM sessions WHERE refresh_token = ?').get(refreshToken) as
      | SessionRow
      | undefined;
  },

  rotateSession(input: {
    id: string;
    token: string;
    expires: number;
    refreshToken: string;
    refreshExpires: number;
  }): void {
    db.prepare(
      'UPDATE sessions SET session_token = ?, expires = ?, refresh_token = ?, refresh_expires = ? WHERE id = ?'
    ).run(input.token, input.expires, input.refreshToken, input.refreshExpires, input.id);
  },

  deleteSession(token: string): void {
    db.prepare('DELETE FROM sessions WHERE session_token = ?').run(token);
  },

  /** Set a user's password (used by reset-password and change-password). */
  updatePassword(userId: string, hashedPassword: string): void {
    db.prepare('UPDATE users SET password = ?, updated_at = ? WHERE id = ?').run(
      hashedPassword,
      now(),
      userId
    );
  },

  /** Mark a user's email as verified. */
  setEmailVerified(userId: string): void {
    db.prepare('UPDATE users SET email_verified = 1, updated_at = ? WHERE id = ?').run(now(), userId);
  },

  /** Update mutable profile fields. Only known fields are written. */
  updateProfile(userId: string, input: { name?: string | null }): UserRow | undefined {
    if (input.name !== undefined) {
      db.prepare('UPDATE users SET name = ?, updated_at = ? WHERE id = ?').run(
        input.name ?? null,
        now(),
        userId
      );
    }
    return this.getUserById(userId);
  },

  /** Mint a one-time verification/reset token for a user. */
  createVerificationToken(input: {
    identifier: string;
    token: string;
    type: string;
    expires: number;
  }): VerificationTokenRow {
    const id = randomUUID();
    db.prepare(
      `INSERT INTO verification_tokens (id, identifier, token, type, expires, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(id, input.identifier, input.token, input.type, input.expires, now());
    return db.prepare('SELECT * FROM verification_tokens WHERE id = ?').get(id) as VerificationTokenRow;
  },

  /** Look up a token; if it has expired, delete it and return undefined. */
  getVerificationToken(token: string): VerificationTokenRow | undefined {
    const row = db.prepare('SELECT * FROM verification_tokens WHERE token = ?').get(token) as
      | VerificationTokenRow
      | undefined;
    if (row && row.expires < now()) {
      this.deleteVerificationToken(token);
      return undefined;
    }
    return row;
  },

  deleteVerificationToken(token: string): void {
    db.prepare('DELETE FROM verification_tokens WHERE token = ?').run(token);
  },

  /** Clear any outstanding tokens of a given type for a user (e.g. before reissuing). */
  deleteUserTokensOfType(identifier: string, type: string): void {
    db.prepare('DELETE FROM verification_tokens WHERE identifier = ? AND type = ?').run(
      identifier,
      type
    );
  },
};
