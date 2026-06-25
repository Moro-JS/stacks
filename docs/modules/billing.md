# billing module

> Functional subscriptions & plans you own — plan gating, invoices, customer portal, usage metering hook, Stripe-ready. Works out of the box in **mock mode** with zero external infrastructure.

```bash
npx morojs-stacks add billing      # or: morojs-cli add billing
```

`add` copies the module into `src/modules/billing/`, adds `better-sqlite3` to your
deps, appends billing env keys, and wires `registerBillingRoutes(app)` into
`src/index.ts`. The `saas` stack composes it automatically when scaffolded.

> **Requires the `auth` module.** Billing reads `req.auth` (the authenticated user)
> for its authed routes and guards — add auth first: `morojs-stacks add auth`.

## What you get

| Endpoint | Auth | Purpose |
|---|---|---|
| `GET /v1.0.0/billing/plans` | public | List available plans (render a pricing page) — returns the `PLANS` array |
| `GET /v1.0.0/billing/subscription` | authed | The current user's subscription (falls back to `{ plan: 'free', status: 'none' }`) |
| `POST /v1.0.0/billing/subscribe` | authed | Subscribe to a plan. Body `{ plan }`. Mock → activates instantly **and records a paid invoice**; Stripe → returns a Checkout URL |
| `POST /v1.0.0/billing/change-plan` | authed | Upgrade/downgrade. Body `{ plan }`. Mock → switches the plan (stays active) + records an invoice; Stripe → **501** until you wire a Price id for the target plan |
| `POST /v1.0.0/billing/cancel` | authed | Cancel the current active subscription |
| `GET /v1.0.0/billing/invoices` | authed | The caller's invoices, newest first (drives a billing-history page) |
| `POST /v1.0.0/billing/portal` | authed | Stripe → a Billing Portal session `{ url }`; mock → `{ url: null, message }` (no portal exists) |
| `GET /v1.0.0/billing/usage` | authed | Current plan + a `usage` object — a metering-hook stub to wire your own meters into |
| `POST /v1.0.0/billing/webhook` | public | Stripe webhook — verifies the signature and applies subscription changes (no-op in mock mode) |

The authed routes don't use a guard middleware on the route itself — each handler
checks `req.auth` at the top (the framework treats arg 2 of `app.post` as the
handler, not a guard), responding 401 when the request isn't authenticated.

## Gating features by plan

The module exports a **`requirePlan`** guard. Use it via the route builder's
`.before()` (not as a positional arg). It loads the user's subscription from the
store and calls through only when `status === 'active'` **and** the plan is allowed;
otherwise 401 (not signed in) or 403 (wrong/inactive plan):

```ts
import { requirePlan } from './modules/billing/index.js';

app.get('/api/pro-feature').before(requirePlan('pro')).handler(() => ({ ok: true }));
app.get('/api/premium').before(requirePlan(['pro', 'team'])).handler(() => ({ ok: true }));
```

The module also re-exports `requireAuth` (reading `req.auth`) for routes that need
authentication but not a specific plan.

## Plans

Plans live in `plans.ts` and are the source of truth — `subscribe` and
`requirePlan` validate against these ids. Prices are in cents.

| id | Name | Price | Interval |
|---|---|---|---|
| `free` | Free | `0` | month |
| `pro` | Pro | `2000` ($20/mo) | month |
| `team` | Team | `5000` ($50/mo) | month |

Edit the `PLANS` array (or replace it wholesale) to match your product.

## Invoices, portal & usage

**Invoices.** An `invoices` table records billing history (amounts in cents,
`status` mirrors Stripe — `paid`/`open`/`void`). In **mock mode**, `subscribe` and
`change-plan` each record a `paid` invoice so the history isn't empty; in **Stripe
mode** you'd populate it from `invoice.*` webhooks instead. `GET /v1.0.0/billing/invoices`
returns the caller's invoices newest-first.

**Change plan.** `POST /v1.0.0/billing/change-plan` (`{ plan }`) upgrades/downgrades.
Mock switches the subscription to the new plan (it stays `active`) and bills it with a
new invoice. Stripe mode returns **501** — a real proration needs a pre-created Price
id for the target plan, so the handler is left intentionally minimal rather than
guessing your price catalog (the code includes the exact `subscriptions.update(...)`
snippet to fill in).

**Customer portal.** `POST /v1.0.0/billing/portal` creates a Stripe Billing Portal
session (`{ url }`) so the user can self-manage payment methods, invoices and their
plan. It requires Stripe mode **and** a stored Stripe customer id (subscribe first) —
in mock mode it returns `{ url: null, message: 'Customer portal requires Stripe mode' }`.

**Usage.** `GET /v1.0.0/billing/usage` returns the caller's `plan` + `status` plus an
empty `usage` object — a clean stub where you wire your real meters (API calls, seats,
storage, …).

## Mock vs Stripe modes

The mode is derived from the environment (`billingConfig.mode`):

| Mode | When | Behavior |
|---|---|---|
| **mock** (default) | `STRIPE_SECRET_KEY` unset | Subscriptions activate instantly in the local SQLite store and `subscribe`/`change-plan` record paid invoices. No external calls, no charges. `portal` returns `{ url: null }`; the webhook just acknowledges. |
| **stripe** | `STRIPE_SECRET_KEY` set | `subscribe` creates a real Checkout Session (returns its hosted `url`); the `customer` activates via the **webhook** (`checkout.session.completed`). `cancel` cancels at period end. `portal` returns a Billing Portal `url`. `change-plan` returns **501** until you wire a target Price id. The webhook **verifies the Stripe signature** before applying changes. |

Stripe mode also requires installing the optional package: `npm install stripe`.
The SDK is imported lazily (`stripe.ts`), so mock mode needs no extra install; if
you switch to Stripe mode without it, `loadStripe()` throws a clear, actionable
error.

> **Webhook + raw body.** Signature verification needs the **raw** request body. If
> your app JSON-parses bodies globally, exempt `POST /v1.0.0/billing/webhook` or
> capture `req.rawBody` so the signature stays valid. The handler prefers
> `req.rawBody` and falls back to re-serializing the parsed body.

Stripe events handled: `checkout.session.completed` (activate),
`customer.subscription.updated` (sync status/renewal),
`customer.subscription.deleted` (mark canceled). Other event types are
acknowledged so Stripe stops retrying.

## Files (all yours to edit)

```
src/modules/billing/
  config.ts      # mode (mock/stripe) + Stripe keys + success/cancel URLs (from env)
  plans.ts       # the PLANS array (free / pro / team)  <- edit to match your product
  store.ts       # SQLite subscriptions + invoices stores (auto-created tables)  <- swap for prod DB
  middleware.ts  # requireAuth + requirePlan guards (read req.auth)
  stripe.ts      # lazy Stripe client + checkout / billing-portal sessions + webhook verification
  routes.ts      # plans / subscription / subscribe / change-plan / cancel / invoices / portal / usage / webhook
  index.ts       # exports
```

## Env

| Key | Default | Purpose |
|---|---|---|
| `BILLING_DB_FILE` | `./data/billing.db` | SQLite subscriptions store location |
| `STRIPE_SECRET_KEY` | _(unset)_ | When set, switches to **Stripe mode** (real checkout + webhooks) |
| `STRIPE_WEBHOOK_SECRET` | _(unset)_ | Stripe webhook signing secret (`whsec_…`) — required to verify webhooks |
| `APP_URL` | `http://localhost:3000` | Public URL — used to derive Checkout success/cancel URLs |
| `BILLING_SUCCESS_URL` | `${APP_URL}/billing/success` | Where Stripe redirects after a successful checkout |
| `BILLING_CANCEL_URL` | `${APP_URL}/billing/cancel` | Where Stripe redirects if the user cancels checkout |

## Production notes

- **Auth first**: billing reads `req.auth` (set by the auth module's `authMiddleware`). Add and wire the `auth` module before billing, or the authed routes/guards always 401.
- **Database**: the module ships a self-contained SQLite store (one `subscriptions` row per user, plus an `invoices` history table) so it works immediately. For production, point `BILLING_DB_FILE` at a durable volume, or replace `store.ts` with your own DB layer (the rest of the module only depends on the `store` interface).
- **Stripe**: set `STRIPE_SECRET_KEY` and `npm install stripe` to enable real checkout; set `STRIPE_WEBHOOK_SECRET` and point a Stripe webhook at `POST /v1.0.0/billing/webhook`. Make sure that route sees the raw body for signature verification.
