# auth module

> Functional email/password + JWT authentication you own — users, sessions, RBAC guards, GitHub/Google OAuth, plus password reset, email verification, change-password and profile update. Works out of the box with zero external infrastructure.

```bash
npx morojs-stacks add auth      # or: morojs-cli add auth
```

`add` copies the module into `src/modules/auth/`, adds `better-sqlite3` to your deps, appends auth env keys, and wires `authMiddleware` + `registerAuthRoutes(app)` into `src/index.ts`. The `auth` and `saas` stacks compose it automatically when scaffolded.

## What you get

| Endpoint | Purpose |
|---|---|
| `POST /v1.0.0/auth/register` | Create an account (and sign in) — returns `{ user, token, refreshToken }` |
| `POST /v1.0.0/auth/login` | Sign in with email + password |
| `POST /v1.0.0/auth/logout` | Revoke the session, clear cookies |
| `GET /v1.0.0/auth/me` | The current user (from `req.auth`) |
| `POST /v1.0.0/auth/refresh` | Exchange a refresh token for a fresh access token (rotates it) |

Plus **account management** — password reset, email verification, profile — and
**OAuth** sign-in (GitHub / Google), active only when provider creds are set. See
[Account management](#account-management) and [OAuth (GitHub / Google)](#oauth-github--google) below.

| Endpoint | Auth | Purpose |
|---|---|---|
| `POST /v1.0.0/auth/forgot-password` | public | Request a reset link. Body `{ email }`. **Always 200** — never leaks whether an account exists. Emails a reset link (1h TTL) when the email matches a user |
| `POST /v1.0.0/auth/reset-password` | public | Complete the reset. Body `{ token, password }` (min 8 chars). Consumes the token |
| `POST /v1.0.0/auth/verify-email` | public | Confirm an email address. Body `{ token }`. Sets `email_verified` and consumes the token |
| `POST /v1.0.0/auth/resend-verification` | authed | Re-send the verification email to the signed-in user |
| `POST /v1.0.0/auth/change-password` | authed | Change password. Body `{ currentPassword, newPassword }` (min 8). 401 if the current password is wrong |
| `PATCH /v1.0.0/auth/me` | authed | Update the signed-in user's profile (currently `{ name }`) — returns the updated `{ user }` |

| Endpoint | Purpose |
|---|---|
| `GET /v1.0.0/auth/oauth/:provider` | Start the OAuth flow — redirect to the provider |
| `GET /v1.0.0/auth/oauth/:provider/callback` | Exchange the code, find/create the user, sign in, redirect home |

On every request, `authMiddleware` populates **`req.auth`**:

```ts
req.auth = { isAuthenticated: boolean, user: { id, email, name, role, roles, permissions } | null, sessionId }
```

## Protecting routes

The module exports guards. Use them via the route builder's `.before()`, in a module route's `middleware: [...]`, or inline:

```ts
import { requireAuth, requireRole } from './modules/auth/index.js';

app.get('/api/account').before(requireAuth()).handler(req => ({ user: req.auth.user }));
app.get('/api/admin').before(requireRole('admin')).handler(() => ({ ok: true }));
```

Guards: `requireAuth()`, `requireRole(role | role[])`, `requireAdmin()`, `requirePermission(perm | perm[])`. Unauthenticated → 401; lacking role/permission → 403.

## How it works (the production pattern)

Modeled on a real production MoroJS app:

- **Passwords**: scrypt with a per-password salt, stored as `<hash>.<salt>`, verified with `timingSafeEqual`. (`password.ts`)
- **Tokens**: HS256 JWT access token (via node `crypto`, no external dep) carrying `{ userId, email, role }` + a random `jti`; an opaque random **refresh token** stored in the DB. (`jwt.ts`)
- **Sessions**: every issued JWT has a matching `sessions` row. The middleware requires that row to exist — so **logout / revocation is instant**, not "valid until the JWT expires". (`store.ts`, `middleware.ts`)
- **Cookies + Bearer**: tokens are set as `httpOnly` cookies (`sameSite=lax`, `secure` in prod) *and* accepted via `Authorization: Bearer`. (`routes.ts`)
- **Lockout**: 5 failed logins locks the account for 15 minutes.

## OAuth (GitHub / Google)

The module includes a standard OAuth2 **authorization-code** flow for GitHub and
Google. It's **owned code** — no Better Auth or other external dependency: the
redirect, code exchange, and profile fetch use the global `fetch`. (`oauth.ts`)

A provider is active **only** when both its client id and secret are set in the
environment (`GITHUB_CLIENT_ID` + `GITHUB_CLIENT_SECRET`, and/or
`GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET`). Hitting a provider that isn't
configured returns 404. You also need `APP_URL` set so the redirect URI resolves.

| Step | Endpoint | What happens |
|---|---|---|
| 1. Start | `GET /v1.0.0/auth/oauth/:provider` | Sets an `oauth_state` CSRF cookie and redirects to the provider's consent screen. `:provider` is `github` or `google`. |
| 2. Callback | `GET /v1.0.0/auth/oauth/:provider/callback` | Verifies `state`, exchanges the `code` for an access token, fetches the profile, finds-or-creates the user, issues a session (same cookies/JWT as email/password), then redirects to `OAUTH_SUCCESS_REDIRECT` (default `/`). |

The provider's redirect URI is `${APP_URL}/v1.0.0/auth/oauth/:provider/callback` —
register that exact URL in the provider's OAuth app settings.

**Accounts table.** OAuth identities are linked to users via an `accounts` table
(`provider`, `provider_account_id` → `user_id`), so the same person signing in
again is matched back to their existing user. On first sign-in the user is matched
by linked account, then by email, otherwise a new user is created via
`createOAuthUser` — **OAuth users have no password** (`password` is `NULL`), so
they can only sign in through the provider until they set one.

OAuth env keys:

| Key | Default | Purpose |
|---|---|---|
| `APP_URL` | `http://localhost:${PORT}` | Public base URL — used to build the OAuth redirect URI |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | _(unset)_ | Enables GitHub sign-in when both are set |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | _(unset)_ | Enables Google sign-in when both are set |
| `OAUTH_SUCCESS_REDIRECT` | `/` | Where the browser lands after a successful OAuth sign-in |

## Account management

Password reset, email verification, change-password and profile update live in
`account-routes.ts` (registered automatically by `registerAuthRoutes(app)` alongside
the core routes). All flows are **owned code** — no external service required.

**Password reset.** `POST /v1.0.0/auth/forgot-password` always responds `200` whether
or not the email matches a user (no account-existence leak). When it does match, a
one-time token (1h TTL) is minted in the `verification_tokens` table and a link is
emailed: `${APP_URL}/reset-password?token=…`. The user completes the flow with
`POST /v1.0.0/auth/reset-password` (`{ token, password }`), which validates the token,
sets the new password (min 8 chars), and consumes the token.

**Email verification.** Users gain an **`email_verified`** column (`0` by default).
On `register`, a verification email is sent automatically with a link
(`${APP_URL}/verify-email?token=…`, 24h TTL). `POST /v1.0.0/auth/verify-email`
(`{ token }`) flips `email_verified` to `1` and consumes the token;
`POST /v1.0.0/auth/resend-verification` (authed) re-issues it. Verification is **not
enforced** at login — wire your own gate (e.g. a `requireAuth`-style check on
`req.auth.user`) if you want to block unverified users.

**Profile + password.** `PATCH /v1.0.0/auth/me` (authed) updates the display name;
`POST /v1.0.0/auth/change-password` (authed) requires the current password before
setting a new one.

### The mailer (console in dev, pluggable in prod)

Verify/reset emails go through a small pluggable mailer (`mailer.ts`). The default
transport **prints the email to the console** — so the module works with zero infra
and you can see the link in your terminal during development:

```
[auth:email] To: a@b.com
Subject: Verify your email
Confirm your email address by visiting:

http://localhost:3000/verify-email?token=…
```

For production, wire a real transport **once at startup** with `setAuthMailer`:

```ts
import { setAuthMailer } from './modules/auth/index.js';

setAuthMailer(async ({ to, subject, text }) => {
  // send via SES / Resend / nodemailer / …
});
```

The mailer signature is `(msg: { to, subject, text }) => void | Promise<void>`. Links
in emails are built from `APP_URL`.

## Files (all yours to edit)

```
src/modules/auth/
  config.ts      # secret + TTLs + cookie names + OAuth providers/APP_URL (from env)
  password.ts    # scrypt hash/verify
  jwt.ts         # HS256 sign/verify (node crypto)
  session.ts     # issueSession (sign JWT + refresh + cookies) + publicUser
  store.ts          # SQLite users + sessions + accounts + verification_tokens (auto-created tables)  <- swap for prod DB
  middleware.ts     # authMiddleware + requireAuth/requireRole/requirePermission
  routes.ts         # register / login / logout / me / refresh
  account-routes.ts # forgot/reset password, verify/resend email, change-password, PATCH /me
  mailer.ts         # pluggable mailer (console in dev) + setAuthMailer
  oauth.ts          # GitHub/Google authorization-code flow (owned, no external dep)
  index.ts          # exports
```

## Env

| Key | Default | Purpose |
|---|---|---|
| `AUTH_SECRET` | dev fallback (with warning); **none in production** | JWT signing secret (falls back to `JWT_SECRET`). Required when `NODE_ENV=production`: the module throws at startup if it is unset or still a placeholder |
| `JWT_EXPIRES_IN` | `1h` | Access token lifetime |
| `JWT_REFRESH_EXPIRES_IN` | `7d` | Refresh token lifetime |
| `AUTH_DB_FILE` | `./data/auth.db` | SQLite store location |
| `APP_URL` | `http://localhost:${PORT}` | Public base URL (OAuth redirect URIs) |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | _(unset)_ | Enables GitHub OAuth when both set |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | _(unset)_ | Enables Google OAuth when both set |
| `OAUTH_SUCCESS_REDIRECT` | `/` | Post-OAuth redirect target |

## Production notes

- **Database**: the module ships a self-contained SQLite store (users + sessions + accounts) so it works immediately. For production, point `AUTH_DB_FILE` at a durable volume, or replace `store.ts` with your own DB layer (the rest of the module only depends on the `store` interface).
- **OAuth**: GitHub/Google sign-in is built in and owned (no external dependency) — just set the provider creds + `APP_URL`. See [OAuth (GitHub / Google)](#oauth-github--google) above.
- **Email**: reset/verification emails print to the console by default. Wire a real transport with `setAuthMailer(...)` at startup (see [Account management](#account-management)). Set `APP_URL` so the links in those emails point at your app.
- **Secret**: set a long random `AUTH_SECRET` (e.g. `openssl rand -hex 32`). In development a missing secret falls back to a dev value and logs a warning. With `NODE_ENV=production` there is no fallback: `registerAuthRoutes(app)` throws at startup when the secret is unset or still a placeholder.
