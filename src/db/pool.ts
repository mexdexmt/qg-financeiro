import { Pool, type PoolClient } from 'pg';
import { loadEnv } from '../config/env';
import { logger } from '../logging/logger';

export type { PoolClient } from 'pg';

let pool: Pool | null = null;

function sanitizePoolErrorCode(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) {
      return code;
    }
  }
  return 'UNKNOWN_DB_POOL_ERROR';
}

export function getPool(): Pool {
  if (!pool) {
    const env = loadEnv();
    pool = new Pool({
      connectionString: env.DATABASE_URL,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
      statement_timeout: env.DATABASE_STATEMENT_TIMEOUT_MS,
      query_timeout: env.DATABASE_STATEMENT_TIMEOUT_MS,
      application_name: 'qg-financeiro',
      ssl: env.DATABASE_SSL ? { rejectUnauthorized: true } : undefined,
    });

    // Prevent unhandled 'error' events on idle clients from terminating the process (QG-SEC-013, QG-SEC-016)
    pool.on('error', (err: Error) => {
      logger.error('Idle PostgreSQL client error', {
        code: sanitizePoolErrorCode(err),
      });
    });
  }
  return pool;
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

/**
 * Executes a bounded `SELECT 1` readiness probe against PostgreSQL.
 * Always resolves to a boolean and never throws or exposes internal DB error details.
 */
export async function checkDatabaseHealth(timeoutMs = 2_000): Promise<boolean> {
  const boundedTimeoutMs = Math.max(
    100,
    Math.min(Number.isFinite(timeoutMs) ? Math.trunc(timeoutMs) : 2_000, 10_000),
  );
  let timer: NodeJS.Timeout | undefined;

  try {
    const activePool = getPool();
    const queryPromise = activePool.query('SELECT 1 AS ok');
    // Suppress unhandled rejection if the timeout branch settles first
    queryPromise.catch(() => undefined);

    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error('Database health check timed out'));
      }, boundedTimeoutMs);
      timer.unref();
    });

    await Promise.race([queryPromise, timeoutPromise]);
    return true;
  } catch {
    return false;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Runs a unit of work inside an ACID PostgreSQL transaction (`BEGIN` / `COMMIT` / `ROLLBACK`),
 * guaranteeing `client.release()` on both success and failure paths.
 */
export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>,
  targetPool?: Pool,
): Promise<T> {
  const activePool = targetPool ?? getPool();
  const client = await activePool.connect();
  let destroyOnRelease = false;

  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Connection may be broken; destroy instead of returning a poisoned client to the pool
      destroyOnRelease = true;
    }
    throw error;
  } finally {
    client.release(destroyOnRelease);
  }
}
