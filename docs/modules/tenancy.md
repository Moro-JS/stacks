# tenancy module

> Real multi-tenancy you own — organizations, memberships (owner/admin/member), email invites, and org-scoped guards. Modeled on the "organizations + organization_members" pattern. Works out of the box with zero external infrastructure.

```bash
npx morojs-stacks add tenancy      # or: morojs-cli add tenancy
```

`add` copies the module into `src/modules/tenancy/`, adds `better-sqlite3` to your
deps, appends tenancy env keys, and wires `resolveOrg()` + `registerTenancyRoutes(app)`
into `src/index.ts`. The `saas` stack composes it automatically when scaffolded.

> **Requires the `auth` module.** Tenancy reads `req.auth` (the authenticated user)
> for its routes and guards — add auth first: `morojs-stacks add auth`.

## What you get

| Endpoint | Auth | Purpose |
|---|---|---|
| `POST /v1.0.0/orgs` | authed | Create an organization. Body `{ name }`. The caller becomes its **owner** → `201` |
| `GET /v1.0.0/orgs` | authed | List the caller's organizations, each annotated with the caller's role |
| `GET /v1.0.0/orgs/:id` | member | Org details (incl. the caller's `role`). `403` if not a member |
| `GET /v1.0.0/orgs/:id/members` | member | List the org's members. `403` if not a member |
| `POST /v1.0.0/orgs/:id/invites` | admin+ | Invite by email. Body `{ email, role }`. Mints a single-use token (7-day TTL) and returns it + an `acceptUrl` → `201` |
| `POST /v1.0.0/orgs/invites/accept` | authed | Accept an invite. Body `{ token }`. Adds the caller as a member with the invite's role and consumes the token |
| `DELETE /v1.0.0/orgs/:id/members/:userId` | admin+ | Remove a member. Refuses to remove the **last owner** (`400`) so an org is never left ownerless |

The authed routes don't use a guard middleware on the route itself — each handler
checks `req.auth` at the top (the framework treats arg 2 of `app.post` as the
handler, not a guard) and enforces org membership/role **inline** via the store.

## Org context: `resolveOrg`

`app.use(resolveOrg())` runs on **every request** and is **non-blocking** — it never
rejects, it only attaches context so downstream handlers/guards can use it:

```ts
req.orgId   // the active org id
req.orgRole // the caller's role in that org ('owner' | 'admin' | 'member'), else undefined
```

`req.orgId` is resolved in priority order:

1. the **`x-org-id`** request header
2. the **`?orgId=`** query param
3. the caller's **primary org** — their oldest membership

If the request is unauthenticated, or the resolved org isn't one the caller belongs
to, `req.orgRole` is left `undefined`. Authorization is enforced by `requireOrgRole`
(or the in-handler membership checks), not by `resolveOrg`.

## Guarding your own routes: `requireOrgRole`

Gate your own routes on the caller's role in the active org with the `requireOrgRole`
guard, via the route builder's `.before()` (not as a positional arg):

```ts
import { requireOrgRole } from './modules/tenancy/index.js';

app.get('/v1.0.0/orgs/:id/settings')
   .before(requireOrgRole('admin'))      // admin OR owner
   .handler(req => ({ orgId: req.orgId, role: req.orgRole }));

app.post('/v1.0.0/orgs/:id/transfer')
   .before(requireOrgRole('owner'))
   .handler(() => ({ ok: true }));
```

Roles are **rank-based** (`member < admin < owner`): requiring `'member'` is satisfied
by member/admin/owner; requiring `'admin'` is satisfied by admin/owner; etc. Passing an
array (`requireOrgRole(['admin', 'owner'])`) means "any of these" — the lowest-ranked
entry is the effective minimum. The org is taken from `req.orgId` (set by `resolveOrg`),
falling back to the route's `:id` param. → `401` if not signed in, `403` if not a member
or the role rank is too low.

The module also re-exports `requireAuth()` (reading `req.auth`) for routes that need
authentication but no specific org role.

## The org / member / invite model

Three tables, all auto-created on first run:

- **`organizations`** — `id`, `name`, `created_by`, `created_at`.
- **`organization_members`** — `(org_id, user_id)` primary key, `role`
  (`owner`/`admin`/`member`, default `member`), `created_at`. Creating an org inserts
  the owner row in the **same transaction**, so an org always has an owner.
- **`org_invites`** — `id`, `org_id`, `email`, `role`, unique `token`, `expires`,
  `created_at`. Invites are single-use, expire after 7 days, and are deleted on
  acceptance (or when found expired). The invite email is informational — whoever holds
  the token can redeem it (a typical "invite link" flow).

The accept link is built as `${APP_URL}/orgs/invites/accept?token=…`.

## How it works (the production pattern)

- **Independent of auth**: the module never imports from `../auth`. It only **reads
  `req.auth`**, which the auth module's `authMiddleware` populates on every request —
  so there's no cross-module coupling, just an ordering requirement (auth first).
- **Inline authorization**: routes resolve membership from the store at the top of each
  handler (one source of truth, no middleware-ordering surprises) rather than relying on
  a positional guard.
- **Last-owner protection**: `DELETE …/members/:userId` refuses to remove the final
  owner (`countOwners(orgId) <= 1`), so an org can never be orphaned.

## Files (all yours to edit)

```
src/modules/tenancy/
  config.ts      # TENANCY_DB_FILE + APP_URL (from env)
  store.ts       # SQLite organizations + organization_members + org_invites (auto-created tables)  <- swap for prod DB
  middleware.ts  # resolveOrg() context + requireOrgRole / requireAuth guards (read req.auth)
  routes.ts      # create/list orgs, org + members, invites + accept, remove member
  index.ts       # exports
```

## Env

| Key | Default | Purpose |
|---|---|---|
| `TENANCY_DB_FILE` | `./data/tenancy.db` | SQLite store location |
| `APP_URL` | `http://localhost:3000` | Public base URL — used to build invite accept links |

## Production notes

- **Auth first**: tenancy reads `req.auth` (set by the auth module's `authMiddleware`). Add and wire the `auth` module before tenancy, or the routes/guards always 401.
- **Database**: the module ships a self-contained SQLite store (organizations + members + invites) so it works immediately. For production, point `TENANCY_DB_FILE` at a durable volume, or replace `store.ts` with your own DB layer (the rest of the module only depends on the `store` interface).
- **Wiring order**: register `app.use(resolveOrg())` **after** `app.use(authMiddleware)` so `req.auth` is available when org context is resolved, then `registerTenancyRoutes(app)`.
