import type { Project } from '../types.js';
import { packageName, relativeToPart } from './shared.js';

export type RouteLayout = 'app' | 'auth' | 'bare';
const LAYOUTS: readonly RouteLayout[] = ['app', 'auth', 'bare'];

/** The folders gen owns, one per layout, plus the pre-layout folder that is now always stale. */
export const ROUTE_DIRS: readonly string[] = [
  ...LAYOUTS.map(l => `apps/web/app/(${l})/(modules)`),
  'apps/web/app/(modules)',
];

/** One re-export per entry of every module's `web.next.routes`. */
export function genWebRoutes(project: Project): Record<string, string> {
  const out: Record<string, string> = {};
  const owner: Record<string, string> = {};
  for (const mod of project.modules) {
    // The schema may still type a route as a plain string; accept both forms.
    const routes = (mod.manifest.web?.next?.routes ?? {}) as Record<
      string,
      string | { page: string; layout?: string }
    >;
    for (const [url, value] of Object.entries(routes)) {
      const file = typeof value === 'string' ? value : value.page;
      const layout = (typeof value === 'string' ? undefined : value.layout) ?? 'app';
      if (!LAYOUTS.includes(layout as RouteLayout)) {
        throw new Error(
          `Route "${url}" of module "${mod.name}" has an unknown layout "${layout}".`
        );
      }
      if (!url.startsWith('/') || url.split('/').includes('..')) {
        throw new Error(`Module "${mod.name}" has an invalid route path "${url}".`);
      }
      const clean = url.length > 1 ? url.replace(/\/+$/, '') : '';
      if (owner[clean] !== undefined) {
        throw new Error(
          `Modules "${owner[clean]}" and "${mod.name}" both claim the web route "${url}".`
        );
      }
      owner[clean] = mod.name;
      const page = relativeToPart('web', file)
        .replace(/^\.\//, '')
        .replace(/\.[cm]?[jt]sx?$/, '');
      if (page.startsWith('..')) {
        throw new Error(`Route "${url}" of module "${mod.name}" points outside web/: ${file}`);
      }
      // Exactly the one-line re-export the spec gives; the whole folder is gen-owned anyway.
      out[`apps/web/app/(${layout})/(modules)${clean}/page.tsx`] =
        `export { default } from '${packageName(mod.name, 'web')}/${page}';\n`;
    }
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}
