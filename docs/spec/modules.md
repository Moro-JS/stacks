# The first-party modules

Every module and provider in the bundled registry, by the plain title people see in `list`. Each module folder has a README with its options, routes and limits; the manifest fields are in [module-manifest.md](module-manifest.md).

## Feature modules

| Title | Module | What it does |
|---|---|---|
| API docs | `api-docs` | An OpenAPI 3.1 document and a reference page, generated from the routes your project registers. |
| Sign-in | `auth` | Email and password sign-in, social providers, sessions and bearer tokens through Better Auth. |
| Billing & plans | `billing` | Plans, subscriptions and invoices on Stripe, with a mock mode for development. |
| Metrics (Prometheus) | `metrics` | Prometheus metrics for every process: requests by route, jobs, in-flight, Node.js runtime. |
| Rate limiting | `rate-limit` | App-wide request limits counted in the shared cache, so they hold across replicas. |
| Realtime (WebSockets) | `realtime` | Pushes events from the server to browsers over WebSockets, by room. |
| Security headers & CORS | `security` | Security headers on every API response, CORS for other origins and a request body size limit. |
| Organizations & teams | `tenancy` | Organizations, memberships and invites. |
| Tracing (OpenTelemetry) | `tracing` | OpenTelemetry server spans for every API request, sent wherever your SDK exports them. |
| File uploads | `uploads` | Signed-in people upload, list, download and delete files on the project's file storage. |

## Providers

| Title | Module | Slot | What it does |
|---|---|---|---|
| PostgreSQL | `db-postgres` | `db` | PostgreSQL through Drizzle. |
| MySQL | `db-mysql` | `db` | MySQL 8 through Drizzle. |
| SQLite | `db-sqlite` | `db` | SQLite in a local file, through Drizzle and libSQL. Single replica only. |
| Background jobs | `queue-db` | `queue` | Background jobs in the project database, claimed with SKIP LOCKED. |
| Email: print to terminal | `mail-console` | `mailer` | Prints each message to the log instead of sending it. For development. |
| Email: SMTP | `mail-smtp` | `mailer` | Sends mail through any SMTP server with nodemailer. |
| Email: Resend | `mail-resend` | `mailer` | Sends mail through the Resend HTTP API. |
| Cache: in memory | `cache-memory` | `cache` | In-process cache with TTL and LRU eviction. Single replica only. |
| Cache: Redis | `cache-redis` | `cache` | Cache shared by every replica, on Redis. |
| Realtime scaling: Redis | `pubsub-redis` | `pubsub` | Carries messages between replicas and processes over Redis publish/subscribe. |
| File storage: local disk | `storage-local` | `storage` | File storage on the local disk with signed download links. Single replica only. |
| File storage: S3 | `storage-s3` | `storage` | File storage on any S3-compatible service (AWS S3, Cloudflare R2, MinIO). |

## Starters

| Title | Stack | Contents |
|---|---|---|
| API starter | `api` | `security`; providers `queue-db` |
| SaaS starter | `saas` | `auth`, `tenancy`, `billing`, `security`, `rate-limit`; providers `queue-db`, `mail-console`, `cache-memory` |

`rate-limit` is in `saas` because that stack has a cache. The other modules are added with `morojs-stacks add <name>`.
