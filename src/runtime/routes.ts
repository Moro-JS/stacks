// Route introspection for the startup banner. Reads the routes the app actually
// registered with its HTTP server (populated during `listen`), so the banner reflects
// reality — the stack's own routes, your modules', and anything added via `morojs add`.
//
// MoroJS doesn't expose a public route accessor yet, so we read the http-server's route
// table defensively through a couple of known internal shapes. If those change, we
// degrade to printing nothing rather than throwing — the banner is a convenience, never
// load-bearing.

export interface RouteInfo {
  method: string;
  path: string;
}

/** Best-effort list of the routes registered on the app. Empty if introspection fails. */
export function getRouteTable(app: any): RouteInfo[] {
  try {
    const server = app?.coreFramework?.httpServer ?? app?.httpServer;
    const raw = server?.routes;
    if (!Array.isArray(raw)) return [];

    const seen = new Set<string>();
    const out: RouteInfo[] = [];
    for (const r of raw) {
      const method = String(r?.method ?? '').toUpperCase();
      const path = String(r?.path ?? '');
      if (!method || !path) continue;
      const key = `${method} ${path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ method, path });
    }
    // Group by path, then by method, so related routes sit together.
    out.sort((a, b) =>
      a.path === b.path ? a.method.localeCompare(b.method) : a.path.localeCompare(b.path)
    );
    return out;
  } catch {
    return [];
  }
}

/**
 * Print the registered route table to the console (call inside your `listen` callback —
 * routes are mounted by then). No-ops cleanly if there's nothing to show.
 */
export function logRoutes(app: any, log: (line: string) => void = console.log): void {
  const routes = getRouteTable(app);
  if (routes.length === 0) return;

  const width = Math.min(
    7,
    routes.reduce((m, r) => Math.max(m, r.method.length), 0)
  );
  log(`   Routes (${routes.length}):`);
  for (const { method, path } of routes) {
    log(`     ${method.padEnd(width)}  ${path}`);
  }
}

export interface RootOptions {
  /** App/service name shown in the response. */
  name?: string;
  /** Path of the health endpoint to point at. Default `/health`. */
  health?: string;
}

/**
 * Register a friendly base route at `GET /` — so hitting the server root in a browser
 * confirms it's up (instead of a bare 404) and, outside production, lists every mounted
 * route so the API is discoverable without reading the code. Every stack registers this.
 */
export function registerRoot(app: any, options: RootOptions = {}): void {
  const name = options.name ?? 'MoroJS app';
  const health = options.health ?? '/health';

  app.get('/', () => {
    const body: Record<string, unknown> = {
      name,
      status: 'ok',
      message: 'MoroJS running',
      health,
    };
    // List the routes in dev so you can see what's mounted from the browser; omit in
    // production to avoid advertising the surface.
    if (process.env.NODE_ENV !== 'production') {
      body.routes = getRouteTable(app).map(r => `${r.method} ${r.path}`);
    }
    return body;
  });
}
