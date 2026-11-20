// `saas` stack — "Start a SaaS, batteries included."
//
// A stack is a BUNDLE: a base app + cross-cutting config + a set of functional
// modules. The saas scaffold composes the `auth`, `tenancy`, `billing` and `jobs`
// modules (installed via `add`) and the preset wires the rest — a shared database,
// security, transactional email and health. Everything boots with zero external
// services by default (sqlite-in-memory + console mailer + in-process queue).
import { defineStack } from '../../contract/define-stack.js';
import { ensureDatabase } from '../../runtime/database.js';
import { registerHealth } from '../../runtime/health.js';
import { applySecurity } from '../../runtime/security.js';
import { registerRoot } from '../../runtime/routes.js';
import {
  resolveSaasConfig,
  type SaasStackOptions,
  type SaasStackConfig,
  type SaasMailAdapter,
} from './config.js';

export type {
  SaasStackOptions,
  SaasStackConfig,
  SaasEmailOptions,
  SaasMailAdapter,
} from './config.js';

// Re-export the guards so SaaS apps can `import { requireAuth } from '@morojs/stacks'`
// to protect their tenant-scoped routes (the composed auth module populates `req.auth`).
export {
  requireAuth,
  requireRole,
  requireAdmin,
  requirePermission,
  optionalAuth,
  passes,
} from '../../runtime/guards.js';

export const saasStack = defineStack<SaasStackOptions, SaasStackConfig>({
  name: 'saas',
  version: '1.0.0',
  description:
    'Start a SaaS — bundles auth, multi-tenancy, billing and jobs over a shared database.',
  jobToBeDone:
    'Stand up a multi-tenant SaaS backend with working auth, orgs, billing, email and background jobs.',
  category: 'core',
  runtimes: ['node'],

  defaults: options => resolveSaasConfig(options ?? {}),

  composes: config => {
    const items = [
      `application database (${config.database.type})`,
      'auth module (register/login/sessions/OAuth/password-reset)',
      'tenancy module (orgs/members/invites)',
      'billing module (plans/subscriptions/invoices/Stripe)',
      'jobs module (queue + scheduler)',
      `transactional email (${config.email.adapter})`,
    ];
    if (config.health) items.push('health endpoints');
    return items;
  },

  // Preset peer deps are a pure function of the chosen db + mail adapter (the zero-infra
  // defaults pull in nothing). The composed modules declare their own deps separately.
  peerDependencies: config => {
    const deps: { name: string; version: string; reason: string }[] = [];

    const dbDriver: Record<string, { name: string; version: string }> = {
      postgres: { name: 'pg', version: '>=8.16.3' },
      postgresql: { name: 'pg', version: '>=8.16.3' },
      mysql: { name: 'mysql2', version: '>=3.23.1' },
      sqlite: { name: 'better-sqlite3', version: '>=12.2.0' },
      mongodb: { name: 'mongodb', version: '>=6.19.0' },
    };
    const db = dbDriver[config.database.type];
    if (db) deps.push({ ...db, reason: `Database driver (${config.database.type})` });

    const mailDriver: Record<SaasMailAdapter, { name: string; version: string } | null> = {
      console: null,
      resend: { name: 'resend', version: '>=6.12.3' },
      sendgrid: { name: '@sendgrid/mail', version: '>=8.1.6' },
      ses: { name: '@aws-sdk/client-ses', version: '>=3.974.0' },
      nodemailer: { name: 'nodemailer', version: '>=10.1.4' },
    };
    const mail = mailDriver[config.email.adapter];
    if (mail) deps.push({ ...mail, reason: `Email provider (${config.email.adapter})` });

    return deps;
  },

  provides: ['shared database', 'transactional email', 'security + health'],

  setup: async ({ app, config, logger }) => {
    // 1. Database first, so every composed module (auth/tenancy/billing) reuses one
    //    shared connection via the DI container instead of opening its own.
    await ensureDatabase(app, config.database, logger);

    // 2. Security: headers, CORS, compression, global rate limit.
    await applySecurity(
      app,
      {
        cors: config.cors,
        helmet: config.helmet,
        compression: config.compression,
        rateLimit: { requests: 100, window: 60_000 },
      },
      logger
    );

    // 3. Transactional email. The console adapter prints to the logger and needs no
    //    service, so the app sends mail in dev/CI without a provider; swap the adapter
    //    (resend/sendgrid/...) + supply creds for production.
    app.mailInit({ adapter: config.email.adapter, from: config.email.from });
    logger.info(`Email wired (${config.email.adapter}, from ${config.email.from})`);

    // 4. The functional features — auth, multi-tenancy, billing and background jobs —
    //    are the `auth` / `tenancy` / `billing` / `jobs` modules, composed into the
    //    saas scaffold (registry `modules: [...]`). Nothing to wire here in the preset.

    // 5. Health.
    if (config.health !== false) {
      registerHealth(
        app,
        { path: config.health.path, serviceName: config.health.serviceName },
        logger
      );
    }

    // 6. Base route — `GET /` confirms the app is up (and lists routes in dev).
    registerRoot(app, {
      name: config.name,
      health: config.health !== false ? config.health.path : '/health',
    });
  },
});
