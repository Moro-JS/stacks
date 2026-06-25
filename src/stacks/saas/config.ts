import type { SecurityOptions } from '../../runtime/security.js';
import type { DatabaseSetup } from '../../runtime/database.js';

/** Transactional email adapter. `'console'` (default) prints — needs no service. */
export type SaasMailAdapter = 'console' | 'resend' | 'sendgrid' | 'ses' | 'nodemailer';

/** Transactional email options. */
export interface SaasEmailOptions {
  /** Mail adapter. Default `'console'` (zero-infra; prints to the logger). */
  adapter?: SaasMailAdapter;
  /** Default `from` address. Default `'noreply@example.com'`. */
  from?: string;
}

/**
 * User-facing options for the `saas` stack (all optional, all overridable).
 *
 * Defaults are production-leaning in shape but test-safe in infra: the stack boots
 * with sqlite-in-memory, a console mailer, and an in-process queue, so it runs with
 * zero external services. The functional `auth` and `billing` modules are composed
 * into the saas scaffold (so register/login/subscriptions work out of the box).
 */
export interface SaasStackOptions {
  /** Service name used in email and health. Default `'app'`. */
  name?: string;
  /**
   * Application database. Default `{ type: 'sqlite', connection: { memory: true } }`
   * (boots with no infra). Override to `{ type: 'postgres', connection: {...} }` for
   * production — composed layers reuse this connection via the DI container.
   */
  database?: DatabaseSetup;
  /** Transactional email. Default `{ adapter: 'console', from: 'noreply@example.com' }`. */
  email?: SaasEmailOptions;
  /** CORS. Default `true`. */
  cors?: SecurityOptions['cors'];
  /** Security headers. Default `true`. */
  helmet?: SecurityOptions['helmet'];
  /** Compression. Default `true`. */
  compression?: SecurityOptions['compression'];
  /** Health endpoints. Default `true`. */
  health?: boolean | { path?: string; serviceName?: string };
}

/** Fully-resolved `saas` config (after defaults are applied). */
export interface SaasStackConfig {
  name: string;
  database: DatabaseSetup;
  email: { adapter: SaasMailAdapter; from: string };
  cors: SecurityOptions['cors'];
  helmet: SecurityOptions['helmet'];
  compression: SecurityOptions['compression'];
  health: false | { path: string; serviceName: string };
}

export function resolveSaasConfig(options: SaasStackOptions): SaasStackConfig {
  const name = options.name ?? 'app';
  return {
    name,
    // sqlite-in-memory boots with zero infra; production overrides to postgres/mysql.
    database: options.database ?? { type: 'sqlite', connection: { memory: true } },
    email: {
      adapter: options.email?.adapter ?? 'console',
      from: options.email?.from ?? 'noreply@example.com',
    },
    cors: options.cors ?? true,
    helmet: options.helmet ?? true,
    compression: options.compression ?? true,
    health:
      options.health === false
        ? false
        : {
            path: (options.health as { path?: string })?.path ?? '/health',
            serviceName: (options.health as { serviceName?: string })?.serviceName ?? name,
          },
  };
}
