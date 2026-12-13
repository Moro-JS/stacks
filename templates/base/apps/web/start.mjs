// Runs the standalone server `next build` writes (output: 'standalone'). That server does not
// copy the static files or public/ itself, so this does it once, then starts it.
import { cpSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
// outputFileTracingRoot is the repository root, so the server sits at apps/web inside the bundle.
const server = here('.next/standalone/apps/web/server.js');

if (!existsSync(server)) {
  console.error('No build found. Run "npm run build" (or "pnpm build") in apps/web first.');
  process.exit(1);
}
if (existsSync(here('.next/static'))) {
  cpSync(here('.next/static'), here('.next/standalone/apps/web/.next/static'), { recursive: true });
}
if (existsSync(here('public'))) {
  cpSync(here('public'), here('.next/standalone/apps/web/public'), { recursive: true });
}

process.env.PORT = process.env.WEB_PORT || '3100';
process.env.HOSTNAME = process.env.WEB_HOST || '0.0.0.0';
await import(server);
