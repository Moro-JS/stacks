# Moro Stacks Strategy — `@morojs/stacks`

**Status:** ✅ Implemented (v0.1.0) — see [Implementation status](#implementation-status)
**Author:** Chris M
**Date:** 2026-06-23
**Decision owner:** Chris M
**Related:** [CONTENT_STRATEGY.md](CONTENT_STRATEGY.md) — the headless-CMS idea, reframed here as *one candidate stack*.

---

## Implementation status

This proposal is **built** — and the model evolved one step past the original framing into **two layers**: *modules* (à-la-carte features you `add`) and *stacks* (starter apps that **bundle** modules). The `@morojs/stacks` package ships:

- **Modules — the functional feature catalog** (`morojs add <name>`), real *owned* source copied into `src/modules/<name>/`: **auth** (email/password + JWT + OAuth + password-reset/verify), **billing** (plans/subscriptions/invoices/plan-gating, Stripe-ready), **tenancy** (orgs/members/invites), **jobs** (queue + scheduler), **graphql** (graphql-js + JIT), **realtime** (socket.io presence/rooms). Each ships its own SQLite store where relevant and boots with **zero external services**. Routes are versioned at `/v1.0.0/…`.
- **Stacks — starter-app bundles** (`morojs new app --stack=<name>`): **api** (clean REST baseline), **saas** (bundles auth + tenancy + billing + jobs over a shared DB + email/security/health), **edge** (serverless-first). A stack = base project + cross-cutting config + a set of modules (registry `modules: [...]`). Defined with `defineStack(...)` ([`src/contract`](src/contract)).
- **The contract + shared ejectable helpers** ([`src/runtime`](src/runtime)) — `defineStack`, RBAC guards, `applySecurity`, `ensureDatabase` (idempotent), `registerHealth`, env/response helpers. Docs: [STACK_CONTRACT.md](docs/STACK_CONTRACT.md), [AUTHORING_STACKS.md](docs/AUTHORING_STACKS.md).
- **CLI delivery** — a standalone `morojs-stacks` bin (`list` / `describe` / `new` / `eject` / `modules` / `add`) and delegation in the MoroJS CLI (`morojs-cli init --stack=…`, `morojs-cli add …`, `morojs-cli stack …`).
- **`eject`** — expands a stack's preset into the user's source ([docs/EJECT.md](docs/EJECT.md)). Modules are already owned source, so they need no eject.
- **Mandatory integration tests** ([`tests/e2e`](tests/e2e)) — every stack AND every module is booted in its own real Node process and asserted to serve; plus contract + scaffolder/eject/add unit tests. `npm run validate` is green and scaffolded projects typecheck against the real packages.

### How the open questions were resolved

- **Flagship / catalog:** built `api`, `saas`, `edge` stacks + the six modules above. The functional pieces (auth/billing/tenancy/…) are **modules**, not stacks — a cleaner separation than the original "everything is a stack" framing.
- **Preset boundary:** modules are fully-owned source (no preset/magic); stacks are a thin preset (DB/security/email/health) + a list of bundled modules. `eject` covers the stack preset; modules are already yours.
- **Composition:** a stack declares `modules: [...]`; scaffolding installs each via the same `add` mechanism, wiring them into the app entry. Shared DB reuse via `ensureDatabase` (idempotent).
- **Monetization:** OSS / adoption-driven (MIT).
- **Contract:** formalized ([docs/STACK_CONTRACT.md](docs/STACK_CONTRACT.md), [AUTHORING_STACKS.md](docs/AUTHORING_STACKS.md)) for both stacks and modules.
- **`content` stack:** deliberately **not** built — still gated on real demand + a crisp "why not Payload."

The sections below are the original proposal, preserved as a historical record (it predates the modules/stacks split — read the current [README](README.md) for the shipped model).

---

## TL;DR

Moro already has 30+ integrations (auth, DBs, ORMs, validation, GraphQL, queues, email, websockets, gRPC, multi-runtime). Users rarely struggle because a feature is *missing* — they struggle **wiring those features together correctly** (middleware order, config, sane defaults, schema, env). That gap is the real friction, and it's where most of the time-to-first-working-app is lost.

**Stacks** close that gap: curated, end-to-end-tested bundles of Moro modules, pre-wired with opinionated-but-overridable defaults. `auth stack`, `saas stack`, `realtime stack`, `api stack` — each one boots into a working app.

This is a **horizontal accelerant** that benefits ~every Moro user, is mostly *composition of things that already exist* (weeks, not quarters), is reversible (it's a template + thin wiring), and is the natural evolution of the CLI Moro already ships (`init --features=auth,websocket,docs`). It's a far stronger first bet than building a vertical CMS product. The CMS becomes just **one possible stack**, built later only if demand and differentiation are real.

---

## 1. The problem stacks solve

Moro's value prop is breadth + performance. But breadth creates a paradox: the more integrations exist, the more *assembly* a new user faces.

A developer starting a typical app has to:
- pick + install auth (Auth.js/better-auth), wire sessions, configure OAuth providers, define a user schema, add RBAC guards;
- pick a DB + ORM (Drizzle + Postgres), set up migrations, connection config;
- add validation, error handling, rate limiting, health checks, docs;
- get middleware ordering and config right across all of it.

None of that is *hard* in Moro individually — but assembled, it's a day or two of plumbing before writing a line of business logic. **That assembly is the friction, and it's the same assembly for almost everyone.**

The #1 driver of framework adoption is *time-to-first-working-app*. Stacks attack exactly that. (This is precisely why create-t3-app, Laravel starter kits, and Nest schematics succeeded.)

---

## 2. What a "stack" is

A stack is a **named, opinionated, tested composition of Moro modules** that boots into a working slice of an app. Three possible delivery shapes:

| Shape | What it is | Pros | Cons |
|---|---|---|---|
| **Runtime preset** | A factory you `app.use()` that registers + wires several modules with defaults | Tiny user code; upgradeable via version bump; central fixes | "Magic"; less transparent; bounded by exposed options |
| **Scaffolding template** | CLI generates real files you own (routes, config, schema) | Full ownership + transparency; infinitely customizable | No upgrade path (it's your code); more generated boilerplate |
| **Both** *(recommended)* | A thin runtime preset for the wiring + a CLI template that scaffolds the app-specific surface and pulls the preset in | Best of both: small maintained core + an owned, working starting point | Slightly more to build/maintain |

### Recommendation: both, layered

- **Runtime preset (`@morojs/stacks`)** owns the wiring that genuinely benefits from being maintained centrally: middleware composition, security defaults, RBAC plumbing, schema helpers. Bump the package, get fixes.
- **CLI template** scaffolds the *app-specific* surface you should own — your routes, your schema, your env, example modules — and wires in the preset.
- **Everything is ejectable** (§6): you can always expand the preset into your own source and drop to raw modules.

---

## 3. Anatomy of a stack

Each stack declares:

1. **Composed modules** — the Moro integrations it pulls in, as *optional peer deps* (consistent with Moro's existing `peerDependenciesMeta` pattern).
2. **Opinionated config defaults** — security headers, rate limits, session settings, CORS — all overridable.
3. **Wiring** — module registration + DI bindings. (Moro's intelligent routing auto-orders middleware, so the stack supplies *what*, not fragile ordering.)
4. **Schema + migrations** where relevant (via Drizzle).
5. **Starter code / example routes** — scaffolded by the CLI template.
6. **An end-to-end integration test** — proves the stack actually boots and serves. This is non-negotiable: a stack that isn't continuously tested is a liability.
7. **Docs** — what it includes, what to override, how to eject.

---

## 4. Candidate stack catalog

Ship a small core set first; expand on demand. (Don't build all of these speculatively.)

| Stack | Composes | Job-to-be-done |
|---|---|---|
| **`api`** | REST + validation (Zod) + error handling + rate limiting + Swagger docs + health | The minimal "build a clean API" baseline |
| **`auth`** | Auth.js/better-auth + sessions + RBAC + user schema (Drizzle) + protected-route helpers + OAuth | Drop-in authentication + authorization |
| **`saas`** | `auth` + multi-tenancy + billing hooks + email (Resend) + jobs (BullMQ) + DB | "Start a SaaS" — batteries included |
| **`realtime`** | websockets (uWS/socket.io) + presence + rooms + Redis pub/sub | Live/collaborative features |
| **`jobs`** | queue (Bull/RabbitMQ/SQS/Kafka) + worker threads + scheduling + retry/circuit-breaker | Background processing |
| **`graphql`** | Pothos schema + DataLoader + graphql-jit + auth integration | Type-safe GraphQL API |
| **`edge`** | Edge/Workers-optimized config + KV/cache patterns | Serverless-first deploys |
| **`content`** | *(see [CONTENT_STRATEGY.md](CONTENT_STRATEGY.md))* | A headless CMS — built only if demand + a crisp "why not Payload" |

**Note:** `content` is deliberately last and conditional. Under the stacks model it's no longer a flagship — it's one vertical stack, justified by the same gates as any other.

---

## 5. Example developer experience (target)

**Runtime preset — tiny app code, fully wired:**

```typescript
import { createApp } from '@morojs/moro';
import { saasStack } from '@morojs/stacks';

const app = createApp();

app.use(saasStack({
  database: 'postgres',
  auth: { providers: ['github', 'google'], rbac: true },
  email: 'resend',
  jobs: 'bullmq',
}));

app.listen(3000);
// Wired for you: auth routes + correctly-ordered session middleware,
// user/org schema + migrations, RBAC guards, transactional email,
// a background job runner, and health/docs endpoints.
```

**CLI — scaffold an owned, working project:**

```bash
morojs-cli init my-saas --stack=saas --runtime=node --database=postgres
cd my-saas && npm run dev
# Generates example modules, env, and tests that USE the saas preset —
# ready to customize. Extends the existing `init --features=...` flow.
```

**Eject — when you outgrow the preset:**

```bash
morojs-cli stack eject saas
# Expands the preset's wiring into your own source. No more magic,
# full ownership, still using the same underlying Moro modules.
```

---

## 6. Design principles

1. **Opinionated defaults, fully overridable.** A stack is a strong starting point, never a cage. Every default can be replaced.
2. **Ejectable.** You can always drop from a stack to its raw modules. No lock-in.
3. **Composable.** Stacks layer (`auth` + `realtime`). Define clear composition rules so they don't fight over the same config.
4. **Runtime-aware.** Each stack states which runtimes it supports (Node/Edge/Lambda/Workers); the `edge` stack is the serverless-first variant.
5. **Thin — wiring, not new features.** A stack composes existing capability. If a stack *needs* new core functionality, that belongs in core/modules, not hidden in the stack.
6. **Tested end-to-end.** Every stack ships an integration test in CI proving it boots and serves. Untested wiring rots silently.

---

## 7. How it plugs into what exists

Stacks are not a new subsystem — they sit on top of three things Moro already has:

- **Module system** ([MODULES_GUIDE.md](docs/MODULES_GUIDE.md)) — stacks register modules; they *are* meta-modules.
- **Intelligent routing / auto middleware ordering** — the stack declares *what* middleware to include; Moro handles ordering, removing the most error-prone part of manual assembly.
- **The CLI** (`morojs-cli init --features=...`) — stacks are the curated, tested evolution of feature flags: `--stack=saas`.

This is why the cost is "weeks, mostly composition" rather than a new product.

---

## 8. Phased roadmap & decision gates

| Phase | Deliverable | Effort | Gate to proceed |
|---|---|---|---|
| **0 — Define the contract + 1 flagship** | A stack spec (the anatomy in §3) + build **one** stack (`auth` or `saas`) as both runtime preset *and* CLI template. Prove the pattern end-to-end. | Weeks | Always worth doing — validates the model cheaply. |
| **1 — Core set** | Ship `api`, `auth`, `realtime`; wire `--stack=` into the CLI; eject command. | ~1 quarter | Phase 0 stack is adopted / well-received. |
| **2 — Expand on demand** | `jobs`, `graphql`, `edge` — built only where requested. | Incremental | Concrete demand per stack. |
| **3 — Community stacks** | Publish the stack contract so third parties ship `@org/moro-stack-x`; optional registry. | Incremental | A healthy first-party catalog + external interest. |
| **— `content` stack** | The headless CMS, as one stack. | High (see content doc) | Real demand **and** a crisp "why not Payload" — same bar as before. |

**Rule:** clear each gate before the next. Don't pre-build the whole catalog.

---

## 9. Risks & mitigations

| Risk | Mitigation |
|---|---|
| **"Magic"/opacity** — users don't trust what they can't see | First-class `eject`; transparent docs; preset code is open and small |
| **Maintaining N stacks** | Keep stacks thin; share the §3 contract; push breadth to community stacks (Phase 3) |
| **Version skew** between a stack and its modules | Semver discipline + the mandatory per-stack integration test in CI |
| **Over-opinionation** | Everything overridable; stacks are starting points, principle #1 |
| **Templates that rot** | The maintained value lives in the runtime preset; templates stay minimal and are CI-tested |
| **Scope creep into "features"** | Principle #5 — new capability goes in core/modules, never smuggled into a stack |

---

## 10. Stacks vs the CMS — the decision

| | Prebuilt stacks | Headless CMS (`@morojs/content`) |
|---|---|---|
| **Job** | Help me *start* fast, wired right | Give me a *finished* content capability |
| **Shape** | Horizontal — every app | Vertical — content-heavy apps only |
| **What you build** | Composition + glue of existing modules | A new product |
| **Cost** | Weeks | Multiple quarters + permanent maintenance |
| **Audience** | ~100% of users | ~20% of users |
| **Competes with** | create-t3-app, Laravel kits | Strapi, Payload, Directus (funded, mature) |
| **Risk** | Reversible | A vertical product war |

The CMS's purpose was already feeling fuzzy — which is the tell that it shouldn't be the flagship. Stacks have an obvious, broad purpose and ride on existing investment.

---

## 11. Recommendation

1. **Build stacks.** Start with the contract (§3) + one flagship stack (`saas` or `auth`) as preset + template.
2. **Deliver both shapes** — runtime preset for wiring, CLI template for the owned surface, `eject` for the exit.
3. **Extend the existing CLI** (`--stack=`) rather than inventing a parallel tool.
4. **Expand the catalog on demand**, not speculatively.
5. **Demote the CMS to one candidate `content` stack** — built later, only against the same demand + "why not Payload" bar. Keep [CONTENT_STRATEGY.md](CONTENT_STRATEGY.md) as the design for *that* stack if/when it's greenlit.

---

## Open questions

- Flagship stack: `auth` (smaller, faster to prove) or `saas` (more impressive, more surface)?
- Preset boundary: how much wiring lives in the maintained preset vs the ejectable template?
- Composition rules when stacks overlap (e.g. two stacks both want a DB connection or session config)?
- Is there a monetization angle (e.g. premium/enterprise stacks), or is this purely adoption-driven and OSS?
- Stack contract: do we formalize it enough for third-party stacks now, or keep it first-party until the pattern settles?
