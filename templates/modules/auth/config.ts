// Auth configuration — read from env with sensible dev defaults so the module
// works out of the box in development. In production there is no default for the
// signing secret: AUTH_SECRET (or JWT_SECRET) must be set, or the module throws.
let warned = false;

/** Public, well-known values. Fine to boot a dev server with; never valid in production. */
const DEV_FALLBACK_SECRET = 'dev-insecure-secret-change-me';
const PLACEHOLDER_SECRETS = new Set([
  DEV_FALLBACK_SECRET,
  // The value `add auth` seeds into .env.
  'change-me-to-a-long-random-string',
]);

function parseDuration(value: string | undefined, fallbackSeconds: number): number {
  if (!value) return fallbackSeconds;
  const m = /^(\d+)\s*([smhd])?$/.exec(value.trim());
  if (!m) return fallbackSeconds;
  const n = Number(m[1]);
  const mult = m[2] === 'd' ? 86400 : m[2] === 'h' ? 3600 : m[2] === 'm' ? 60 : 1;
  return n * mult;
}

export const authConfig = {
  /**
   * Signing secret.
   *
   * Production (`NODE_ENV === 'production'`): throws when AUTH_SECRET / JWT_SECRET
   * is unset or still a placeholder, so tokens are never signed with a public value.
   * Anywhere else: falls back to a dev value (with a one-time warning) so the app boots.
   */
  get secret(): string {
    const s = process.env.AUTH_SECRET || process.env.JWT_SECRET;
    if (process.env.NODE_ENV === 'production') {
      if (!s) {
        throw new Error(
          '[auth] AUTH_SECRET is not set. Refusing to sign tokens with a public default in production. ' +
            'Set AUTH_SECRET to a long random value (e.g. `openssl rand -hex 32`).'
        );
      }
      if (PLACEHOLDER_SECRETS.has(s)) {
        throw new Error(
          '[auth] AUTH_SECRET is still a placeholder value. Refusing to sign tokens with it in production. ' +
            'Set AUTH_SECRET to a long random value (e.g. `openssl rand -hex 32`).'
        );
      }
      return s;
    }
    if (s) return s;
    if (!warned) {
      warned = true;
      // eslint-disable-next-line no-console
      console.warn(
        '[auth] No AUTH_SECRET set — using an insecure dev secret. Set AUTH_SECRET before deploying.'
      );
    }
    return DEV_FALLBACK_SECRET;
  },
  /** Access token lifetime in seconds (JWT_EXPIRES_IN, default 1h). */
  get accessTtl(): number {
    return parseDuration(process.env.JWT_EXPIRES_IN, 60 * 60);
  },
  /** Refresh token lifetime in seconds (JWT_REFRESH_EXPIRES_IN, default 7d). */
  get refreshTtl(): number {
    return parseDuration(process.env.JWT_REFRESH_EXPIRES_IN, 7 * 24 * 60 * 60);
  },
  /** Secure cookies only in production. */
  get useSecureCookies(): boolean {
    return process.env.NODE_ENV === 'production';
  },
  cookieName: 'auth-token',
  refreshCookieName: 'auth-refresh-token',

  /** Public base URL of this app (for OAuth redirect URIs). */
  get appUrl(): string {
    return process.env.APP_URL || `http://localhost:${process.env.PORT || 3000}`;
  },
  /** Where to send the browser after a successful OAuth sign-in. */
  get oauthSuccessRedirect(): string {
    return process.env.OAUTH_SUCCESS_REDIRECT || '/';
  },
};

/** OAuth provider client credentials, read from env. A provider is "enabled"
 *  only when both its id and secret are present. */
export const oauthProviders = {
  github: {
    get clientId() {
      return process.env.GITHUB_CLIENT_ID;
    },
    get clientSecret() {
      return process.env.GITHUB_CLIENT_SECRET;
    },
  },
  google: {
    get clientId() {
      return process.env.GOOGLE_CLIENT_ID;
    },
    get clientSecret() {
      return process.env.GOOGLE_CLIENT_SECRET;
    },
  },
};
