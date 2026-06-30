import type { AppConfig, DeepPartial } from '@morojs/moro';

// MoroJS configuration — loaded automatically by createApp(). Tune your server,
// logging, jobs and module defaults here.
//
// Security (CORS, security headers, rate limiting) is wired by the api
// stack preset in src/index.ts, so it's intentionally NOT duplicated here.
//
// Note: this file is loaded at runtime. In dev ('npm run dev' via tsx) it
// loads as TypeScript. If you run the compiled app with plain 'node', rename it to
// moro.config.cjs and use module.exports (see MoroJS docs on config files).
const isProd = process.env.NODE_ENV === 'production';

const config: DeepPartial<AppConfig> = {
  server: {
    port: Number(process.env.PORT) || 3000,
    host: process.env.HOST || 'localhost',
    bodySizeLimit: '10mb',
  },
  logging: {
    level: (process.env.LOG_LEVEL as 'debug' | 'info' | 'warn' | 'error') || (isProd ? 'info' : 'debug'),
    format: isProd ? 'json' : 'pretty',
  },
  modules: {
    // Module routes mount at `{apiPrefix}/v{version}/{name}`. With '/' they're at
    // e.g. /v1.0.0/users (versioned, no /api prefix). Set to '/api/' if you prefer.
    apiPrefix: '/',
    // Modules are loaded explicitly in src/index.ts, so auto-discovery is off to
    // avoid registering them twice.
    autoDiscovery: { enabled: false },
  },
  jobs: {
    enabled: true,
    // Single-instance dev default: skip leader election (avoids the recurring
    // "leader lock held by another instance" log). Enable it for multi-replica deploys.
    leaderElection: { enabled: false },
  },
  // This project routes via modules + the stack preset, not file-based ./src/routes.
  routing: false,
};

export default config;
