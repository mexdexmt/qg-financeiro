import 'dotenv/config';
import { z } from 'zod';

const DEV_DEFAULT_DATABASE_URL =
  'postgresql://qg_app:change_me_local_app_only@127.0.0.1:5432/qg_financeiro';

const DEV_DEFAULT_JWT_SECRET =
  'dev_only_local_jwt_secret_not_for_production_use_0123456789abcdef';

const MIN_JWT_TTL_SECONDS = 60;
const MAX_JWT_TTL_SECONDS = 3_600;
const DEFAULT_JWT_TTL_LABEL = '15m';
const DEFAULT_JWT_TTL_SECONDS = 900;
const JWT_DURATION_REGEX = /^(\d+)(s|m|h|d)?$/i;

const PLACEHOLDER_SECRET_MARKERS = [
  'change_me',
  'replace_me',
  'placeholder',
  'dev_only',
  'test_only',
  'local_dev_only',
  'local_app_only',
  'local_migrator_only',
  'your_secret',
  'example',
] as const;

const PLACEHOLDER_DB_MARKERS = [
  'change_me',
  'local_dev_only',
  'local_app_only',
  'local_migrator_only',
  'test_only',
  'qg_dev:',
] as const;

function emptyToUndefined(value: unknown): unknown {
  if (typeof value === 'string' && value.trim() === '') {
    return undefined;
  }
  return value;
}

function intFromEnv(min: number, max: number, defaultValue: number) {
  return z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(min).max(max).default(defaultValue),
  );
}

const optionalBooleanFromEnv = z
  .union([z.boolean(), z.string()])
  .optional()
  .transform((value, ctx): boolean | undefined => {
    if (value === undefined) {
      return undefined;
    }
    if (typeof value === 'boolean') {
      return value;
    }
    const normalized = value.trim().toLowerCase();
    if (normalized === '') {
      return undefined;
    }
    if (normalized === 'false' || normalized === '0' || normalized === 'no') {
      return false;
    }
    if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
      return true;
    }
    ctx.addIssue({
      code: 'custom',
      message: 'Must be a boolean string ("true" or "false")',
    });
    return z.NEVER;
  });

const booleanFromEnv = optionalBooleanFromEnv.transform((value): boolean => value ?? false);

/**
 * Parses a JWT access TTL string (e.g. `60s`, `15m`, `1h`, or integer seconds `900`)
 * into positive integer seconds, returning `null` if malformed.
 */
export function parseJwtTtlToSeconds(raw: string): number | null {
  const match = JWT_DURATION_REGEX.exec(raw.trim());
  if (match === null) {
    return null;
  }
  const magnitude = Number(match[1]);
  if (!Number.isSafeInteger(magnitude) || magnitude <= 0) {
    return null;
  }
  const unit = (match[2] ?? 's').toLowerCase();
  const multiplier =
    unit === 's' ? 1 : unit === 'm' ? 60 : unit === 'h' ? 3_600 : 86_400;
  const seconds = magnitude * multiplier;
  return Number.isSafeInteger(seconds) ? seconds : null;
}

export function isValidPostgresUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'postgres:' || parsed.protocol === 'postgresql:';
  } catch {
    return false;
  }
}

function containsAnyMarker(value: string, markers: readonly string[]): boolean {
  const lower = value.toLowerCase();
  return markers.some((marker) => lower.includes(marker));
}

export function containsPlaceholderDbCredentials(rawUrl: string): boolean {
  return containsAnyMarker(rawUrl, PLACEHOLDER_DB_MARKERS);
}

function isWeakOrPlaceholderSecret(secret: string): boolean {
  if (containsAnyMarker(secret, PLACEHOLDER_SECRET_MARKERS)) {
    return true;
  }
  const uniqueChars = new Set(secret).size;
  return uniqueChars < 8;
}

function validateCorsOriginList(rawOrigin: string): string | null {
  const entries = rawOrigin.split(',').map((item) => item.trim());
  if (entries.length === 0 || entries.some((entry) => entry.length === 0)) {
    return 'CORS_ORIGIN must contain at least one valid origin';
  }

  for (const entry of entries) {
    if (entry === '*' || entry.includes('*')) {
      return 'CORS_ORIGIN must not contain wildcard "*"';
    }
    try {
      const parsed = new URL(entry);
      if (
        (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
        parsed.origin !== entry
      ) {
        return `CORS_ORIGIN entry "${entry}" must be a valid http(s) origin without path or query`;
      }
    } catch {
      return `CORS_ORIGIN entry "${entry}" is not a valid URL origin`;
    }
  }

  return null;
}

const rawEnvSchema = z
  .object({
    NODE_ENV: z.preprocess(
      emptyToUndefined,
      z.enum(['development', 'test', 'production']).default('development'),
    ),
    HOST: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .trim()
        .min(1)
        .refine((host) => !/\s/.test(host), 'HOST must not contain whitespace')
        .default('127.0.0.1'),
    ),
    PORT: intFromEnv(1, 65_535, 3_000),
    TRUST_PROXY_HOPS: intFromEnv(0, 5, 0),
    DATABASE_URL: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    DATABASE_MIGRATION_URL: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    DATABASE_SSL: booleanFromEnv,
    DATABASE_STATEMENT_TIMEOUT_MS: intFromEnv(100, 60_000, 5_000),
    CORS_ORIGIN: z.preprocess(
      emptyToUndefined,
      z.string().trim().min(1).default('http://localhost:5173'),
    ),
    ALLOW_PUBLIC_REGISTRATION: optionalBooleanFromEnv,
    JWT_SECRET: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
    JWT_ISSUER: z.preprocess(emptyToUndefined, z.string().trim().min(1).default('qg-financeiro')),
    JWT_AUDIENCE: z.preprocess(
      emptyToUndefined,
      z.string().trim().min(1).default('qg-financeiro-api'),
    ),
    JWT_ACCESS_TTL: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    JWT_ACCESS_TTL_SECONDS: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(MIN_JWT_TTL_SECONDS).max(MAX_JWT_TTL_SECONDS).optional(),
    ),
  })
  .superRefine((data, ctx) => {
    const corsError = validateCorsOriginList(data.CORS_ORIGIN);
    if (corsError !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['CORS_ORIGIN'],
        message: corsError,
      });
    }

    // Unified JWT TTL validation: parse JWT_ACCESS_TTL to seconds, enforce [60, 3600],
    // and fail closed when JWT_ACCESS_TTL and JWT_ACCESS_TTL_SECONDS conflict (QG-SEC-023)
    if (data.JWT_ACCESS_TTL !== undefined) {
      const parsedTtlSeconds = parseJwtTtlToSeconds(data.JWT_ACCESS_TTL);
      if (parsedTtlSeconds === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['JWT_ACCESS_TTL'],
          message: 'JWT_ACCESS_TTL must match <number><s|m|h|d> or integer seconds',
        });
      } else if (
        parsedTtlSeconds < MIN_JWT_TTL_SECONDS ||
        parsedTtlSeconds > MAX_JWT_TTL_SECONDS
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['JWT_ACCESS_TTL'],
          message: `JWT_ACCESS_TTL must resolve between ${MIN_JWT_TTL_SECONDS} and ${MAX_JWT_TTL_SECONDS} seconds`,
        });
      } else if (
        data.JWT_ACCESS_TTL_SECONDS !== undefined &&
        data.JWT_ACCESS_TTL_SECONDS !== parsedTtlSeconds
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['JWT_ACCESS_TTL_SECONDS'],
          message: `JWT_ACCESS_TTL_SECONDS (${data.JWT_ACCESS_TTL_SECONDS}) conflicts with JWT_ACCESS_TTL (${data.JWT_ACCESS_TTL} = ${parsedTtlSeconds}s)`,
        });
      }
    }

    if (data.DATABASE_URL !== undefined && !isValidPostgresUrl(data.DATABASE_URL)) {
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_URL'],
        message: 'DATABASE_URL must be a valid postgres:// or postgresql:// URL',
      });
    }

    if (
      data.DATABASE_MIGRATION_URL !== undefined &&
      !isValidPostgresUrl(data.DATABASE_MIGRATION_URL)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_MIGRATION_URL'],
        message: 'DATABASE_MIGRATION_URL must be a valid postgres:// or postgresql:// URL',
      });
    }

    if (data.NODE_ENV === 'production') {
      if (data.DATABASE_URL === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['DATABASE_URL'],
          message: 'DATABASE_URL must be explicitly configured in production',
        });
      } else if (containsPlaceholderDbCredentials(data.DATABASE_URL)) {
        ctx.addIssue({
          code: 'custom',
          path: ['DATABASE_URL'],
          message: 'DATABASE_URL must not use local/example placeholder credentials in production',
        });
      }

      if (
        data.DATABASE_MIGRATION_URL !== undefined &&
        containsPlaceholderDbCredentials(data.DATABASE_MIGRATION_URL)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['DATABASE_MIGRATION_URL'],
          message:
            'DATABASE_MIGRATION_URL must not use local/example placeholder credentials in production',
        });
      }

      if (data.JWT_SECRET === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['JWT_SECRET'],
          message: 'JWT_SECRET must be explicitly configured in production',
        });
      } else if (
        data.JWT_SECRET.length < 32 ||
        Buffer.byteLength(data.JWT_SECRET, 'utf8') < 32
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['JWT_SECRET'],
          message: 'JWT_SECRET must be at least 32 characters in production',
        });
      } else if (isWeakOrPlaceholderSecret(data.JWT_SECRET)) {
        ctx.addIssue({
          code: 'custom',
          path: ['JWT_SECRET'],
          message: 'JWT_SECRET must not use a placeholder or low-entropy value in production',
        });
      }
    }
  });

export interface Env {
  readonly NODE_ENV: 'development' | 'test' | 'production';
  readonly HOST: string;
  readonly PORT: number;
  readonly TRUST_PROXY_HOPS: number;
  readonly DATABASE_URL: string;
  readonly DATABASE_MIGRATION_URL: string | undefined;
  readonly DATABASE_SSL: boolean;
  readonly DATABASE_STATEMENT_TIMEOUT_MS: number;
  readonly CORS_ORIGIN: string;
  readonly ALLOW_PUBLIC_REGISTRATION: boolean;
  readonly JWT_SECRET: string;
  readonly JWT_ISSUER: string;
  readonly JWT_AUDIENCE: string;
  readonly JWT_ACCESS_TTL: string;
  readonly JWT_ACCESS_TTL_SECONDS: number;
}

export function parseCorsOrigins(rawOrigin: string): string | string[] {
  const origins = rawOrigin
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (origins.length === 1 && origins[0] !== undefined) {
    return origins[0];
  }
  return origins;
}

export function loadEnv(raw: NodeJS.ProcessEnv = process.env): Env {
  const parsed = rawEnvSchema.parse(raw);

  const parsedTtlFromString =
    parsed.JWT_ACCESS_TTL !== undefined ? parseJwtTtlToSeconds(parsed.JWT_ACCESS_TTL) : null;
  const resolvedTtlSeconds =
    parsed.JWT_ACCESS_TTL_SECONDS ?? parsedTtlFromString ?? DEFAULT_JWT_TTL_SECONDS;
  const resolvedTtlLabel =
    parsed.JWT_ACCESS_TTL ??
    (parsed.JWT_ACCESS_TTL_SECONDS !== undefined
      ? `${parsed.JWT_ACCESS_TTL_SECONDS}s`
      : DEFAULT_JWT_TTL_LABEL);

  return {
    NODE_ENV: parsed.NODE_ENV,
    HOST: parsed.HOST,
    PORT: parsed.PORT,
    TRUST_PROXY_HOPS: parsed.TRUST_PROXY_HOPS,
    DATABASE_URL: parsed.DATABASE_URL ?? DEV_DEFAULT_DATABASE_URL,
    DATABASE_MIGRATION_URL: parsed.DATABASE_MIGRATION_URL,
    DATABASE_SSL: parsed.DATABASE_SSL,
    DATABASE_STATEMENT_TIMEOUT_MS: parsed.DATABASE_STATEMENT_TIMEOUT_MS,
    CORS_ORIGIN: parsed.CORS_ORIGIN,
    ALLOW_PUBLIC_REGISTRATION:
      parsed.ALLOW_PUBLIC_REGISTRATION ?? parsed.NODE_ENV !== 'production',
    JWT_SECRET: parsed.JWT_SECRET ?? DEV_DEFAULT_JWT_SECRET,
    JWT_ISSUER: parsed.JWT_ISSUER,
    JWT_AUDIENCE: parsed.JWT_AUDIENCE,
    JWT_ACCESS_TTL: resolvedTtlLabel,
    JWT_ACCESS_TTL_SECONDS: resolvedTtlSeconds,
  };
}
