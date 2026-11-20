// Base project files shared by every scaffolded stack — the package.json,
// tsconfig, env files, gitignore and README. The stack template layers its owned
// src/** and tests/** on top.
import type { GeneratedFile, ScaffoldContext } from './types.js';
import { VERSIONS } from './versions.js';

export interface BaseProjectInputs extends ScaffoldContext {
  /** Display name of the stack (for the README). */
  stackName: string;
  /** Merged runtime dependencies (moro + stacks + stack + db). */
  dependencies: Record<string, string>;
  /** Merged dev dependencies. */
  devDependencies: Record<string, string>;
  /** Merged npm scripts (base + template). */
  scripts: Record<string, string>;
  /** Merged env keys -> example values. */
  env: Record<string, string>;
}

const sortObject = (obj: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(obj).sort(([a], [b]) => a.localeCompare(b)));

function packageJson(input: BaseProjectInputs): string {
  const pkg = {
    name: input.projectName,
    version: '0.1.0',
    private: true,
    type: 'module',
    description: `A MoroJS app built with the ${input.stackName} stack.`,
    scripts: {
      dev: 'tsx watch src/index.ts',
      build: 'tsc',
      start: 'node dist/index.js',
      test: 'node --import tsx --test tests/*.test.ts',
      ...input.scripts,
    },
    dependencies: sortObject(input.dependencies),
    devDependencies: sortObject(input.devDependencies),
    engines: { node: '>=20.0.0' },
  };
  return JSON.stringify(pkg, null, 2) + '\n';
}

function tsconfig(): string {
  const cfg = {
    compilerOptions: {
      target: 'ES2022',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      lib: ['ES2022'],
      outDir: './dist',
      rootDir: './src',
      strict: true,
      esModuleInterop: true,
      skipLibCheck: true,
      forceConsistentCasingInFileNames: true,
      resolveJsonModule: true,
      declaration: false,
      sourceMap: true,
    },
    include: ['src/**/*'],
    exclude: ['node_modules', 'dist', 'tests'],
  };
  return JSON.stringify(cfg, null, 2) + '\n';
}

function moroConfig(input: BaseProjectInputs): string {
  return `import type { AppConfig, DeepPartial } from '@morojs/moro';

// MoroJS configuration — loaded automatically by createApp(). Tune your server,
// logging, jobs and module defaults here.
//
// Security (CORS, security headers, rate limiting) is wired by the ${input.stackName}
// stack preset in src/index.ts, so it's intentionally NOT duplicated here.
//
// Note: this file is loaded at runtime. In dev ('${input.packageManager} run dev' via tsx) it
// loads as TypeScript. If you run the compiled app with plain 'node', rename it to
// moro.config.cjs and use module.exports (see MoroJS docs on config files).
const isProd = process.env.NODE_ENV === 'production';

const config: DeepPartial<AppConfig> = {
  server: {
    port: Number(process.env.PORT) || 3000,
    host: process.env.HOST || 'localhost',
    // Behind a load balancer or reverse proxy, set this: req.ip, rate limits, secure cookies and auth then see the real client and scheme. Leave it unset when the app is reached directly.
    // trustProxy: 1,
    bodySizeLimit: '10mb',
  },
  logging: {
    level: (process.env.LOG_LEVEL as 'debug' | 'info' | 'warn' | 'error') || (isProd ? 'info' : 'debug'),
    format: isProd ? 'json' : 'pretty',
  },
  modules: {
    // Module routes mount at \`{apiPrefix}/v{version}/{name}\`. With '/' they're at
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
`;
}

function gitignore(): string {
  return ['node_modules', 'dist', '.env', '.env.local', 'coverage', '*.log', '.DS_Store', ''].join(
    '\n'
  );
}

function envFile(env: Record<string, string>): string {
  const lines = Object.entries(env).map(([key, value]) =>
    value === '' ? `${key}=` : `${key}=${value}`
  );
  return lines.join('\n') + '\n';
}

function envExample(env: Record<string, string>): string {
  // Blank the values so the example never ships secrets.
  const lines = Object.keys(env).map(key => `${key}=`);
  return lines.join('\n') + '\n';
}

function readme(input: BaseProjectInputs): string {
  return `# ${input.projectName}

A [MoroJS](https://morojs.com) application scaffolded with the **${input.stackName}** stack
([\`@morojs/stacks\`](https://www.npmjs.com/package/@morojs/stacks)).

## Getting started

\`\`\`bash
${input.packageManager} install
cp .env.example .env   # then fill in any secrets
${input.packageManager} run dev
\`\`\`

The app boots on http://localhost:3000 (health at \`/health\`).

## What's wired for you

The \`${input.stackName}\` runtime preset wires the cross-cutting concerns. Your routes,
modules and schema live in \`src/\` — they're yours to own and edit.

## Scripts

| Script | Description |
|---|---|
| \`${input.packageManager} run dev\` | Run in watch mode (tsx) |
| \`${input.packageManager} run build\` | Compile to \`dist/\` |
| \`${input.packageManager} start\` | Run the compiled app |
| \`${input.packageManager} test\` | Run the example tests |

## Eject

When you outgrow the preset, expand its wiring into your own source:

\`\`\`bash
npx morojs-stacks eject ${input.stackName}
\`\`\`

This copies the preset's composition into \`src/stacks/${input.stackName}/\` so you own
it fully — no more magic, same underlying MoroJS modules.
`;
}

/** Build the base project files (everything except the stack's owned src/tests). */
export function buildBaseFiles(input: BaseProjectInputs): GeneratedFile[] {
  return [
    { path: 'package.json', content: packageJson(input) },
    { path: 'tsconfig.json', content: tsconfig() },
    { path: 'moro.config.ts', content: moroConfig(input) },
    { path: '.gitignore', content: gitignore() },
    { path: '.env', content: envFile(input.env) },
    { path: '.env.example', content: envExample(input.env) },
    { path: 'README.md', content: readme(input) },
  ];
}

/** Base dev dependencies every generated project needs (TS toolchain). */
export function baseDevDependencies(): Record<string, string> {
  return {
    typescript: VERSIONS.typescript,
    tsx: VERSIONS.tsx,
    '@types/node': VERSIONS.typesNode,
  };
}
