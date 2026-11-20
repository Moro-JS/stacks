// Registry of addable modules. Each module's source lives under
// `templates/modules/<name>/` (shipped as package assets, copied verbatim into the
// user's project by `add`).
import type { ModuleManifest } from './module-types.js';

export const MODULE_REGISTRY: Record<string, ModuleManifest> = {
  auth: {
    name: 'auth',
    description: 'Email/password + JWT authentication you own — users, sessions, RBAC guards.',
    category: 'auth',
    dependencies: {
      // Self-contained SQLite store so auth works with zero external infra.
      'better-sqlite3': '^12.2.0',
    },
    devDependencies: {
      '@types/better-sqlite3': '^7.6.11',
    },
    env: {
      // Replaced with a generated value when written to .env (see add.ts)
      AUTH_SECRET: 'change-me-to-a-long-random-string',
      JWT_EXPIRES_IN: '1h',
      JWT_REFRESH_EXPIRES_IN: '7d',
      AUTH_DB_FILE: './data/auth.db',
      APP_URL: 'http://localhost:3000',
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: '',
      GOOGLE_CLIENT_ID: '',
      GOOGLE_CLIENT_SECRET: '',
    },
    wiring: {
      imports: ["import { authMiddleware, registerAuthRoutes } from './modules/auth/index.js';"],
      setup: ['app.use(authMiddleware);', 'registerAuthRoutes(app);'],
    },
    postAddNotes: [
      'Auth routes: register, login, logout, refresh, me + forgot-password, reset-password, verify-email, resend-verification, change-password, PATCH /me — all under /v1.0.0/auth.',
      "Protect routes with the guards: app.get(path).before(requireAuth()).handler(fn) — import requireAuth/requireRole from './modules/auth/index.js'.",
      'OAuth: set GITHUB_CLIENT_ID/SECRET (and/or Google) + APP_URL to enable GET /v1.0.0/auth/oauth/:provider sign-in.',
      'Reset/verify emails print to the console in dev — call setAuthMailer(...) to wire real email for production.',
      'Set AUTH_SECRET before deploying. Users persist in SQLite (AUTH_DB_FILE) — point it at a durable volume or swap src/modules/auth/store.ts for your production DB.',
    ],
  },

  billing: {
    name: 'billing',
    description:
      'Subscriptions & plans you own — plan gating, Stripe-ready (mock mode by default).',
    category: 'billing',
    dependencies: {
      'better-sqlite3': '^12.2.0',
    },
    devDependencies: {
      '@types/better-sqlite3': '^7.6.11',
    },
    env: {
      BILLING_DB_FILE: './data/billing.db',
      APP_URL: 'http://localhost:3000',
      STRIPE_SECRET_KEY: '',
      STRIPE_WEBHOOK_SECRET: '',
    },
    wiring: {
      imports: ["import { registerBillingRoutes } from './modules/billing/index.js';"],
      setup: ['registerBillingRoutes(app);'],
    },
    postAddNotes: [
      'Billing routes: plans, subscription, subscribe, change-plan, cancel, invoices, portal, usage, webhook — all under /v1.0.0/billing.',
      "Gate features by plan: app.get(path).before(requirePlan('pro')).handler(fn) — import requirePlan from './modules/billing/index.js'.",
      'Mock mode by default (no real charges). Set STRIPE_SECRET_KEY and run `npm i stripe` for real Stripe checkout, portal + webhooks.',
      'Billing reads req.auth — add the auth module first (`morojs add auth`).',
    ],
  },

  tenancy: {
    name: 'tenancy',
    description:
      'Real multi-tenancy you own — organizations, memberships, invites, org-scoped guards.',
    category: 'tenancy',
    dependencies: {
      'better-sqlite3': '^12.2.0',
    },
    devDependencies: {
      '@types/better-sqlite3': '^7.6.11',
    },
    env: {
      TENANCY_DB_FILE: './data/tenancy.db',
      APP_URL: 'http://localhost:3000',
    },
    wiring: {
      imports: ["import { resolveOrg, registerTenancyRoutes } from './modules/tenancy/index.js';"],
      // resolveOrg attaches req.orgId/req.orgRole (non-blocking) on every request.
      setup: ['app.use(resolveOrg());', 'registerTenancyRoutes(app);'],
    },
    postAddNotes: [
      'Org routes: POST/GET /v1.0.0/orgs, GET /v1.0.0/orgs/:id(/members), POST /v1.0.0/orgs/:id/invites, POST /v1.0.0/orgs/invites/accept, DELETE /v1.0.0/orgs/:id/members/:userId.',
      "req.orgId / req.orgRole are attached from the x-org-id header (or the caller's primary org). Gate routes with requireOrgRole('admin') via .before().",
      'Tenancy reads req.auth — add the auth module first (`morojs add auth`).',
    ],
  },

  jobs: {
    name: 'jobs',
    description:
      'Background processing you own — a queue, a processor and recurring scheduled jobs.',
    category: 'infra',
    dependencies: {
      // The default 'memory' adapter needs no external service. Bull/RabbitMQ/SQS/Kafka
      // adapters need their own driver (see postAddNotes).
    },
    env: {
      QUEUE_ADAPTER: 'memory',
      QUEUE_NAME: 'jobs',
      JOBS_SCHEDULE: '5m',
    },
    wiring: {
      imports: ["import { registerJobs } from './modules/jobs/index.js';"],
      setup: ['registerJobs(app);'],
    },
    postAddNotes: [
      'Mounts a queue + processor + a scheduled job, and a demo POST /v1.0.0/jobs/enqueue route. Replace the processor in src/modules/jobs/worker.ts.',
      'Default adapter is `memory` (zero infra). For Redis-backed queues set QUEUE_ADAPTER=bull and run `npm i bullmq ioredis` (rabbitmq→amqplib, sqs→@aws-sdk/client-sqs, kafka→kafkajs).',
    ],
  },

  graphql: {
    name: 'graphql',
    description:
      'A type-safe GraphQL endpoint you own — graphql-js schema, graphql-jit, auth-aware context.',
    category: 'api',
    dependencies: {
      graphql: '^16.12.0',
      'graphql-jit': '^0.8.7',
    },
    env: {
      GRAPHQL_PATH: '/v1.0.0/graphql',
    },
    wiring: {
      imports: ["import { registerGraphql } from './modules/graphql/index.js';"],
      // registerGraphql is async — await it (the app entry is top-level async).
      setup: ['await registerGraphql(app);'],
    },
    postAddNotes: [
      'Serves GET/POST at /v1.0.0/graphql with an example schema (src/modules/graphql/schema.ts) — edit it or pass your own to registerGraphql(app, { typeDefs, resolvers }).',
      'Resolvers get an auth-aware context ({ auth, user }). graphql-jit accelerates execution; pass a Pothos schema via { pothosSchema } for code-first.',
    ],
  },

  realtime: {
    name: 'realtime',
    description:
      'Live features you own — a WebSocket namespace with presence and rooms (socket.io).',
    category: 'realtime',
    dependencies: {
      'socket.io': '^4.8.1',
    },
    env: {
      REALTIME_NAMESPACE: '/realtime',
    },
    wiring: {
      imports: ["import { registerRealtime } from './modules/realtime/index.js';"],
      setup: ['registerRealtime(app);'],
      // The namespace speaks the Socket.IO protocol, so the app is created with the
      // framework's Socket.IO adapter. Without a `websocket` option listen() fails,
      // and a bare `websocket: {}` selects the native engine's plain-WebSocket
      // framing, which a Socket.IO client cannot connect to.
      appOptions: [
        {
          key: 'websocket',
          value: '{ adapter: new SocketIOAdapter() }',
          moroImports: ['SocketIOAdapter'],
        },
      ],
    },
    postAddNotes: [
      'This module uses the Socket.IO adapter. An app created with it runs on the Node.js HTTP server instead of the native engine: every HTTP route of the app is served by the Node backend, not only the WebSocket traffic.',
      'Serves a Socket.IO namespace at /realtime with acknowledged join / leave / message / presence events. Connect with socket.io-client: io("http://localhost:3000/realtime").',
      'It needs a listening server (app.listen()): a serverless entry (createAppEdge / createAppWorker / createAppLambda) cannot serve it.',
      'Presence and rooms are in-memory, per process. To fan rooms out across instances, pass a Socket.IO adapter (for example from @socket.io/redis-adapter) as createApp({ websocket: { options: { adapter } } }).',
    ],
  },
};

export const MODULE_NAMES = Object.keys(MODULE_REGISTRY);

export function getModuleManifest(name: string): ModuleManifest | undefined {
  return MODULE_REGISTRY[name];
}
