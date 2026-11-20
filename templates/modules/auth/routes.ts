// Auth routes mounted at /v1.0.0/auth/*. Registered via
// `registerAuthRoutes(app)` from your app entry. Email/password + JWT sessions.
import { randomBytes } from 'node:crypto';
import { authConfig } from './config.js';
import { signJwt } from './jwt.js';
import { hashPassword, verifyPassword } from './password.js';
import { store } from './store.js';
import { issueSession, publicUser } from './session.js';
import { registerOAuthRoutes } from './oauth.js';
import { registerAccountRoutes, sendVerificationEmail } from './account-routes.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function registerAuthRoutes(app: any): void {
  // Resolve the signing secret now, at startup. In production this throws when
  // AUTH_SECRET is missing or a placeholder, so a misconfigured deployment fails
  // to boot instead of failing on the first login.
  void authConfig.secret;

  // OAuth sign-in (GitHub / Google) — only active when provider creds are set.
  registerOAuthRoutes(app);
  // Account management: password reset, email verification, change-password, profile.
  registerAccountRoutes(app);

  // Create an account (and sign in).
  app.post('/v1.0.0/auth/register', async (req: any, res: any) => {
    const { email, password, name } = req.body ?? {};
    if (!email || !EMAIL_RE.test(email)) {
      res.status(400);
      return { success: false, error: 'A valid email is required' };
    }
    if (!password || String(password).length < 8) {
      res.status(400);
      return { success: false, error: 'Password must be at least 8 characters' };
    }
    if (store.getUserByEmail(email)) {
      res.status(409);
      return { success: false, error: 'An account with that email already exists' };
    }
    const hashed = await hashPassword(String(password));
    let user;
    try {
      user = store.createUser({ email, name, password: hashed });
    } catch (err: any) {
      // Belt-and-suspenders: a concurrent register (or a stale DB row) can still trip
      // the UNIQUE(email) constraint after the check above — return a clean 409, not 500.
      if (String(err?.message ?? '').includes('UNIQUE')) {
        res.status(409);
        return { success: false, error: 'An account with that email already exists' };
      }
      throw err;
    }
    // Send a verification email (link printed to the console in dev — see mailer.ts).
    await sendVerificationEmail({ id: user.id, email: user.email });
    const { token, refreshToken } = issueSession(res, user);
    res.status(201);
    return { success: true, data: { user: publicUser(user), token, refreshToken } };
  });

  // Sign in with email + password.
  app.post('/v1.0.0/auth/login', async (req: any, res: any) => {
    const { email, password } = req.body ?? {};
    if (!email || !password) {
      res.status(400);
      return { success: false, error: 'Email and password are required' };
    }
    const user = store.getUserByEmail(email);
    if (!user) {
      res.status(401);
      return { success: false, error: 'Invalid credentials' };
    }
    if (user.locked_until && user.locked_until > Date.now()) {
      res.status(423);
      return { success: false, error: 'Account temporarily locked. Try again later.' };
    }
    if (!user.is_active) {
      res.status(403);
      return { success: false, error: 'Account is disabled' };
    }
    if (!user.password) {
      // OAuth-only account (no password set) — must sign in via the provider.
      res.status(401);
      return { success: false, error: 'Invalid credentials' };
    }
    const ok = await verifyPassword(String(password), user.password);
    if (!ok) {
      store.recordLoginFailure(user.id);
      res.status(401);
      return { success: false, error: 'Invalid credentials' };
    }
    store.recordLoginSuccess(user.id);
    const { token, refreshToken } = issueSession(res, user);
    return { success: true, data: { user: publicUser(user), token, refreshToken } };
  });

  // Sign out — revoke the session and clear cookies.
  app.post('/v1.0.0/auth/logout', (req: any, res: any) => {
    const token =
      req.auth?.isAuthenticated && req.cookies?.[authConfig.cookieName]
        ? req.cookies[authConfig.cookieName]
        : req.headers?.authorization?.startsWith('Bearer ')
          ? req.headers.authorization.slice(7)
          : undefined;
    if (token) store.deleteSession(token);
    res.clearCookie(authConfig.cookieName, { path: '/' });
    res.clearCookie(authConfig.refreshCookieName, { path: '/' });
    return { success: true };
  });

  // The current user (populated by authMiddleware).
  app.get('/v1.0.0/auth/me', (req: any, res: any) => {
    if (!req.auth?.isAuthenticated) {
      res.status(401);
      return { success: false, error: 'Authentication required' };
    }
    return { success: true, data: { user: req.auth.user } };
  });

  // Exchange a refresh token for a fresh access token (rotates the refresh token).
  app.post('/v1.0.0/auth/refresh', (req: any, res: any) => {
    const refreshToken = req.cookies?.[authConfig.refreshCookieName] ?? req.body?.refreshToken;
    if (!refreshToken) {
      res.status(401);
      return { success: false, error: 'No refresh token' };
    }
    const session = store.getSessionByRefresh(refreshToken);
    if (!session || (session.refresh_expires ?? 0) < Date.now()) {
      res.status(401);
      return { success: false, error: 'Invalid or expired refresh token' };
    }
    const user = store.getUserById(session.user_id);
    if (!user || !user.is_active) {
      res.status(401);
      return { success: false, error: 'Account unavailable' };
    }
    const token = signJwt(
      { userId: user.id, email: user.email, role: user.role },
      authConfig.secret,
      authConfig.accessTtl
    );
    const newRefresh = randomBytes(48).toString('hex');
    store.rotateSession({
      id: session.id,
      token,
      expires: Date.now() + authConfig.accessTtl * 1000,
      refreshToken: newRefresh,
      refreshExpires: Date.now() + authConfig.refreshTtl * 1000,
    });
    const cookieOpts = {
      httpOnly: true,
      secure: authConfig.useSecureCookies,
      sameSite: 'lax' as const,
      path: '/',
    };
    res.cookie(authConfig.cookieName, token, {
      ...cookieOpts,
      maxAge: authConfig.accessTtl * 1000,
    });
    res.cookie(authConfig.refreshCookieName, newRefresh, {
      ...cookieOpts,
      maxAge: authConfig.refreshTtl * 1000,
    });
    return { success: true, data: { token, refreshToken: newRefresh } };
  });

  // Announce where the routes live, so they're discoverable in the boot output.
  (app.logger ?? console).info(
    '[auth] mounted at /v1.0.0/auth — register, login, logout, refresh, me, forgot-password, reset-password, verify-email, change-password'
  );
}
