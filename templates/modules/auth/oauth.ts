// OAuth sign-in (GitHub / Google) — a standard OAuth2 authorization-code flow you
// own. Owned code, no external dependency: the redirect, code exchange and profile
// fetch use global `fetch`. Each provider is only active when its client id/secret
// are set (GITHUB_CLIENT_ID/SECRET, GOOGLE_CLIENT_ID/SECRET).
//
// Flow:
//   GET /v1.0.0/auth/oauth/:provider            -> redirect to the provider
//   GET /v1.0.0/auth/oauth/:provider/callback   -> exchange code, find/create user,
//                                               issue a session, redirect home
import { randomBytes } from 'node:crypto';
import { authConfig, oauthProviders } from './config.js';
import { store } from './store.js';
import { issueSession } from './session.js';

interface ProviderSpec {
  authUrl: string;
  tokenUrl: string;
  scope: string;
  /** Fetch the normalised profile { providerId, email, name } using the access token. */
  fetchProfile: (accessToken: string) => Promise<{ providerId: string; email: string; name?: string }>;
}

const PROVIDERS: Record<string, ProviderSpec> = {
  github: {
    authUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    scope: 'read:user user:email',
    fetchProfile: async accessToken => {
      const headers = { authorization: `Bearer ${accessToken}`, accept: 'application/json' };
      const profile: any = await fetch('https://api.github.com/user', { headers }).then(r => r.json());
      let email: string | undefined = profile.email;
      if (!email) {
        const emails = (await fetch('https://api.github.com/user/emails', { headers }).then(r =>
          r.json()
        )) as any[];
        email = (emails.find(e => e.primary && e.verified) || emails[0])?.email;
      }
      return { providerId: String(profile.id), email: email!, name: profile.name || profile.login };
    },
  },
  google: {
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scope: 'openid email profile',
    fetchProfile: async accessToken => {
      const profile: any = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
        headers: { authorization: `Bearer ${accessToken}` },
      }).then(r => r.json());
      return { providerId: String(profile.id), email: profile.email, name: profile.name };
    },
  },
};

function getCreds(provider: string): { clientId: string; clientSecret: string } | null {
  const creds = (oauthProviders as Record<string, { clientId?: string; clientSecret?: string }>)[
    provider
  ];
  if (!creds?.clientId || !creds.clientSecret) return null;
  return { clientId: creds.clientId, clientSecret: creds.clientSecret };
}

function redirectUri(provider: string): string {
  return `${authConfig.appUrl}/v1.0.0/auth/oauth/${provider}/callback`;
}

function readCookie(req: any, name: string): string | undefined {
  const header: string | undefined = req?.headers?.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx !== -1 && part.slice(0, idx).trim() === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return undefined;
}

export function registerOAuthRoutes(app: any): void {
  // Kick off the flow: redirect to the provider's consent screen.
  app.get('/v1.0.0/auth/oauth/:provider', (req: any, res: any) => {
    const provider = req.params.provider;
    const spec = PROVIDERS[provider];
    const creds = getCreds(provider);
    if (!spec || !creds) {
      res.status(404);
      return { success: false, error: `OAuth provider "${provider}" is not configured` };
    }
    const state = randomBytes(16).toString('hex');
    res.cookie('oauth_state', state, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 10 * 60 * 1000,
    });
    const params = new URLSearchParams({
      client_id: creds.clientId,
      redirect_uri: redirectUri(provider),
      scope: spec.scope,
      state,
      response_type: 'code',
    });
    res.redirect(`${spec.authUrl}?${params.toString()}`);
  });

  // Handle the callback: verify state, exchange code, find/create user, sign in.
  app.get('/v1.0.0/auth/oauth/:provider/callback', async (req: any, res: any) => {
    const provider = req.params.provider;
    const spec = PROVIDERS[provider];
    const creds = getCreds(provider);
    if (!spec || !creds) {
      res.status(404);
      return { success: false, error: `OAuth provider "${provider}" is not configured` };
    }

    const { code, state } = req.query ?? {};
    const savedState = readCookie(req, 'oauth_state');
    if (!code || !state || !savedState || state !== savedState) {
      res.status(400);
      return { success: false, error: 'Invalid OAuth state' };
    }
    res.clearCookie('oauth_state', { path: '/' });

    try {
      // Exchange the authorization code for an access token.
      const tokenRes: any = await fetch(spec.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({
          client_id: creds.clientId,
          client_secret: creds.clientSecret,
          code: String(code),
          redirect_uri: redirectUri(provider),
          grant_type: 'authorization_code',
        }).toString(),
      }).then(r => r.json());

      const accessToken = tokenRes.access_token;
      if (!accessToken) {
        res.status(401);
        return { success: false, error: 'OAuth token exchange failed' };
      }

      const profile = await spec.fetchProfile(accessToken);
      if (!profile.email) {
        res.status(400);
        return { success: false, error: 'OAuth provider did not return an email' };
      }

      // Find the user by linked account, then by email; otherwise create one.
      let user =
        store.getUserByAccount(provider, profile.providerId) || store.getUserByEmail(profile.email);
      if (!user) {
        user = store.createOAuthUser({ email: profile.email, name: profile.name });
      }
      store.upsertAccount({ userId: user.id, provider, providerAccountId: profile.providerId });

      issueSession(res, user);
      res.redirect(authConfig.oauthSuccessRedirect);
    } catch {
      res.status(502);
      return { success: false, error: 'OAuth sign-in failed' };
    }
  });
}
