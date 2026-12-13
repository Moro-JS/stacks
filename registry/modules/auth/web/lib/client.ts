// Plain calls to Better Auth's routes rather than its browser client. The client would add
// `better-auth` to this package, and under pnpm that gives the shell runtime a second copy with
// its own per-request state, so the module could not read the session. The calls the pages need
// are six requests to documented routes.
const BASE = '/api/auth';

export interface Failure {
  /** 0 when the request never completed. */
  status: number;
  code?: string;
}

export type Outcome<T> = { ok: true; data: T } | { ok: false; failure: Failure };

/** Calls a Better Auth route and turns every way it can fail into a value. */
export async function call<T = unknown>(
  path: string,
  options: { method?: 'GET' | 'POST'; body?: unknown; query?: Record<string, string> } = {}
): Promise<Outcome<T>> {
  const query = options.query ? `?${new URLSearchParams(options.query)}` : '';
  try {
    const res = await fetch(`${BASE}${path}${query}`, {
      method: options.method ?? 'POST',
      credentials: 'same-origin',
      headers: options.body === undefined ? undefined : { 'content-type': 'application/json' },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const text = await res.text();
    let json: { code?: unknown } | null = null;
    try {
      json = text ? (JSON.parse(text) as { code?: unknown }) : null;
    } catch {
      /* not JSON: a proxy or limiter page */
    }
    if (!res.ok) {
      return {
        ok: false,
        failure: {
          status: res.status,
          code: typeof json?.code === 'string' ? json.code : undefined,
        },
      };
    }
    return { ok: true, data: json as T };
  } catch {
    return { ok: false, failure: { status: 0 } };
  }
}

export const signInEmail = (body: { email: string; password: string }) =>
  call('/sign-in/email', { body });

export const signUpEmail = (body: { name: string; email: string; password: string }) =>
  call<{ token: string | null }>('/sign-up/email', { body });

export const signOut = () => call('/sign-out', { body: {} });

export const requestPasswordReset = (body: { email: string }) =>
  call('/request-password-reset', { body });

export const resetPassword = (body: { newPassword: string; token: string | undefined }) =>
  call('/reset-password', { body });

export const verifyEmail = (token: string) =>
  call('/verify-email', { method: 'GET', query: { token } });

export const changePassword = (body: {
  currentPassword: string;
  newPassword: string;
  revokeOtherSessions: boolean;
}) => call('/change-password', { body });

/** The signed-in user as Better Auth holds it, or null when there is no session. */
export const getAuthSession = () =>
  call<{ user?: { email?: string; emailVerified?: boolean } } | null>('/get-session', {
    method: 'GET',
  });

export const sendVerificationEmail = (email: string) =>
  call('/send-verification-email', { body: { email, callbackURL: '/' } });

export const updateName = (name: string) => call('/update-user', { body: { name } });

/** Starts a provider sign-in: the browser is sent to the provider and comes back to `callbackURL`. */
export async function signInSocial(provider: string, callbackURL: string): Promise<Failure | null> {
  const result = await call<{ url?: string }>('/sign-in/social', {
    body: { provider, callbackURL },
  });
  if (!result.ok) return result.failure;
  if (!result.data?.url) return { status: 500 };
  window.location.assign(result.data.url);
  return null;
}

/** The message key for a failure that is not tied to one field. Never says whether an account exists. */
export function failureKey(failure: Failure): string {
  if (failure.status === 429) return 'auth.error.rateLimited';
  if (failure.status === 0) return 'auth.error.network';
  switch (failure.code) {
    case 'INVALID_EMAIL_OR_PASSWORD':
      return 'auth.error.invalidCredentials';
    case 'EMAIL_NOT_VERIFIED':
      return 'auth.error.emailNotVerified';
    case 'INVALID_TOKEN':
    case 'TOKEN_EXPIRED':
      return 'auth.error.linkInvalid';
    default:
      return failure.status >= 500 ? 'auth.error.generic' : 'auth.error.rejected';
  }
}
