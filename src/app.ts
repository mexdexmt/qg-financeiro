import cors from 'cors';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { loadEnv, parseCorsOrigins, type Env } from './config/env';
import { createHealthRouter, type DatabaseHealthCheck } from './routes/health';

export interface CreateAppOptions {
  readonly env?: Env;
  readonly checkDb?: DatabaseHealthCheck;
}

interface HttpBodyParserError extends Error {
  readonly status?: number;
  readonly statusCode?: number;
  readonly type?: string;
}

function isMalformedJsonError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const parserErr = err as HttpBodyParserError;
  if (parserErr.type === 'entity.parse.failed') {
    return true;
  }
  const status = parserErr.status ?? parserErr.statusCode;
  return err instanceof SyntaxError && status === 400;
}

function isPayloadTooLargeError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const parserErr = err as HttpBodyParserError;
  const status = parserErr.status ?? parserErr.statusCode;
  return parserErr.type === 'entity.too.large' || status === 413;
}

export function createApp(options: CreateAppOptions = {}): Express {
  const env = options.env ?? loadEnv();
  const app = express();

  app.set('trust proxy', env.TRUST_PROXY_HOPS);
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(
    cors({
      origin: parseCorsOrigins(env.CORS_ORIGIN),
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key'],
      exposedHeaders: ['Idempotency-Replayed'],
    }),
  );
  app.use(express.json({ limit: '100kb' }));

  // Prevent browsers and intermediate proxies from caching sensitive financial API responses
  app.use('/api/v1', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    next();
  });

  app.use(createHealthRouter({ checkDb: options.checkDb }));

  // M1+ routes (/api/v1/auth, /api/v1/workspaces, /api/v1/accounts, /api/v1/transactions, ...)

  app.use((_req, res) => {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Route not found' });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (isMalformedJsonError(err)) {
      res.status(400).json({
        error: 'BAD_REQUEST',
        message: 'Invalid JSON payload',
      });
      return;
    }

    if (isPayloadTooLargeError(err)) {
      res.status(413).json({
        error: 'PAYLOAD_TOO_LARGE',
        message: 'Request payload exceeds maximum allowed size',
      });
      return;
    }

    const message = err instanceof Error ? err.message : 'Unexpected server error';
    res.status(500).json({
      error: 'INTERNAL_SERVER_ERROR',
      message: env.NODE_ENV === 'development' ? message : 'Internal server error',
    });
  });

  return app;
}
