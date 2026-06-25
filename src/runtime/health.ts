// Health endpoints — a tiny liveness probe plus an optional detailed readiness
// probe that runs registered checks. Every stack registers at least liveness.
import type { Moro } from '@morojs/moro';
import type { StackLogger } from '../contract/types.js';

export type HealthCheck = () => boolean | Promise<boolean>;

export interface HealthOptions {
  /** Liveness path. Default `/health`. */
  path?: string;
  /** Readiness path (only registered if `checks` provided). Default `/health/ready`. */
  readyPath?: string;
  /** Named readiness checks (e.g. `{ database: () => db.ping() }`). */
  checks?: Record<string, HealthCheck>;
  /** Reported service name. */
  serviceName?: string;
}

/**
 * Register health endpoints. Liveness always returns 200 `{ status: 'ok' }` (cheap,
 * for load-balancer / k8s liveness). Readiness runs the provided checks and returns
 * 503 if any fail.
 */
export function registerHealth(app: Moro, options: HealthOptions = {}, logger?: StackLogger): void {
  const path = options.path ?? '/health';
  const startedAt = Date.now();

  app.get(path, () => ({
    status: 'ok',
    service: options.serviceName,
    uptime: Math.floor((Date.now() - startedAt) / 1000),
    timestamp: new Date().toISOString(),
  }));

  if (options.checks && Object.keys(options.checks).length > 0) {
    const readyPath = options.readyPath ?? '/health/ready';
    const checks = options.checks;

    app.get(readyPath, async (_req: any, res: any) => {
      const results: Record<string, 'up' | 'down'> = {};
      let healthy = true;

      await Promise.all(
        Object.entries(checks).map(async ([name, check]) => {
          try {
            results[name] = (await check()) ? 'up' : 'down';
          } catch {
            results[name] = 'down';
          }
          if (results[name] === 'down') healthy = false;
        })
      );

      const body = {
        status: healthy ? 'ok' : 'degraded',
        service: options.serviceName,
        checks: results,
        timestamp: new Date().toISOString(),
      };
      res.status(healthy ? 200 : 503).json(body);
    });

    logger?.debug(`Health endpoints registered: ${path}, ${readyPath}`);
  } else {
    logger?.debug(`Health endpoint registered: ${path}`);
  }
}
