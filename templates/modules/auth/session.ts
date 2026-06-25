// Shared session helpers — used by both the email/password routes and OAuth.
import { randomBytes } from 'node:crypto';
import { authConfig } from './config.js';
import { signJwt } from './jwt.js';
import { store, type UserRow } from './store.js';

/** Safe, public-facing user shape (no password / lockout fields). */
export function publicUser(user: UserRow) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    createdAt: new Date(user.created_at).toISOString(),
  };
}

/** Issue a session for a user: sign a JWT, mint a refresh token, persist, set cookies. */
export function issueSession(res: any, user: UserRow): { token: string; refreshToken: string } {
  const token = signJwt(
    { userId: user.id, email: user.email, role: user.role },
    authConfig.secret,
    authConfig.accessTtl
  );
  const refreshToken = randomBytes(48).toString('hex');
  const expires = Date.now() + authConfig.accessTtl * 1000;
  const refreshExpires = Date.now() + authConfig.refreshTtl * 1000;

  store.createSession({ userId: user.id, token, expires, refreshToken, refreshExpires });

  const cookieOpts = {
    httpOnly: true,
    secure: authConfig.useSecureCookies,
    sameSite: 'lax' as const,
    path: '/',
  };
  res.cookie(authConfig.cookieName, token, { ...cookieOpts, maxAge: authConfig.accessTtl * 1000 });
  res.cookie(authConfig.refreshCookieName, refreshToken, {
    ...cookieOpts,
    maxAge: authConfig.refreshTtl * 1000,
  });

  return { token, refreshToken };
}
