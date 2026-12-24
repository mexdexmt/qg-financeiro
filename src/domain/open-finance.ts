import crypto from 'node:crypto';
import {
  assertBalancedEntries,
  DomainMathError,
  type Cents,
  type LedgerEntryInput,
} from './money';
import { sanitizeImportDescription } from './statement-import';

export const OPEN_FINANCE_PROVIDERS = ['pluggy', 'belvo', 'sandbox'] as const;
export type OpenFinanceProvider = (typeof OPEN_FINANCE_PROVIDERS)[number];

export const OPEN_FINANCE_CONNECTION_STATUSES = [
  'PENDING_CONSENT',
  'CONNECTED',
  'SYNCING',
  'REQUIRES_REAUTH',
  'EXPIRING_SOON',
  'EXPIRED',
  'ERROR',
  'REVOKED',
] as const;
export type OpenFinanceConnectionStatus = (typeof OPEN_FINANCE_CONNECTION_STATUSES)[number];

export const OPEN_FINANCE_REVOKE_REASONS = [
  'USER_REVOKED',
  'PROVIDER_REVOKED',
  'CONSENT_EXPIRED',
  'SECURITY_REVOKED',
] as const;
export type OpenFinanceRevokeReason = (typeof OPEN_FINANCE_REVOKE_REASONS)[number];

export const OPEN_FINANCE_EXTERNAL_TYPES = [
  'CHECKING',
  'SAVINGS',
  'CREDIT_CARD',
  'RESERVE_BOX',
  'INVESTMENT',
] as const;
export type OpenFinanceExternalAccountType = (typeof OPEN_FINANCE_EXTERNAL_TYPES)[number];

export const OPEN_FINANCE_LIQUIDITY_TYPES = ['DAILY', 'MATURITY', 'NONE'] as const;
export type OpenFinanceLiquidityType = (typeof OPEN_FINANCE_LIQUIDITY_TYPES)[number];

export const OPEN_FINANCE_EVENT_TYPES = [
  'ITEM_CREATED',
  'ITEM_UPDATED',
  'TRANSACTIONS_CREATED',
  'BALANCE_UPDATED',
  'INVOICE_CLOSED',
  'CONSENT_EXPIRING',
  'CONSENT_REVOKED',
  'MANUAL_SYNC',
] as const;
export type OpenFinanceEventType = (typeof OPEN_FINANCE_EVENT_TYPES)[number];

export const OPEN_FINANCE_SYNC_EVENT_STATUSES = [
  'RECEIVED',
  'PROCESSED',
  'IGNORED_DUPLICATE',
  'FAILED',
] as const;
export type OpenFinanceSyncEventStatus = (typeof OPEN_FINANCE_SYNC_EVENT_STATUSES)[number];

export const OPEN_FINANCE_DEFAULT_SCOPES = [
  'ACCOUNTS_READ',
  'TRANSACTIONS_READ',
  'CREDIT_CARDS_READ',
  'INVESTMENTS_READ',
] as const;
export type OpenFinanceConsentScope = (typeof OPEN_FINANCE_DEFAULT_SCOPES)[number];

export const OPEN_FINANCE_ERROR_CODES = {
  OPEN_FINANCE_PROVIDER_NOT_CONFIGURED: 'OPEN_FINANCE_PROVIDER_NOT_CONFIGURED',
  OPEN_FINANCE_PROVIDER_NOT_SUPPORTED: 'OPEN_FINANCE_PROVIDER_NOT_SUPPORTED',
  OPEN_FINANCE_INSTITUTION_NOT_SUPPORTED: 'OPEN_FINANCE_INSTITUTION_NOT_SUPPORTED',
  OPEN_FINANCE_CONNECTION_NOT_FOUND: 'OPEN_FINANCE_CONNECTION_NOT_FOUND',
  OPEN_FINANCE_LINKED_ACCOUNT_NOT_FOUND: 'OPEN_FINANCE_LINKED_ACCOUNT_NOT_FOUND',
  OPEN_FINANCE_CONNECTION_REVOKED: 'OPEN_FINANCE_CONNECTION_REVOKED',
  OPEN_FINANCE_CONSENT_EXPIRED: 'OPEN_FINANCE_CONSENT_EXPIRED',
  OPEN_FINANCE_INVALID_WEBHOOK_SIGNATURE: 'OPEN_FINANCE_INVALID_WEBHOOK_SIGNATURE',
  OPEN_FINANCE_WEBHOOK_TIMESTAMP_EXPIRED: 'OPEN_FINANCE_WEBHOOK_TIMESTAMP_EXPIRED',
  OPEN_FINANCE_SYNC_IN_PROGRESS: 'OPEN_FINANCE_SYNC_IN_PROGRESS',
  OPEN_FINANCE_MAPPING_CONFLICT: 'OPEN_FINANCE_MAPPING_CONFLICT',
} as const;
export type OpenFinanceErrorCode =
  (typeof OPEN_FINANCE_ERROR_CODES)[keyof typeof OPEN_FINANCE_ERROR_CODES];

export interface OpenFinanceInstitution {
  readonly code:
    | 'itau'
    | 'c6'
    | 'mercado_pago'
    | 'nubank'
    | 'inter'
    | 'btg'
    | 'bradesco'
    | 'santander'
    | 'caixa';
  readonly name: string;
  readonly shortCode: string;
  readonly brandAccent: string;
  readonly supportedProducts: readonly OpenFinanceExternalAccountType[];
  readonly typicalReserveProduct: string;
}

export const OPEN_FINANCE_INSTITUTIONS: readonly OpenFinanceInstitution[] = [
  {
    code: 'itau',
    name: 'Itaú Unibanco',
    shortCode: 'ITAU',
    brandAccent: '#FF5500',
    supportedProducts: ['CHECKING', 'CREDIT_CARD', 'RESERVE_BOX', 'INVESTMENT'],
    typicalReserveProduct: 'Cofrinho / CDB Liquidez Diária',
  },
  {
    code: 'c6',
    name: 'C6 Bank',
    shortCode: 'C6',
    brandAccent: '#111317',
    supportedProducts: ['CHECKING', 'CREDIT_CARD', 'RESERVE_BOX', 'INVESTMENT'],
    typicalReserveProduct: 'CDB Liquidez Diária C6',
  },
  {
    code: 'mercado_pago',
    name: 'Mercado Pago',
    shortCode: 'MP',
    brandAccent: '#2563EB',
    supportedProducts: ['CHECKING', 'CREDIT_CARD', 'RESERVE_BOX'],
    typicalReserveProduct: 'Caixinha Mercado Pago',
  },
  {
    code: 'nubank',
    name: 'Nubank',
    shortCode: 'NU',
    brandAccent: '#7C3AED',
    supportedProducts: ['CHECKING', 'CREDIT_CARD', 'RESERVE_BOX', 'INVESTMENT'],
    typicalReserveProduct: 'Caixinha Reserva de Emergência',
  },
  {
    code: 'inter',
    name: 'Banco Inter',
    shortCode: 'INTER',
    brandAccent: '#EA580C',
    supportedProducts: ['CHECKING', 'CREDIT_CARD', 'RESERVE_BOX', 'INVESTMENT'],
    typicalReserveProduct: 'Porquinho / CDB Liquidez Diária',
  },
  {
    code: 'btg',
    name: 'BTG Pactual',
    shortCode: 'BTG',
    brandAccent: '#1E293B',
    supportedProducts: ['CHECKING', 'CREDIT_CARD', 'RESERVE_BOX', 'INVESTMENT'],
    typicalReserveProduct: 'CDB Liquidez Diária BTG',
  },
  {
    code: 'bradesco',
    name: 'Bradesco',
    shortCode: 'BRAD',
    brandAccent: '#DC2626',
    supportedProducts: ['CHECKING', 'SAVINGS', 'CREDIT_CARD', 'RESERVE_BOX', 'INVESTMENT'],
    typicalReserveProduct: 'CDB Fácil Bradesco',
  },
  {
    code: 'santander',
    name: 'Santander Brasil',
    shortCode: 'SANT',
    brandAccent: '#B91C1C',
    supportedProducts: ['CHECKING', 'SAVINGS', 'CREDIT_CARD', 'RESERVE_BOX', 'INVESTMENT'],
    typicalReserveProduct: 'CDB DI Santander',
  },
  {
    code: 'caixa',
    name: 'Caixa Econômica Federal',
    shortCode: 'CAIXA',
    brandAccent: '#1D4ED8',
    supportedProducts: ['CHECKING', 'SAVINGS', 'CREDIT_CARD', 'RESERVE_BOX'],
    typicalReserveProduct: 'Poupança & CDB Caixa',
  },
] as const;

const INSTITUTION_BY_CODE = new Map<string, OpenFinanceInstitution>(
  OPEN_FINANCE_INSTITUTIONS.map((item) => [item.code, item]),
);

export function findOpenFinanceInstitution(code: string): OpenFinanceInstitution | null {
  return INSTITUTION_BY_CODE.get(code.trim().toLowerCase()) ?? null;
}

export type OpenFinanceRecommendedBucketCategory =
  | 'EMERGENCY_RESERVE'
  | 'FIXED_INCOME'
  | 'VARIABLE_INCOME'
  | 'GOALS';

export type OpenFinancePlanHorizon = '1y' | '5y' | '10y';

export type OpenFinanceRecommendedAccountSubtype =
  | 'CHECKING'
  | 'SAVINGS'
  | 'INVESTMENT'
  | 'CREDIT_CARD';

export interface OpenFinanceProductClassificationInput {
  readonly externalType: OpenFinanceExternalAccountType;
  readonly externalSubtype: string;
  readonly productName: string;
  readonly liquidityType?: OpenFinanceLiquidityType;
  readonly yieldRateBps?: number | null;
}

export interface OpenFinanceProductClassification {
  readonly isReserveBox: boolean;
  readonly recommendedBucketCategory: OpenFinanceRecommendedBucketCategory;
  readonly recommendedPlanHorizon: OpenFinancePlanHorizon;
  readonly recommendedAccountSubtype: OpenFinanceRecommendedAccountSubtype;
}

const RESERVE_BOX_KEYWORDS_RE =
  /\b(caixinha|cofrinho|porquinho|reserva|rdb|poupanca|fundo di|liquidez diaria|tesouro selic|selic)\b/;
const DAILY_FIXED_INCOME_RE = /\b(cdb|lci|lca)\b/;
const DAILY_LIQUIDITY_HINT_RE = /\b(diario|diaria|di|cdi|d\+0|imediata)\b/;
const VARIABLE_INCOME_KEYWORDS_RE =
  /\b(acao|acoes|etf|fii|fiis|fundo imobiliario|bdr|renda variavel|cripto|bitcoin|stock|equity|multimercado)\b/;
const LONG_TERM_FIXED_INCOME_RE =
  /\b(ipca|prefixado|previdencia|debenture|cri|cra|tesouro direto)\b/;
const GOAL_RESERVE_KEYWORDS_RE =
  /\b(viagem|ferias|meta|objetivo|carro|casamento|estudo|setup|notebook|presente)\b/;
const MEDIUM_TERM_GOAL_KEYWORDS_RE = /\b(casa|imovel|apartamento|reforma|entrada)\b/;

function normalizeForClassification(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Deterministically classifies an Open Finance Brasil product (checking account, credit card,
 * Caixinha / Cofrinho / Porquinho / CDB Liquidez Diária reserve box, or fixed/variable investment)
 * into QG Bank bucket, plan horizon, and account subtype recommendations.
 */
export function classifyOpenFinanceProduct(
  input: OpenFinanceProductClassificationInput,
): OpenFinanceProductClassification {
  const liquidity = input.liquidityType ?? 'NONE';
  const haystack = normalizeForClassification(`${input.productName} ${input.externalSubtype}`);

  if (input.externalType === 'CREDIT_CARD') {
    return {
      isReserveBox: false,
      recommendedBucketCategory: 'GOALS',
      recommendedPlanHorizon: '1y',
      recommendedAccountSubtype: 'CREDIT_CARD',
    };
  }

  const hasExplicitReserveKeyword = RESERVE_BOX_KEYWORDS_RE.test(haystack);
  const hasDailyCdbKeyword =
    DAILY_FIXED_INCOME_RE.test(haystack) &&
    (liquidity === 'DAILY' || DAILY_LIQUIDITY_HINT_RE.test(haystack));
  const hasVariableKeyword = VARIABLE_INCOME_KEYWORDS_RE.test(haystack);
  const hasLongTermFixedKeyword = LONG_TERM_FIXED_INCOME_RE.test(haystack);

  if (input.externalType === 'CHECKING' && !hasExplicitReserveKeyword && !hasDailyCdbKeyword) {
    return {
      isReserveBox: false,
      recommendedBucketCategory: 'EMERGENCY_RESERVE',
      recommendedPlanHorizon: '1y',
      recommendedAccountSubtype: 'CHECKING',
    };
  }

  if (hasVariableKeyword && input.externalType !== 'RESERVE_BOX') {
    return {
      isReserveBox: false,
      recommendedBucketCategory: 'VARIABLE_INCOME',
      recommendedPlanHorizon: '10y',
      recommendedAccountSubtype: 'INVESTMENT',
    };
  }

  if (
    hasLongTermFixedKeyword &&
    input.externalType !== 'RESERVE_BOX' &&
    !hasExplicitReserveKeyword
  ) {
    return {
      isReserveBox: false,
      recommendedBucketCategory: 'FIXED_INCOME',
      recommendedPlanHorizon: '5y',
      recommendedAccountSubtype: 'INVESTMENT',
    };
  }

  const isReserveBox =
    input.externalType === 'RESERVE_BOX' ||
    input.externalType === 'SAVINGS' ||
    hasExplicitReserveKeyword ||
    hasDailyCdbKeyword;

  if (isReserveBox) {
    const subtype: OpenFinanceRecommendedAccountSubtype =
      input.externalType === 'INVESTMENT' ? 'INVESTMENT' : 'SAVINGS';

    if (MEDIUM_TERM_GOAL_KEYWORDS_RE.test(haystack)) {
      return {
        isReserveBox: true,
        recommendedBucketCategory: 'GOALS',
        recommendedPlanHorizon: '5y',
        recommendedAccountSubtype: subtype,
      };
    }

    if (GOAL_RESERVE_KEYWORDS_RE.test(haystack)) {
      return {
        isReserveBox: true,
        recommendedBucketCategory: 'GOALS',
        recommendedPlanHorizon: '1y',
        recommendedAccountSubtype: subtype,
      };
    }

    return {
      isReserveBox: true,
      recommendedBucketCategory: 'EMERGENCY_RESERVE',
      recommendedPlanHorizon: '1y',
      recommendedAccountSubtype: subtype,
    };
  }

  // Remaining INVESTMENT products (e.g., maturity-locked fixed income)
  return {
    isReserveBox: false,
    recommendedBucketCategory: 'FIXED_INCOME',
    recommendedPlanHorizon: '5y',
    recommendedAccountSubtype: 'INVESTMENT',
  };
}

export type OpenFinanceConsentHealthState =
  | 'HEALTHY'
  | 'EXPIRING_SOON'
  | 'EXPIRED'
  | 'REQUIRES_REAUTH'
  | 'PENDING'
  | 'REVOKED';

export interface OpenFinanceConsentHealthResult {
  readonly health: OpenFinanceConsentHealthState;
  readonly daysUntilExpiry: number | null;
  readonly needsAction: boolean;
}

const MS_PER_DAY = 86_400_000;
const EXPIRING_SOON_THRESHOLD_DAYS = 30;

/**
 * Computes Open Finance consent lifecycle health from connection status and expiration timestamp.
 */
export function computeConsentHealth(
  status: OpenFinanceConnectionStatus,
  consentExpiresAt: string | null,
  now: Date = new Date(),
): OpenFinanceConsentHealthResult {
  if (status === 'REVOKED') {
    return { health: 'REVOKED', daysUntilExpiry: 0, needsAction: false };
  }

  const expiresMs = consentExpiresAt !== null ? Date.parse(consentExpiresAt) : Number.NaN;
  const computedDays =
    consentExpiresAt !== null && Number.isFinite(expiresMs)
      ? expiresMs <= now.getTime()
        ? 0
        : Math.ceil((expiresMs - now.getTime()) / MS_PER_DAY)
      : null;

  if (status === 'REQUIRES_REAUTH' || status === 'ERROR') {
    return {
      health: 'REQUIRES_REAUTH',
      daysUntilExpiry: computedDays ?? 0,
      needsAction: true,
    };
  }

  if (status === 'PENDING_CONSENT') {
    return {
      health: 'PENDING',
      daysUntilExpiry: computedDays,
      needsAction: true,
    };
  }

  if (status === 'EXPIRED') {
    return {
      health: 'EXPIRED',
      daysUntilExpiry: 0,
      needsAction: true,
    };
  }

  if (consentExpiresAt !== null) {
    if (!Number.isFinite(expiresMs) || computedDays === null || computedDays <= 0) {
      return {
        health: 'EXPIRED',
        daysUntilExpiry: 0,
        needsAction: true,
      };
    }

    if (computedDays <= EXPIRING_SOON_THRESHOLD_DAYS || status === 'EXPIRING_SOON') {
      return {
        health: 'EXPIRING_SOON',
        daysUntilExpiry: computedDays,
        needsAction: true,
      };
    }

    return {
      health: 'HEALTHY',
      daysUntilExpiry: computedDays,
      needsAction: false,
    };
  }

  if (status === 'EXPIRING_SOON') {
    return {
      health: 'EXPIRING_SOON',
      daysUntilExpiry: EXPIRING_SOON_THRESHOLD_DAYS,
      needsAction: true,
    };
  }

  return {
    health: 'HEALTHY',
    daysUntilExpiry: null,
    needsAction: false,
  };
}

export type WebhookVerificationFailureReason =
  | 'missing_secret'
  | 'missing_signature'
  | 'expired_timestamp'
  | 'invalid_signature';

export interface WebhookSignatureVerificationResult {
  readonly valid: boolean;
  readonly reason?: WebhookVerificationFailureReason;
}

const UNIX_TIMESTAMP_SECONDS_RE = /^\d{9,12}$/;
const HMAC_SIGNATURE_HEADER_RE = /^(?:sha256=)?([0-9a-fA-F]{64})$/;

function toRawBodyBuffer(rawBody: Buffer | string): Buffer {
  return Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
}

function computeWebhookHmacBuffer(
  secret: string,
  timestampSeconds: number,
  rawBody: Buffer | string,
): Buffer {
  const prefix = Buffer.from(`${timestampSeconds}.`, 'utf8');
  const payload = Buffer.concat([prefix, toRawBodyBuffer(rawBody)]);
  return crypto.createHmac('sha256', Buffer.from(secret, 'utf8')).update(payload).digest();
}

/**
 * Signs an Open Finance webhook payload using `HMAC-SHA256(secret, "${timestampSeconds}.${rawBody}")`.
 * Returns canonical `"sha256=<64-lowercase-hex>"`.
 */
export function signOpenFinanceWebhookPayload(input: {
  readonly secret: string;
  readonly timestampSeconds: number;
  readonly rawBody: Buffer | string;
}): string {
  const hex = computeWebhookHmacBuffer(
    input.secret,
    Math.trunc(input.timestampSeconds),
    input.rawBody,
  ).toString('hex');
  return `sha256=${hex}`;
}

/**
 * Constant-time (`crypto.timingSafeEqual`) HMAC-SHA256 verification over exact raw webhook bytes
 * with replay-window enforcement (`±toleranceSeconds`, default `300s`).
 */
export function verifyOpenFinanceWebhookSignature(input: {
  readonly secret: string | undefined;
  readonly signatureHeader: string | undefined;
  readonly timestampHeader: string | undefined;
  readonly rawBody: Buffer | string;
  readonly toleranceSeconds?: number;
  readonly nowSeconds?: number;
}): WebhookSignatureVerificationResult {
  if (input.secret === undefined || input.secret.trim().length === 0) {
    return { valid: false, reason: 'missing_secret' };
  }

  const sigRaw = input.signatureHeader?.trim() ?? '';
  const tsRaw = input.timestampHeader?.trim() ?? '';
  if (sigRaw.length === 0 || tsRaw.length === 0) {
    return { valid: false, reason: 'missing_signature' };
  }

  if (!UNIX_TIMESTAMP_SECONDS_RE.test(tsRaw)) {
    return { valid: false, reason: 'expired_timestamp' };
  }

  const timestampSeconds = Number(tsRaw);
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1_000);
  const tolerance = input.toleranceSeconds ?? 300;
  if (
    !Number.isSafeInteger(timestampSeconds) ||
    Math.abs(nowSeconds - timestampSeconds) > tolerance
  ) {
    return { valid: false, reason: 'expired_timestamp' };
  }

  const sigMatch = HMAC_SIGNATURE_HEADER_RE.exec(sigRaw);
  if (sigMatch === null || sigMatch[1] === undefined) {
    return { valid: false, reason: 'invalid_signature' };
  }

  const providedDigest = Buffer.from(sigMatch[1].toLowerCase(), 'hex');
  const expectedDigest = computeWebhookHmacBuffer(input.secret, timestampSeconds, input.rawBody);

  if (
    providedDigest.length !== expectedDigest.length ||
    !crypto.timingSafeEqual(providedDigest, expectedDigest)
  ) {
    return { valid: false, reason: 'invalid_signature' };
  }

  return { valid: true };
}

/**
 * Sanitizes external bank names, product names, descriptions, and counterparties against CWE-1236.
 */
export function sanitizeOpenFinanceString(raw: string, maxLength: number): string {
  return sanitizeImportDescription(raw, maxLength).slice(0, maxLength).trim();
}

/**
 * Computes deterministic 64-lowercase-hex SHA-256 deduplication fingerprint for an external bank tx.
 */
export function computeOpenFinanceTxFingerprint(input: {
  readonly linkedAccountId: string;
  readonly externalTxId: string;
  readonly postedDate: string;
  readonly amountCents: Cents;
  readonly currency: string;
}): string {
  const canonical = [
    input.linkedAccountId.trim(),
    input.externalTxId.trim(),
    input.postedDate.trim(),
    String(input.amountCents),
    input.currency.trim().toUpperCase(),
  ].join('|');

  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export interface BuildOpenFinanceLedgerEntriesInput {
  readonly linkedAssetAccountId: string;
  readonly incomeCounterAccountId: string;
  readonly expenseCounterAccountId: string;
  readonly amountCents: Cents;
  readonly description: string;
  readonly counterparty?: string | null;
}

export interface BuiltOpenFinanceLedgerEntry extends LedgerEntryInput {
  readonly memo: string;
}

export interface BuiltOpenFinanceLedgerTransaction {
  readonly description: string;
  readonly counterparty: string | null;
  readonly entries: readonly BuiltOpenFinanceLedgerEntry[];
}

/**
 * Builds balanced zero-sum double-entry legs for an ingested Open Finance transaction,
 * neutralizing CWE-1236 spreadsheet formula payloads and enforcing `assertBalancedEntries()`.
 */
export function buildOpenFinanceLedgerEntries(
  input: BuildOpenFinanceLedgerEntriesInput,
): BuiltOpenFinanceLedgerTransaction {
  if (!Number.isSafeInteger(input.amountCents)) {
    throw new DomainMathError(
      'INVALID_INTEGER_CENTS',
      `amountCents must be a safe integer (received ${String(input.amountCents)})`,
    );
  }
  if (input.amountCents === 0) {
    throw new DomainMathError(
      'ZERO_AMOUNT_ENTRY',
      'Open Finance transaction amountCents must be non-zero',
    );
  }

  const description = sanitizeOpenFinanceString(input.description, 200) || 'Open Finance entry';
  const rawCounterparty =
    input.counterparty !== undefined && input.counterparty !== null
      ? sanitizeOpenFinanceString(input.counterparty, 120)
      : '';
  const counterparty = rawCounterparty.length > 0 ? rawCounterparty : null;

  const entries: BuiltOpenFinanceLedgerEntry[] =
    input.amountCents > 0
      ? [
          {
            accountId: input.linkedAssetAccountId,
            amountCents: input.amountCents,
            memo: description,
          },
          {
            accountId: input.incomeCounterAccountId,
            amountCents: -input.amountCents,
            memo: description,
          },
        ]
      : [
          {
            accountId: input.expenseCounterAccountId,
            amountCents: -input.amountCents,
            memo: description,
          },
          {
            accountId: input.linkedAssetAccountId,
            amountCents: input.amountCents,
            memo: description,
          },
        ];

  assertBalancedEntries(entries);

  return {
    description,
    counterparty,
    entries,
  };
}
