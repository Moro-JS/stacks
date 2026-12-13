import { fileURLToPath } from 'node:url';
import { transpilePackages } from './modules.gen.mjs';

const apiUrl = process.env.API_INTERNAL_URL || 'http://localhost:3000';

/** @type {import('next').NextConfig} */
const config = {
  output: 'standalone',
  // Module and workspace packages are TypeScript source, so Next compiles them itself. The shell
  // runtime is bundled with them so every layer sees one copy of its per-request state.
  transpilePackages: ['@stack/ui', '@morojs/stacks', ...transpilePackages],
  // The standalone trace must include workspace packages, which live above this folder.
  outputFileTracingRoot: fileURLToPath(new URL('../..', import.meta.url)),
  async rewrites() {
    // One origin for the browser, as behind the ingress.
    return [{ source: '/api/:path*', destination: `${apiUrl}/api/:path*` }];
  },
};

export default config;
