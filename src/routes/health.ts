import { Router } from 'express';
import { checkDatabaseHealth } from '../db/pool';

export type DatabaseHealthCheck = () => Promise<boolean>;

export interface HealthRouterOptions {
  readonly checkDb?: DatabaseHealthCheck;
}

export function createHealthRouter(options: HealthRouterOptions = {}): Router {
  const router = Router();
  const checkDb = options.checkDb ?? checkDatabaseHealth;

  router.get('/health', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'qg-financeiro',
      timestamp: new Date().toISOString(),
    });
  });

  router.get('/health/ready', (_req, res) => {
    void (async () => {
      let isUp = false;
      try {
        isUp = await checkDb();
      } catch {
        isUp = false;
      }

      res.setHeader('Cache-Control', 'no-store');
      const timestamp = new Date().toISOString();

      if (isUp) {
        res.status(200).json({
          status: 'ready',
          service: 'qg-financeiro',
          checks: {
            database: 'up',
          },
          timestamp,
        });
        return;
      }

      res.status(503).json({
        status: 'not_ready',
        service: 'qg-financeiro',
        checks: {
          database: 'down',
        },
        timestamp,
      });
    })();
  });

  return router;
}

export const healthRouter = createHealthRouter();
