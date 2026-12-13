# Capabilities

A capability is a named, typed service. Modules never name each other or a provider; they name capabilities. That is what lets a module move between apps, and lets one implementation be swapped for another.

## Rules

- A module lists capabilities in `provides`, `requires` and `optional`.
- Exactly one installed module provides each capability. Two providers for one capability is an install-time error.
- Load order follows `requires`. A missing required capability stops the process at boot, naming the module that needs it and the modules in the registry that provide it.
- A module reads a capability with `ctx.use('mailer')` (throws if absent) or `ctx.maybe('mailer')` (returns `undefined`).
- The capability names and interfaces below are owned by the kit and versioned with it. A module cannot invent a new shared capability; it can only expose its own API through its contract.

## The set

| Capability | Provided by | What it gives a module |
|---|---|---|
| `db` | a database provider | the Drizzle database (`Db`) and `transaction()` |
| `identity` | auth | who is making the request |
| `tenant` | tenancy | which organisation the request is for, and the caller's role in it |
| `queue` | a queue provider (database by default) | enqueue a job; register a processor |
| `events` | the kit, on top of `queue` | emit an event inside a transaction; subscribe |
| `mailer` | a mail provider | send a message |
| `cache` | a cache provider | get, set, delete with a TTL |
| `realtime` | realtime | publish to a room across all replicas |
| `storage` | a storage provider | put, get and sign URLs for files |
| `entitlements` | billing | what the caller's plan allows: a feature check and numeric limits |
| `pubsub` | a pub/sub provider | messages between processes, used by realtime to reach sockets on other replicas |

`db`, `queue` and `events` are always present. The rest depend on what is installed.

## `identity`

The request carries the minimum every provider can supply:

```ts
interface Identity {
  isAuthenticated: boolean;
  user: { id: string; email: string; name: string | null } | null;
}

interface IdentityCapability {
  get(req): Identity;                    // never throws
  require(req): Identity & { user: NonNullable<Identity['user']> };  // throws 401
  getUser(id: string): Promise<Identity['user']>;
  getUsers(ids: string[]): Promise<NonNullable<Identity['user']>[]>;
}
```

Roles and permissions are deliberately not on the request. They are resolved by `authorize` (below), because with tenancy a role belongs to a membership, not to a user.

Other modules store a user as `t.ref()`: an id with no foreign key. They read user details through `getUser`/`getUsers`, never by joining the auth tables.

## `tenant`

```ts
interface TenantCapability {
  get(req): { orgId: string; role: string } | null;
  require(req): { orgId: string; role: string };   // throws 403
}
```

A table declared with `tenantScoped: true` gets an indexed `orgId` column. Filtering by it is the module's job: every query on such a table includes `eq(table.orgId, tenant.require(req).orgId)`. Nothing adds the condition automatically.

A module that lists `tenant` under `optional` works per user when tenancy is not installed and per organisation when it is.

## Authorisation

Modules declare the permissions they check in the manifest, and may suggest which roles should hold them:

```json
"permissions": ["org:read", "org:manage", "org:invite"],
"defaultRoles": {
  "owner": ["*"],
  "admin": ["org:read", "org:manage", "org:invite"],
  "member": ["org:read"]
}
```

`gen` collects every installed module's suggestions into `apps/api/src/roles.gen.ts`, so a freshly installed module is usable straight away. The project owns the final mapping in `apps/api/src/roles.ts`, layering its own choices on top:

```ts
import { defineRoles } from '@morojs/stacks/kit';
import { moduleRoles } from './roles.gen.js';

export const roles = defineRoles(moduleRoles, {
  owner: ['*'],
  member: ['billing:read'],                    // adds to what the role already has
  support: { replace: ['org:read'] },          // or replaces it outright
});
```

A module's code never names a role. It calls:

```ts
await ctx.authorize(req, 'org:invite');   // throws 401 or 403
```

Routes can declare the permission in the contract instead, and the kit calls `authorize` before the handler.

### Two roles, two kinds of permission

A signed-in caller holds two roles at once:

- a **platform role**, from the identity provider (`identity.getRole`), `user` by default
- an **organisation role**, from tenancy, when the request is for an organisation

and a module declares two kinds of permission:

- `permissions`: about one organisation's (or one user's) own data, such as `org:invite` or `billing:manage`
- `platformPermissions`: about the whole installation, such as `jobs:read`, which shows every tenant's background jobs

An ordinary permission is granted when either role's entry in the role map includes it. A platform permission is granted only through the platform role. An organisation role never satisfies one, whatever it is granted, including `'*'`.

When no tenancy module is installed there are no organisations, so a signed-in caller holds the reserved role `self` in place of an organisation role. It behaves like one: it can be granted ordinary permissions and never platform ones. A module uses it to say what a person may do with their own data when they are not in an organisation, for example `"self": ["billing:read", "billing:manage"]`. With tenancy installed nobody holds `self`, so those grants do not leak into organisations.

This matters because every user owns their personal organisation, and owners hold `'*'`. If `'*'` on an organisation role covered platform permissions, every signed-in user would hold all of them. So `'*'` on an organisation role means every organisation-level permission and nothing more.

A permission is always granted in the context of one organisation: the one `tenant.get(req)` returns. A module must therefore act on that organisation's id, never on an organisation id taken from the request body or query, or a caller could be authorised in one organisation and act on another. Routes that name an organisation in their path are resolved by tenancy to that organisation before the permission is checked.

## `mailer`

```ts
interface MailerCapability {
  send(message: { to: string; subject: string; text: string; html?: string }): Promise<void>;
}
```

The default provider prints to the console. Sending is done from a job, not inline in a request, so a slow provider never holds a response.

## `cache`, `realtime`, `storage`

```ts
interface CacheCapability {
  get<T>(key: string): Promise<T | null>;
  set(key: string, value: unknown, ttlSeconds?: number): Promise<void>;
  delete(key: string): Promise<void>;
}

interface RealtimeCapability {
  publish(room: string, event: string, data: unknown): Promise<void>;
}

interface StorageCapability {
  put(key: string, body: Uint8Array, options?: { contentType?: string }): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  signedUrl(key: string, expiresInSeconds: number): Promise<string>;
}
```

The in-memory cache provider is correct for one replica only. `doctor` reports it when more than one replica is configured.

Two providers fill `storage`, and both accept the same keys: `/`-separated names with no empty, `.` or `..` segment, no backslash or control character, and not absolute.

- `storage-local` keeps files on the local disk under `STORAGE_LOCAL_DIR`. A `signedUrl` link points at the module's own route, `/api/storage-local/download`, is signed with `STORAGE_LOCAL_SECRET` and expires; a bad or expired signature and a missing file get the same 404. A file is sent with its stored content type and `X-Content-Type-Options: nosniff`, as a download, except common image, audio, video and PDF types, which the browser may display. It is correct for one replica only, because every pod has its own disk, and `doctor --replicas` reports it. The generated chart mounts no volume for it, so in Kubernetes its files do not survive a pod restart: it is for development and single-machine installs, and `storage-s3` is the one to deploy with.
- `storage-s3` keeps files in any S3-compatible service (AWS S3, Cloudflare R2, MinIO), shared by every replica. `signedUrl` is a presigned GET link.

`get` returns `null` only for a key that does not exist; any other failure throws. A link is valid for at most seven days.
