import crypto from 'node:crypto';
import type { Request, RequestHandler } from 'express';

export interface RateLimitRule {
  readonly maxRequests: number;
  readonly windowMs: number;
  readonly maxKeys?: number;
}

export interface RateLimitSettings {
  readonly register: RateLimitRule;
  readonly loginIp: RateLimitRule;
  readonly loginEmail: RateLimitRule;
  readonly passwordChange: RateLimitRule;
  readonly inviteCreate: RateLimitRule;
  readonly inviteAccept: RateLimitRule;
  readonly preAuthIp: RateLimitRule;
  readonly api: RateLimitRule;
}

export interface RateLimitOverrides {
  readonly register?: Partial<RateLimitRule>;
  readonly loginIp?: Partial<RateLimitRule>;
  readonly loginEmail?: Partial<RateLimitRule>;
  readonly passwordChange?: Partial<RateLimitRule>;
  readonly inviteCreate?: Partial<RateLimitRule>;
  readonly inviteAccept?: Partial<RateLimitRule>;
  readonly preAuthIp?: Partial<RateLimitRule>;
  readonly api?: Partial<RateLimitRule>;
}

export const DEFAULT_RATE_LIMITS: RateLimitSettings = {
  register: { maxRequests: 5, windowMs: 15 * 60 * 1_000 },
  loginIp: { maxRequests: 10, windowMs: 15 * 60 * 1_000 },
  loginEmail: { maxRequests: 10, windowMs: 15 * 60 * 1_000 },
  passwordChange: { maxRequests: 5, windowMs: 15 * 60 * 1_000 },
  inviteCreate: { maxRequests: 10, windowMs: 60 * 60 * 1_000 },
  inviteAccept: { maxRequests: 10, windowMs: 15 * 60 * 1_000 },
  preAuthIp: { maxRequests: 240, windowMs: 60 * 1_000 },
  api: { maxRequests: 120, windowMs: 60 * 1_000 },
};

export function resolveRateLimitSettings(overrides?: RateLimitOverrides): RateLimitSettings {
  return {
    register: { ...DEFAULT_RATE_LIMITS.register, ...overrides?.register },
    loginIp: { ...DEFAULT_RATE_LIMITS.loginIp, ...overrides?.loginIp },
    loginEmail: { ...DEFAULT_RATE_LIMITS.loginEmail, ...overrides?.loginEmail },
    passwordChange: { ...DEFAULT_RATE_LIMITS.passwordChange, ...overrides?.passwordChange },
    inviteCreate: { ...DEFAULT_RATE_LIMITS.inviteCreate, ...overrides?.inviteCreate },
    inviteAccept: { ...DEFAULT_RATE_LIMITS.inviteAccept, ...overrides?.inviteAccept },
    preAuthIp: { ...DEFAULT_RATE_LIMITS.preAuthIp, ...overrides?.preAuthIp },
    api: { ...DEFAULT_RATE_LIMITS.api, ...overrides?.api },
  };
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly retryAfterSeconds: number;
}

const DEFAULT_MAX_TRACKED_KEYS = 10_000;
const MAX_RAW_KEY_LENGTH = 512;

function normalizeAndHashKey(rawKey: string): string {
  const bounded =
    rawKey.length > MAX_RAW_KEY_LENGTH ? rawKey.slice(0, MAX_RAW_KEY_LENGTH) : rawKey;
  return crypto.createHash('sha256').update(bounded, 'utf8').digest('hex');
}

/**
 * Bounded-memory, fail-closed sliding-window rate limiter (`QG-SEC-021`):
 * - Bounds and SHA-256-hashes every key into a fixed 64-hex-char Map key so oversized
 *   caller inputs can never cause heap exhaustion.
 * - Fails closed with `429` if capacity (`maxKeys`) remains saturated after sweeping
 *   genuinely expired entries, never FIFO-evicting active blocked buckets.
 */
export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;

  constructor(rule: RateLimitRule) {
    this.maxRequests = Math.max(1, Math.trunc(rule.maxRequests));
    this.windowMs = Math.max(1_000, Math.trunc(rule.windowMs));
    this.maxKeys = Math.max(1, Math.trunc(rule.maxKeys ?? DEFAULT_MAX_TRACKED_KEYS));
  }

  public consume(rawKey: string, nowMs = Date.now()): RateLimitDecision {
    const windowStart = nowMs - this.windowMs;
    const key = normalizeAndHashKey(rawKey);

    const existing = this.hits.get(key);
    if (existing === undefined && this.hits.size >= this.maxKeys) {
      this.evictExpired(windowStart);
      // Fail closed when capacity is still saturated with active buckets (never evict active keys)
      if (this.hits.size >= this.maxKeys) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil(this.windowMs / 1_000)),
        };
      }
    }

    const active = existing ? existing.filter((ts) => ts > windowStart) : [];

    if (active.length >= this.maxRequests) {
      const oldest = active[0] ?? nowMs;
      const retryAfterMs = Math.max(1_000, oldest + this.windowMs - nowMs);
      this.hits.set(key, active);
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1_000)),
      };
    }

    active.push(nowMs);
    this.hits.set(key, active);
    return { allowed: true, retryAfterSeconds: 0 };
  }

  public get trackedKeyCount(): number {
    return this.hits.size;
  }

  public reset(): void {
    this.hits.clear();
  }

  private evictExpired(windowStart: number): void {
    for (const [key, timestamps] of this.hits) {
      const fresh = timestamps.filter((ts) => ts > windowStart);
      if (fresh.length === 0) {
        this.hits.delete(key);
      } else {
        this.hits.set(key, fresh);
      }
    }
  }
}

export function extractClientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

export interface RateLimitMiddleware extends RequestHandler {
  readonly reset: () => void;
}

/**
 * Creates a pre-handler rate-limit middleware emitting HTTP `429 RATE_LIMIT_EXCEEDED`
 * with an integer `Retry-After` header (`QG-SEC-005`, `QG-SEC-021`).
 *
 * Short-circuits immediately on the FIRST rejected limiter so an already-blocked upstream
 * bucket (e.g., `loginIp`) NEVER consumes downstream buckets (e.g., `loginEmail`).
 */
export function createRateLimitMiddleware(
  limiters: ReadonlyArray<{
    readonly limiter: SlidingWindowRateLimiter;
    readonly keyFn: (req: Request) => string | null;
  }>,
): RateLimitMiddleware {
  const middleware: RequestHandler = (req, res, next) => {
    const nowMs = Date.now();

    for (const entry of limiters) {
      const key = entry.keyFn(req);
      if (key === null || key.length === 0) {
        continue;
      }
      const decision = entry.limiter.consume(key, nowMs);
      if (!decision.allowed) {
        res.setHeader('Retry-After', String(decision.retryAfterSeconds));
        res.status(429).json({
          error: 'RATE_LIMIT_EXCEEDED',
          message: 'Too many requests; please try again later',
        });
        return;
      }
    }

    next();
  };

  return Object.assign(middleware, {
    reset: () => {
      for (const entry of limiters) {
        entry.limiter.reset();
      }
    },
  });
}
