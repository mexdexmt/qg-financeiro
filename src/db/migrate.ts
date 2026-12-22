import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Pool } from 'pg';
import {
  containsPlaceholderDbCredentials,
  isValidPostgresUrl,
  loadEnv,
} from '../config/env';

const MIGRATION_LOCK_KEY = 714_202_601;

export interface MigrateOptions {
  readonly connectionString?: string;
  readonly migrationsDir?: string;
  readonly ssl?: boolean;
}

export interface MigrateResult {
  readonly applied: string[];
  readonly skipped: string[];
}

function sha256Hex(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function parseEnvBoolean(raw: string | undefined): boolean {
  if (raw === undefined) {
    return false;
  }
  const normalized = raw.trim().toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes';
}

function resolveMigrationConnection(options: MigrateOptions): {
  readonly connectionString: string;
  readonly ssl: boolean;
} {
  const rawMigrationUrl = process.env['DATABASE_MIGRATION_URL']?.trim();
  const rawDatabaseUrl = process.env['DATABASE_URL']?.trim();

  let connectionString =
    options.connectionString ??
    (rawMigrationUrl && rawMigrationUrl.length > 0 ? rawMigrationUrl : undefined) ??
    (rawDatabaseUrl && rawDatabaseUrl.length > 0 ? rawDatabaseUrl : undefined);

  if (connectionString === undefined) {
    if (process.env['NODE_ENV'] === 'production') {
      throw new Error(
        'DATABASE_MIGRATION_URL or DATABASE_URL must be configured in production to run migrations',
      );
    }
    connectionString = loadEnv().DATABASE_URL;
  }

  if (!isValidPostgresUrl(connectionString)) {
    throw new Error('Migration connection URL must be a valid postgres:// or postgresql:// URL');
  }

  if (
    process.env['NODE_ENV'] === 'production' &&
    containsPlaceholderDbCredentials(connectionString)
  ) {
    throw new Error(
      'Migration connection URL must not use local/example placeholder credentials in production',
    );
  }

  const ssl = options.ssl ?? parseEnvBoolean(process.env['DATABASE_SSL']);
  return { connectionString, ssl };
}

/**
 * Idempotently applies all unapplied `*.sql` files in `db/migrations/` (lexicographical order),
 * tracking each file + SHA-256 checksum inside `schema_migrations` within atomic transactions.
 */
export async function runMigrations(options: MigrateOptions = {}): Promise<MigrateResult> {
  const { connectionString, ssl } = resolveMigrationConnection(options);
  const migrationsDir =
    options.migrationsDir ?? path.resolve(__dirname, '..', '..', 'db', 'migrations');

  const entries = await fs.readdir(migrationsDir, { withFileTypes: true });
  const sqlFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, 'en'));

  const pool = new Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 10_000,
    application_name: 'qg-financeiro-migrator',
    ssl: ssl ? { rejectUnauthorized: true } : undefined,
  });

  const applied: string[] = [];
  const skipped: string[] = [];

  try {
    const client = await pool.connect();
    try {
      await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);

      try {
        await client.query(`
          CREATE TABLE IF NOT EXISTS schema_migrations (
            filename    TEXT PRIMARY KEY,
            checksum    CHAR(64) NOT NULL,
            applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
          )
        `);

        const existingRows = await client.query<{ filename: string; checksum: string }>(
          'SELECT filename, checksum FROM schema_migrations',
        );
        const existingMap = new Map<string, string>();
        for (const row of existingRows.rows) {
          existingMap.set(row.filename, row.checksum);
        }

        for (const filename of sqlFiles) {
          const fullPath = path.join(migrationsDir, filename);
          const sql = await fs.readFile(fullPath, 'utf8');
          const checksum = sha256Hex(sql);

          const recordedChecksum = existingMap.get(filename);
          if (recordedChecksum !== undefined) {
            if (recordedChecksum !== checksum) {
              throw new Error(
                `Migration checksum mismatch for "${filename}": file was modified after being applied`,
              );
            }
            skipped.push(filename);
            continue;
          }

          await client.query('BEGIN');
          try {
            await client.query(sql);
            await client.query(
              'INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)',
              [filename, checksum],
            );
            await client.query('COMMIT');
            applied.push(filename);
          } catch (err) {
            try {
              await client.query('ROLLBACK');
            } catch {
              // Ignore rollback failure on broken connection; original error is rethrown
            }
            const reason = err instanceof Error ? err.message : String(err);
            throw new Error(`Migration "${filename}" failed: ${reason}`);
          }
        }
      } finally {
        try {
          await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
        } catch {
          // Session close automatically releases advisory locks
        }
      }
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }

  return { applied, skipped };
}

if (require.main === module) {
  runMigrations()
    .then((result) => {
      if (result.applied.length === 0) {
        console.log(
          `[qg-financeiro:migrate] schema is up to date (${result.skipped.length} applied previously)`,
        );
      } else {
        console.log(
          `[qg-financeiro:migrate] applied ${result.applied.length} migration(s): ${result.applied.join(', ')}`,
        );
      }
      process.exit(0);
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : 'Unexpected migration error';
      console.error(`[qg-financeiro:migrate] ${message}`);
      process.exit(1);
    });
}
