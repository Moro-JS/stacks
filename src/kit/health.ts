// `GET /health` (liveness) and `GET /health/ready` (database answers, not shutting down).
import type { Moro } from '@morojs/moro';

export interface HealthOptions {
  /** Rejects or throws when the database does not answer. */
  ping(): unknown;
  isClosing(): boolean;
}

export function registerHealth(app: Moro, options: HealthOptions): void {
  // Behind the ingress only /api/* reaches the api, so both prefixes are served.
  for (const prefix of ['', '/api']) {
    app.get(`${prefix}/health`, (_req: any, res: any) => {
      res.status(200).json({ status: 'ok' });
    });

    app.get(`${prefix}/health/ready`, async (_req: any, res: any) => {
      if (options.isClosing()) {
        res.status(503).json({ status: 'shutting_down' });
        return;
      }
      try {
        await options.ping();
        res.status(200).json({ status: 'ok' });
      } catch {
        res.status(503).json({ status: 'unavailable' });
      }
    });
  }
}
