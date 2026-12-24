import 'dotenv/config';
import { z } from 'zod';
import {
  IAM_REFRESH_TTL_SECONDS_DEFAULT,
  IAM_REFRESH_TTL_SECONDS_MAX,
  IAM_REFRESH_TTL_SECONDS_MIN,
  IAM_STEP_UP_MAX_AGE_SECONDS_DEFAULT,
  IAM_STEP_UP_MAX_AGE_SECONDS_MAX,
  IAM_STEP_UP_MAX_AGE_SECONDS_MIN,
} from '../domain/iam-errors';

const DEV_DEFAULT_DATABASE_URL =
  'postgresql://qg_app:change_me_local_app_only@127.0.0.1:5432/qg_financeiro';

const DEV_DEFAULT_JWT_SECRET =
  'dev_only_local_jwt_secret_not_for_production_use_0123456789abcdef';

// Deterministic 32-byte (64-hex) dev/test-only fallback key — explicitly rejected in production.
const DEV_DEFAULT_IAM_ENCRYPTION_KEY =
  '9f3c7e1a5b8d204f6e9a1c3b7d5f802e4a6c9e1b3d5f7082a4c6e8f012345678';
const DEV_DEFAULT_IAM_ENCRYPTION_KEY_BUF = Buffer.from(DEV_DEFAULT_IAM_ENCRYPTION_KEY, 'hex');

// Deterministic dev/test-only Open Finance sandbox webhook secret — disabled in production.
const DEV_DEFAULT_OPEN_FINANCE_SANDBOX_WEBHOOK_SECRET =
  'dev_only_open_finance_sandbox_webhook_secret_2026_0123456789abcdef';
const DEFAULT_PLUGGY_API_BASE_URL = 'https://api.pluggy.ai';
const DEFAULT_BELVO_API_BASE_URL = 'https://api.belvo.com';

const MIN_JWT_TTL_SECONDS = 60;
const MAX_JWT_TTL_SECONDS = 3_600;
const DEFAULT_JWT_TTL_LABEL = '15m';
const DEFAULT_JWT_TTL_SECONDS = 900;
const JWT_DURATION_REGEX = /^(\d+)(s|m|h|d)?$/i;

const HEX_64_REGEX = /^[0-9a-fA-F]{64}$/;
const BASE64_32_BYTES_REGEX = /^[A-Za-z0-9+/]{43}=?$/;
const BASE64URL_32_BYTES_REGEX = /^[A-Za-z0-9_-]{43}=?$/;
const RP_ID_HOSTNAME_REGEX =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const COOKIE_DOMAIN_REGEX =
  /^\.?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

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

function optionalIntFromEnv(min: number, max: number) {
  return z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(min).max(max).optional(),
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

const cookieSameSiteFromEnv = z.preprocess(
  (value) => (typeof value === 'string' ? emptyToUndefined(value.trim().toLowerCase()) : value),
  z.enum(['lax', 'strict']).default('lax'),
);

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

/**
 * Strictly decodes `IAM_ENCRYPTION_KEY` from 64-char hex or canonical base64/base64url
 * into an exact 32-byte `Buffer`, returning `null` if malformed or wrong length.
 */
export function parseIamEncryptionKey(raw: string): Buffer | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || /\s/.test(trimmed)) {
    return null;
  }

  if (HEX_64_REGEX.test(trimmed)) {
    const buf = Buffer.from(trimmed, 'hex');
    return buf.length === 32 ? buf : null;
  }

  if (BASE64_32_BYTES_REGEX.test(trimmed)) {
    const buf = Buffer.from(trimmed, 'base64');
    if (buf.length !== 32) {
      return null;
    }
    const canonical = buf.toString('base64');
    const canonicalUnpadded = canonical.replace(/=+$/, '');
    if (canonical === trimmed || canonicalUnpadded === trimmed) {
      return buf;
    }
    return null;
  }

  if (BASE64URL_32_BYTES_REGEX.test(trimmed)) {
    const unpadded = trimmed.replace(/=+$/, '');
    const buf = Buffer.from(unpadded, 'base64url');
    if (buf.length !== 32) {
      return null;
    }
    return buf.toString('base64url') === unpadded ? buf : null;
  }

  return null;
}

export function isValidPostgresUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'postgres:' || parsed.protocol === 'postgresql:';
  } catch {
    return false;
  }
}

function isValidHttpUrl(rawUrl: string, requireHttps: boolean): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (requireHttps) {
      return parsed.protocol === 'https:';
    }
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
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

function isWeakOrPlaceholderIamKey(rawKey: string, decoded: Buffer): boolean {
  const trimmed = rawKey.trim();
  if (decoded.equals(DEV_DEFAULT_IAM_ENCRYPTION_KEY_BUF)) {
    return true;
  }
  if (
    containsAnyMarker(trimmed, PLACEHOLDER_SECRET_MARKERS) ||
    containsAnyMarker(decoded.toString('utf8'), PLACEHOLDER_SECRET_MARKERS)
  ) {
    return true;
  }
  const uniqueChars = new Set(trimmed).size;
  if (uniqueChars < 12) {
    return true;
  }
  const uniqueBytes = new Set(decoded).size;
  return uniqueBytes < 8;
}

function validateOriginList(rawOrigin: string, fieldName: string): string | null {
  const entries = rawOrigin.split(',').map((item) => item.trim());
  if (entries.length === 0 || entries.some((entry) => entry.length === 0)) {
    return `${fieldName} must contain at least one valid origin`;
  }

  for (const entry of entries) {
    if (entry === '*' || entry.includes('*')) {
      return `${fieldName} must not contain wildcard "*"`;
    }
    try {
      const parsed = new URL(entry);
      if (
        (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
        parsed.origin !== entry
      ) {
        return `${fieldName} entry "${entry}" must be a valid http(s) origin without path or query`;
      }
    } catch {
      return `${fieldName} entry "${entry}" is not a valid URL origin`;
    }
  }

  return null;
}

function parseOriginArray(rawOrigins: string): readonly string[] {
  return rawOrigins
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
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
    // Phase 4 (Stage 9) Enterprise IAM configuration
    IAM_ENCRYPTION_KEY: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    IAM_REFRESH_TTL_SECONDS: optionalIntFromEnv(
      IAM_REFRESH_TTL_SECONDS_MIN,
      IAM_REFRESH_TTL_SECONDS_MAX,
    ),
    REFRESH_TOKEN_TTL_DAYS: optionalIntFromEnv(1, 90),
    IAM_STEP_UP_MAX_AGE_SECONDS: optionalIntFromEnv(
      IAM_STEP_UP_MAX_AGE_SECONDS_MIN,
      IAM_STEP_UP_MAX_AGE_SECONDS_MAX,
    ),
    STEP_UP_MAX_AGE_SECONDS: optionalIntFromEnv(
      IAM_STEP_UP_MAX_AGE_SECONDS_MIN,
      IAM_STEP_UP_MAX_AGE_SECONDS_MAX,
    ),
    IAM_COOKIE_SAMESITE: cookieSameSiteFromEnv,
    IAM_COOKIE_DOMAIN: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    WEBAUTHN_RP_ID: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    WEBAUTHN_RP_NAME: z.preprocess(
      emptyToUndefined,
      z.string().trim().min(1).max(100).default('QG Bank'),
    ),
    WEBAUTHN_ALLOWED_ORIGINS: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    WEBAUTHN_ORIGINS: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    OAUTH_GOOGLE_CLIENT_ID: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    OAUTH_GOOGLE_CLIENT_SECRET: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    OAUTH_GOOGLE_REDIRECT_URI: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    OAUTH_APPLE_CLIENT_ID: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    OAUTH_APPLE_TEAM_ID: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    OAUTH_APPLE_KEY_ID: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    OAUTH_APPLE_PRIVATE_KEY: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    OAUTH_APPLE_REDIRECT_URI: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    // Phase 5 (Stage 10) Open Finance Brasil configuration
    OPEN_FINANCE_SANDBOX_ENABLED: optionalBooleanFromEnv,
    OPEN_FINANCE_DEFAULT_CONSENT_DAYS: intFromEnv(30, 365, 365),
    OPEN_FINANCE_WEBHOOK_TOLERANCE_SECONDS: intFromEnv(30, 900, 300),
    OPEN_FINANCE_SANDBOX_WEBHOOK_SECRET: z.preprocess(
      emptyToUndefined,
      z.string().trim().min(1).optional(),
    ),
    PLUGGY_CLIENT_ID: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    PLUGGY_CLIENT_SECRET: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    PLUGGY_WEBHOOK_SECRET: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    PLUGGY_API_BASE_URL: z.preprocess(
      emptyToUndefined,
      z.string().trim().min(1).default(DEFAULT_PLUGGY_API_BASE_URL),
    ),
    BELVO_SECRET_ID: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    BELVO_SECRET_PASSWORD: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    BELVO_WEBHOOK_SECRET: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    BELVO_API_BASE_URL: z.preprocess(
      emptyToUndefined,
      z.string().trim().min(1).default(DEFAULT_BELVO_API_BASE_URL),
    ),
  })
  .superRefine((data, ctx) => {
    const corsError = validateOriginList(data.CORS_ORIGIN, 'CORS_ORIGIN');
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

    // IAM Refresh TTL conflict check
    if (
      data.IAM_REFRESH_TTL_SECONDS !== undefined &&
      data.REFRESH_TOKEN_TTL_DAYS !== undefined &&
      data.IAM_REFRESH_TTL_SECONDS !== data.REFRESH_TOKEN_TTL_DAYS * 86_400
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['IAM_REFRESH_TTL_SECONDS'],
        message: 'IAM_REFRESH_TTL_SECONDS conflicts with REFRESH_TOKEN_TTL_DAYS',
      });
    }

    // IAM Step-Up TTL conflict check
    if (
      data.IAM_STEP_UP_MAX_AGE_SECONDS !== undefined &&
      data.STEP_UP_MAX_AGE_SECONDS !== undefined &&
      data.IAM_STEP_UP_MAX_AGE_SECONDS !== data.STEP_UP_MAX_AGE_SECONDS
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['IAM_STEP_UP_MAX_AGE_SECONDS'],
        message: 'IAM_STEP_UP_MAX_AGE_SECONDS conflicts with STEP_UP_MAX_AGE_SECONDS',
      });
    }

    if (
      data.IAM_COOKIE_DOMAIN !== undefined &&
      !COOKIE_DOMAIN_REGEX.test(data.IAM_COOKIE_DOMAIN)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['IAM_COOKIE_DOMAIN'],
        message: 'IAM_COOKIE_DOMAIN must be a valid domain name without protocol or whitespace',
      });
    }

    if (data.WEBAUTHN_RP_ID !== undefined && !RP_ID_HOSTNAME_REGEX.test(data.WEBAUTHN_RP_ID)) {
      ctx.addIssue({
        code: 'custom',
        path: ['WEBAUTHN_RP_ID'],
        message: 'WEBAUTHN_RP_ID must be a valid domain hostname (no protocol, port, or path)',
      });
    }

    if (
      data.WEBAUTHN_ALLOWED_ORIGINS !== undefined &&
      data.WEBAUTHN_ORIGINS !== undefined &&
      data.WEBAUTHN_ALLOWED_ORIGINS !== data.WEBAUTHN_ORIGINS
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['WEBAUTHN_ALLOWED_ORIGINS'],
        message: 'WEBAUTHN_ALLOWED_ORIGINS conflicts with WEBAUTHN_ORIGINS',
      });
    }

    const rawWebAuthnOrigins = data.WEBAUTHN_ALLOWED_ORIGINS ?? data.WEBAUTHN_ORIGINS;
    if (rawWebAuthnOrigins !== undefined) {
      const webAuthnOriginError = validateOriginList(
        rawWebAuthnOrigins,
        'WEBAUTHN_ALLOWED_ORIGINS',
      );
      if (webAuthnOriginError !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['WEBAUTHN_ALLOWED_ORIGINS'],
          message: webAuthnOriginError,
        });
      }
    }

    // IAM_ENCRYPTION_KEY format validation (whenever explicitly supplied)
    let decodedIamKey: Buffer | null = null;
    if (data.IAM_ENCRYPTION_KEY !== undefined) {
      decodedIamKey = parseIamEncryptionKey(data.IAM_ENCRYPTION_KEY);
      if (decodedIamKey === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['IAM_ENCRYPTION_KEY'],
          message:
            'IAM_ENCRYPTION_KEY must decode strictly to 32 bytes (64 hex chars or base64/base64url)',
        });
      }
    }

    // OAuth provider completeness validation (fail closed on partial provider configuration)
    const isProd = data.NODE_ENV === 'production';
    const hasAnyGoogleOAuth =
      data.OAUTH_GOOGLE_CLIENT_ID !== undefined ||
      data.OAUTH_GOOGLE_CLIENT_SECRET !== undefined ||
      data.OAUTH_GOOGLE_REDIRECT_URI !== undefined;
    if (hasAnyGoogleOAuth) {
      if (data.OAUTH_GOOGLE_CLIENT_ID === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['OAUTH_GOOGLE_CLIENT_ID'],
          message: 'OAUTH_GOOGLE_CLIENT_ID is required when Google OAuth is configured',
        });
      }
      if (data.OAUTH_GOOGLE_CLIENT_SECRET === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['OAUTH_GOOGLE_CLIENT_SECRET'],
          message: 'OAUTH_GOOGLE_CLIENT_SECRET is required when Google OAuth is configured',
        });
      }
      if (data.OAUTH_GOOGLE_REDIRECT_URI === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['OAUTH_GOOGLE_REDIRECT_URI'],
          message: 'OAUTH_GOOGLE_REDIRECT_URI is required when Google OAuth is configured',
        });
      } else if (!isValidHttpUrl(data.OAUTH_GOOGLE_REDIRECT_URI, isProd)) {
        ctx.addIssue({
          code: 'custom',
          path: ['OAUTH_GOOGLE_REDIRECT_URI'],
          message: isProd
            ? 'OAUTH_GOOGLE_REDIRECT_URI must be a valid https:// URL in production'
            : 'OAUTH_GOOGLE_REDIRECT_URI must be a valid http(s):// URL',
        });
      }
    }

    const hasAnyAppleOAuth =
      data.OAUTH_APPLE_CLIENT_ID !== undefined ||
      data.OAUTH_APPLE_TEAM_ID !== undefined ||
      data.OAUTH_APPLE_KEY_ID !== undefined ||
      data.OAUTH_APPLE_PRIVATE_KEY !== undefined ||
      data.OAUTH_APPLE_REDIRECT_URI !== undefined;
    if (hasAnyAppleOAuth) {
      if (data.OAUTH_APPLE_CLIENT_ID === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['OAUTH_APPLE_CLIENT_ID'],
          message: 'OAUTH_APPLE_CLIENT_ID is required when Apple OAuth is configured',
        });
      }
      if (data.OAUTH_APPLE_TEAM_ID === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['OAUTH_APPLE_TEAM_ID'],
          message: 'OAUTH_APPLE_TEAM_ID is required when Apple OAuth is configured',
        });
      }
      if (data.OAUTH_APPLE_KEY_ID === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['OAUTH_APPLE_KEY_ID'],
          message: 'OAUTH_APPLE_KEY_ID is required when Apple OAuth is configured',
        });
      }
      if (data.OAUTH_APPLE_PRIVATE_KEY === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['OAUTH_APPLE_PRIVATE_KEY'],
          message: 'OAUTH_APPLE_PRIVATE_KEY is required when Apple OAuth is configured',
        });
      }
      if (data.OAUTH_APPLE_REDIRECT_URI === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['OAUTH_APPLE_REDIRECT_URI'],
          message: 'OAUTH_APPLE_REDIRECT_URI is required when Apple OAuth is configured',
        });
      } else if (!isValidHttpUrl(data.OAUTH_APPLE_REDIRECT_URI, isProd)) {
        ctx.addIssue({
          code: 'custom',
          path: ['OAUTH_APPLE_REDIRECT_URI'],
          message: isProd
            ? 'OAUTH_APPLE_REDIRECT_URI must be a valid https:// URL in production'
            : 'OAUTH_APPLE_REDIRECT_URI must be a valid http(s):// URL',
        });
      }
    }

    // Phase 5 (Stage 10) Open Finance Brasil validation
    if (isProd && data.OPEN_FINANCE_SANDBOX_ENABLED === true) {
      ctx.addIssue({
        code: 'custom',
        path: ['OPEN_FINANCE_SANDBOX_ENABLED'],
        message: 'OPEN_FINANCE_SANDBOX_ENABLED must be false in production',
      });
    }

    if (!isValidHttpUrl(data.PLUGGY_API_BASE_URL, isProd)) {
      ctx.addIssue({
        code: 'custom',
        path: ['PLUGGY_API_BASE_URL'],
        message: isProd
          ? 'PLUGGY_API_BASE_URL must be a valid https:// URL in production'
          : 'PLUGGY_API_BASE_URL must be a valid http(s):// URL',
      });
    }

    if (!isValidHttpUrl(data.BELVO_API_BASE_URL, isProd)) {
      ctx.addIssue({
        code: 'custom',
        path: ['BELVO_API_BASE_URL'],
        message: isProd
          ? 'BELVO_API_BASE_URL must be a valid https:// URL in production'
          : 'BELVO_API_BASE_URL must be a valid http(s):// URL',
      });
    }

    const hasAnyPluggy =
      data.PLUGGY_CLIENT_ID !== undefined ||
      data.PLUGGY_CLIENT_SECRET !== undefined ||
      data.PLUGGY_WEBHOOK_SECRET !== undefined;
    if (hasAnyPluggy) {
      if (data.PLUGGY_CLIENT_ID === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['PLUGGY_CLIENT_ID'],
          message: 'PLUGGY_CLIENT_ID is required when Pluggy Open Finance is configured',
        });
      }
      if (data.PLUGGY_CLIENT_SECRET === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['PLUGGY_CLIENT_SECRET'],
          message: 'PLUGGY_CLIENT_SECRET is required when Pluggy Open Finance is configured',
        });
      }
      if (data.PLUGGY_WEBHOOK_SECRET === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['PLUGGY_WEBHOOK_SECRET'],
          message: 'PLUGGY_WEBHOOK_SECRET is required when Pluggy Open Finance is configured',
        });
      }
    }

    const hasAnyBelvo =
      data.BELVO_SECRET_ID !== undefined ||
      data.BELVO_SECRET_PASSWORD !== undefined ||
      data.BELVO_WEBHOOK_SECRET !== undefined;
    if (hasAnyBelvo) {
      if (data.BELVO_SECRET_ID === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['BELVO_SECRET_ID'],
          message: 'BELVO_SECRET_ID is required when Belvo Open Finance is configured',
        });
      }
      if (data.BELVO_SECRET_PASSWORD === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['BELVO_SECRET_PASSWORD'],
          message: 'BELVO_SECRET_PASSWORD is required when Belvo Open Finance is configured',
        });
      }
      if (data.BELVO_WEBHOOK_SECRET === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['BELVO_WEBHOOK_SECRET'],
          message: 'BELVO_WEBHOOK_SECRET is required when Belvo Open Finance is configured',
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

      if (data.IAM_ENCRYPTION_KEY === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['IAM_ENCRYPTION_KEY'],
          message: 'IAM_ENCRYPTION_KEY must be explicitly configured in production',
        });
      } else if (
        decodedIamKey !== null &&
        isWeakOrPlaceholderIamKey(data.IAM_ENCRYPTION_KEY, decodedIamKey)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['IAM_ENCRYPTION_KEY'],
          message:
            'IAM_ENCRYPTION_KEY must not use a placeholder, dev fallback, or low-entropy value in production',
        });
      }
    }
  });

export interface Phase4IamEnv {
  readonly IAM_ENCRYPTION_KEY: string;
  readonly IAM_REFRESH_TTL_SECONDS: number;
  readonly IAM_STEP_UP_MAX_AGE_SECONDS: number;
  readonly IAM_COOKIE_SAMESITE: 'lax' | 'strict';
  readonly IAM_COOKIE_DOMAIN: string | undefined;
  readonly WEBAUTHN_RP_ID: string;
  readonly WEBAUTHN_RP_NAME: string;
  readonly WEBAUTHN_ALLOWED_ORIGINS: readonly string[];
  readonly OAUTH_GOOGLE_CLIENT_ID: string | undefined;
  readonly OAUTH_GOOGLE_CLIENT_SECRET: string | undefined;
  readonly OAUTH_GOOGLE_REDIRECT_URI: string | undefined;
  readonly OAUTH_APPLE_CLIENT_ID: string | undefined;
  readonly OAUTH_APPLE_TEAM_ID: string | undefined;
  readonly OAUTH_APPLE_KEY_ID: string | undefined;
  readonly OAUTH_APPLE_PRIVATE_KEY: string | undefined;
  readonly OAUTH_APPLE_REDIRECT_URI: string | undefined;
}

export interface Phase5OpenFinanceEnv {
  readonly OPEN_FINANCE_SANDBOX_ENABLED: boolean;
  readonly OPEN_FINANCE_DEFAULT_CONSENT_DAYS: number;
  readonly OPEN_FINANCE_WEBHOOK_TOLERANCE_SECONDS: number;
  readonly OPEN_FINANCE_SANDBOX_WEBHOOK_SECRET: string;
  readonly PLUGGY_CLIENT_ID: string | undefined;
  readonly PLUGGY_CLIENT_SECRET: string | undefined;
  readonly PLUGGY_WEBHOOK_SECRET: string | undefined;
  readonly PLUGGY_API_BASE_URL: string;
  readonly BELVO_SECRET_ID: string | undefined;
  readonly BELVO_SECRET_PASSWORD: string | undefined;
  readonly BELVO_WEBHOOK_SECRET: string | undefined;
  readonly BELVO_API_BASE_URL: string;
}

export interface Env extends Phase4IamEnv, Phase5OpenFinanceEnv {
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
  const origins = parseOriginArray(rawOrigin);
  if (origins.length === 1 && origins[0] !== undefined) {
    return origins[0];
  }
  return [...origins];
}

function deriveDefaultRpId(origins: readonly string[]): string {
  const firstOrigin = origins[0];
  if (firstOrigin !== undefined) {
    try {
      return new URL(firstOrigin).hostname.toLowerCase();
    } catch {
      // Fall through to localhost default
    }
  }
  return 'localhost';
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

  const resolvedRefreshTtlSeconds =
    parsed.IAM_REFRESH_TTL_SECONDS ??
    (parsed.REFRESH_TOKEN_TTL_DAYS !== undefined
      ? parsed.REFRESH_TOKEN_TTL_DAYS * 86_400
      : IAM_REFRESH_TTL_SECONDS_DEFAULT);

  const resolvedStepUpMaxAgeSeconds =
    parsed.IAM_STEP_UP_MAX_AGE_SECONDS ??
    parsed.STEP_UP_MAX_AGE_SECONDS ??
    IAM_STEP_UP_MAX_AGE_SECONDS_DEFAULT;

  const webAuthnAllowedOrigins = parseOriginArray(
    parsed.WEBAUTHN_ALLOWED_ORIGINS ?? parsed.WEBAUTHN_ORIGINS ?? parsed.CORS_ORIGIN,
  );
  const resolvedRpId = (parsed.WEBAUTHN_RP_ID ?? deriveDefaultRpId(webAuthnAllowedOrigins)).toLowerCase();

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
    IAM_ENCRYPTION_KEY: parsed.IAM_ENCRYPTION_KEY ?? DEV_DEFAULT_IAM_ENCRYPTION_KEY,
    IAM_REFRESH_TTL_SECONDS: resolvedRefreshTtlSeconds,
    IAM_STEP_UP_MAX_AGE_SECONDS: resolvedStepUpMaxAgeSeconds,
    IAM_COOKIE_SAMESITE: parsed.IAM_COOKIE_SAMESITE,
    IAM_COOKIE_DOMAIN: parsed.IAM_COOKIE_DOMAIN,
    WEBAUTHN_RP_ID: resolvedRpId,
    WEBAUTHN_RP_NAME: parsed.WEBAUTHN_RP_NAME,
    WEBAUTHN_ALLOWED_ORIGINS: webAuthnAllowedOrigins,
    OAUTH_GOOGLE_CLIENT_ID: parsed.OAUTH_GOOGLE_CLIENT_ID,
    OAUTH_GOOGLE_CLIENT_SECRET: parsed.OAUTH_GOOGLE_CLIENT_SECRET,
    OAUTH_GOOGLE_REDIRECT_URI: parsed.OAUTH_GOOGLE_REDIRECT_URI,
    OAUTH_APPLE_CLIENT_ID: parsed.OAUTH_APPLE_CLIENT_ID,
    OAUTH_APPLE_TEAM_ID: parsed.OAUTH_APPLE_TEAM_ID,
    OAUTH_APPLE_KEY_ID: parsed.OAUTH_APPLE_KEY_ID,
    OAUTH_APPLE_PRIVATE_KEY: parsed.OAUTH_APPLE_PRIVATE_KEY,
    OAUTH_APPLE_REDIRECT_URI: parsed.OAUTH_APPLE_REDIRECT_URI,
    OPEN_FINANCE_SANDBOX_ENABLED:
      parsed.NODE_ENV === 'production'
        ? false
        : (parsed.OPEN_FINANCE_SANDBOX_ENABLED ?? true),
    OPEN_FINANCE_DEFAULT_CONSENT_DAYS: parsed.OPEN_FINANCE_DEFAULT_CONSENT_DAYS,
    OPEN_FINANCE_WEBHOOK_TOLERANCE_SECONDS: parsed.OPEN_FINANCE_WEBHOOK_TOLERANCE_SECONDS,
    OPEN_FINANCE_SANDBOX_WEBHOOK_SECRET:
      parsed.NODE_ENV === 'production'
        ? ''
        : (parsed.OPEN_FINANCE_SANDBOX_WEBHOOK_SECRET ??
          DEV_DEFAULT_OPEN_FINANCE_SANDBOX_WEBHOOK_SECRET),
    PLUGGY_CLIENT_ID: parsed.PLUGGY_CLIENT_ID,
    PLUGGY_CLIENT_SECRET: parsed.PLUGGY_CLIENT_SECRET,
    PLUGGY_WEBHOOK_SECRET: parsed.PLUGGY_WEBHOOK_SECRET,
    PLUGGY_API_BASE_URL: parsed.PLUGGY_API_BASE_URL.replace(/\/+$/, ''),
    BELVO_SECRET_ID: parsed.BELVO_SECRET_ID,
    BELVO_SECRET_PASSWORD: parsed.BELVO_SECRET_PASSWORD,
    BELVO_WEBHOOK_SECRET: parsed.BELVO_WEBHOOK_SECRET,
    BELVO_API_BASE_URL: parsed.BELVO_API_BASE_URL.replace(/\/+$/, ''),
  };
}
