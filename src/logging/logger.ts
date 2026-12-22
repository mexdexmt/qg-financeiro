export type LogLevel = 'info' | 'warn' | 'error';

const SENSITIVE_KEY_TOKENS = [
  'password',
  'passphrase',
  'authorization',
  'token',
  'jwt',
  'secret',
  'cookie',
  'apikey',
  'connectionstring',
  'databaseurl',
  'pgpassword',
] as const;

const REDACTED = '[REDACTED]';
const MAX_REDACT_DEPTH = 8;

const BEARER_REGEX = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const POSTGRES_CRED_REGEX = /(postgres(?:ql)?:\/\/)([^:\s/]+):([^@\s]+)@/gi;

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return SENSITIVE_KEY_TOKENS.some((token) => normalized.includes(token));
}

function scrubString(value: string): string {
  return value
    .replace(BEARER_REGEX, `Bearer ${REDACTED}`)
    .replace(POSTGRES_CRED_REGEX, `$1${REDACTED}@`);
}

function redactRecursive(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return scrubString(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value !== 'object') {
    return String(value);
  }
  if (depth >= MAX_REDACT_DEPTH) {
    return '[MAX_DEPTH]';
  }
  if (seen.has(value)) {
    return '[CIRCULAR]';
  }
  seen.add(value);

  if (value instanceof Error) {
    return {
      name: value.name,
      message: scrubString(value.message),
    };
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactRecursive(item, depth + 1, seen));
  }

  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveKey(key)) {
      output[key] = REDACTED;
    } else {
      output[key] = redactRecursive(entry, depth + 1, seen);
    }
  }
  return output;
}

/**
 * Recursively redacts sensitive keys (`password`, `authorization`, `token`, `jwt`,
 * `secret`, `cookie`, DB connection URLs) before serializing structured log payloads (`QG-SEC-016`).
 */
export function redactSensitiveData(value: unknown): unknown {
  return redactRecursive(value, 0, new WeakSet<object>());
}

export function formatStructuredLog(
  level: LogLevel,
  message: string,
  context?: Record<string, unknown>,
): string {
  const entry: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    level,
    service: 'qg-financeiro',
    message: scrubString(message),
  };

  if (context !== undefined) {
    entry['context'] = redactSensitiveData(context);
  }

  return JSON.stringify(entry);
}

export const logger = {
  info(message: string, context?: Record<string, unknown>): void {
    console.log(formatStructuredLog('info', message, context));
  },
  warn(message: string, context?: Record<string, unknown>): void {
    console.warn(formatStructuredLog('warn', message, context));
  },
  error(message: string, context?: Record<string, unknown>): void {
    console.error(formatStructuredLog('error', message, context));
  },
};
