import crypto from 'node:crypto';
import type { Env } from '../config/env';
import {
  classifyOpenFinanceProduct,
  findOpenFinanceInstitution,
  OPEN_FINANCE_ERROR_CODES,
  OPEN_FINANCE_EVENT_TYPES,
  sanitizeOpenFinanceString,
  verifyOpenFinanceWebhookSignature,
  type OpenFinanceEventType,
  type OpenFinanceExternalAccountType,
  type OpenFinanceLiquidityType,
  type OpenFinanceProvider,
  type WebhookSignatureVerificationResult,
} from '../domain/open-finance';
import { HttpError } from '../http/errors';

const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
const CONNECT_SESSION_TTL_SECONDS = 1_800;

export interface ExternalBankAccountSnapshot {
  readonly externalAccountId: string;
  readonly externalType: OpenFinanceExternalAccountType;
  readonly externalSubtype: string;
  readonly productName: string;
  readonly mask: string | null;
  readonly currency: string;
  readonly externalBalanceCents: number;
  readonly creditLimitCents: number | null;
  readonly statementDueDate: string | null;
  readonly yieldRateBps: number | null;
  readonly liquidityType: OpenFinanceLiquidityType;
}

export interface ExternalBankTransactionSnapshot {
  readonly externalTxId: string;
  readonly externalAccountId: string;
  readonly postedDate: string;
  readonly amountCents: number;
  readonly currency: string;
  readonly description: string;
  readonly counterparty: string | null;
  readonly category: string | null;
  readonly rawStatus: 'POSTED' | 'PENDING';
}

export interface OpenFinanceConnectSession {
  readonly connectToken: string;
  readonly widgetUrl: string;
  readonly externalConsentId: string;
  readonly expiresInSeconds: number;
  readonly sandboxItemId?: string;
}

export interface OpenFinanceConnectionSnapshot {
  readonly externalItemId: string;
  readonly externalConsentId: string | null;
  readonly consentExpiresAt: string;
  readonly accounts: readonly ExternalBankAccountSnapshot[];
  readonly transactions: readonly ExternalBankTransactionSnapshot[];
}

export interface NormalizedOpenFinanceWebhookEvent {
  readonly externalEventId: string;
  readonly externalItemId: string;
  readonly eventType: OpenFinanceEventType;
  readonly payloadHash: string;
}

export interface OpenFinanceAggregatorClient {
  readonly provider: OpenFinanceProvider;
  readonly isConfigured: boolean;
  readonly isSandbox: boolean;
  createConnectSession(params: {
    readonly workspaceId: string;
    readonly userId: string;
    readonly institutionCode: string;
    readonly consentDays: number;
    readonly redirectUri?: string;
    readonly webhookUrl?: string;
  }): Promise<OpenFinanceConnectSession>;
  fetchConnectionSnapshot(params: {
    readonly externalItemId: string;
    readonly institutionCode: string;
    readonly consentDays?: number;
  }): Promise<OpenFinanceConnectionSnapshot>;
  revokeItem(params: { readonly externalItemId: string }): Promise<void>;
  verifyWebhookSignature(params: {
    readonly rawBody: Buffer | string;
    readonly signatureHeader: string | undefined;
    readonly timestampHeader: string | undefined;
    readonly nowSeconds?: number;
  }): WebhookSignatureVerificationResult;
  parseWebhookEvent(
    payload: unknown,
    rawBody: Buffer | string,
  ): NormalizedOpenFinanceWebhookEvent;
}

export interface SandboxOpenFinanceAdapter extends OpenFinanceAggregatorClient {
  readonly provider: 'sandbox';
  readonly isSandbox: true;
  addSyntheticTransaction(externalItemId: string, tx: ExternalBankTransactionSnapshot): void;
  updateSyntheticBalance(
    externalItemId: string,
    externalAccountId: string,
    newBalanceCents: number,
  ): void;
  getWebhookSecret(): string;
}

const VALID_EVENT_TYPE_SET = new Set<string>(OPEN_FINANCE_EVENT_TYPES);

function sha256RawBody(rawBody: Buffer | string): string {
  const buf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function normalizeWebhookEventType(raw: unknown): OpenFinanceEventType | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  const upper = trimmed.toUpperCase();
  if (VALID_EVENT_TYPE_SET.has(upper)) {
    return upper as OpenFinanceEventType;
  }

  const lower = trimmed.toLowerCase();
  switch (lower) {
    case 'item/created':
    case 'link_created':
      return 'ITEM_CREATED';
    case 'item/updated':
    case 'item/login_succeeded':
    case 'historical_update':
    case 'link_updated':
      return 'ITEM_UPDATED';
    case 'transactions/created':
    case 'transactions/updated':
    case 'new_transactions_available':
      return 'TRANSACTIONS_CREATED';
    case 'accounts/updated':
    case 'accounts_updated':
    case 'balance/updated':
      return 'BALANCE_UPDATED';
    case 'credit_card/invoice_closed':
    case 'invoice/closed':
    case 'bills_updated':
      return 'INVOICE_CLOSED';
    case 'consent/expiring':
    case 'item/waiting_user_input':
    case 'token_expiring':
      return 'CONSENT_EXPIRING';
    case 'item/deleted':
    case 'consent/revoked':
    case 'link_revoked':
    case 'link_deleted':
      return 'CONSENT_REVOKED';
    default:
      return null;
  }
}

function readNonEmptyString(obj: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

function parseCanonicalWebhookPayload(
  payload: unknown,
  rawBody: Buffer | string,
): NormalizedOpenFinanceWebhookEvent {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Webhook payload must be a JSON object');
  }
  const obj = payload as Record<string, unknown>;
  const nestedData =
    obj['data'] !== null && typeof obj['data'] === 'object' && !Array.isArray(obj['data'])
      ? (obj['data'] as Record<string, unknown>)
      : null;

  const externalEventId =
    readNonEmptyString(obj, ['event_id', 'eventId', 'id']) ??
    (nestedData !== null ? readNonEmptyString(nestedData, ['event_id', 'eventId', 'id']) : null);
  if (externalEventId === null || externalEventId.length > 160) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Webhook payload is missing a valid event_id');
  }

  const externalItemId =
    readNonEmptyString(obj, ['item_id', 'itemId', 'link_id', 'link']) ??
    (nestedData !== null
      ? readNonEmptyString(nestedData, ['item_id', 'itemId', 'link_id', 'link'])
      : null);
  if (externalItemId === null || externalItemId.length > 160) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Webhook payload is missing a valid item_id');
  }

  const rawEventType =
    obj['event_type'] ??
    obj['eventType'] ??
    obj['event'] ??
    obj['webhook_code'] ??
    nestedData?.['event_type'];
  const eventType = normalizeWebhookEventType(rawEventType);
  if (eventType === null || eventType === 'MANUAL_SYNC') {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Unsupported Open Finance webhook event_type');
  }

  return {
    externalEventId,
    externalItemId,
    eventType,
    payloadHash: sha256RawBody(rawBody),
  };
}

function isoDateDaysAgo(daysAgo: number): string {
  const d = new Date(Date.now() - daysAgo * 86_400_000);
  return d.toISOString().slice(0, 10);
}

function upcomingDueDate(dayOfMonth: number): string {
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 2; // next month
  const target = new Date(Date.UTC(year, month - 1, Math.min(28, Math.max(1, dayOfMonth))));
  return target.toISOString().slice(0, 10);
}

function computeConsentExpiryIso(consentDays: number): string {
  const clamped = Math.min(365, Math.max(30, Math.trunc(consentDays)));
  return new Date(Date.now() + clamped * 86_400_000).toISOString();
}

function decimalToSafeCents(amount: unknown): number {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) {
    return 0;
  }
  const cents = Math.round(amount * 100);
  return Number.isSafeInteger(cents) ? cents : 0;
}

function sanitizeIsoDate(raw: unknown): string {
  if (typeof raw === 'string') {
    const match = /^(\d{4}-\d{2}-\d{2})/.exec(raw.trim());
    if (match?.[1] !== undefined && match[1] >= '1970-01-01' && match[1] <= '2100-12-31') {
      return match[1];
    }
  }
  return new Date().toISOString().slice(0, 10);
}

function normalizeCurrency(raw: unknown): string {
  if (typeof raw === 'string' && /^[A-Za-z]{3}$/.test(raw.trim())) {
    return raw.trim().toUpperCase();
  }
  return 'BRL';
}

// ============================================================================
// 1. Pluggy Open Finance Brasil REST Adapter
// ============================================================================

export function createPluggyOpenFinanceAdapter(env: Env): OpenFinanceAggregatorClient {
  const clientId = env.PLUGGY_CLIENT_ID;
  const clientSecret = env.PLUGGY_CLIENT_SECRET;
  const webhookSecret = env.PLUGGY_WEBHOOK_SECRET;
  const baseUrl = env.PLUGGY_API_BASE_URL;
  const toleranceSeconds = env.OPEN_FINANCE_WEBHOOK_TOLERANCE_SECONDS;
  const isConfigured = Boolean(clientId && clientSecret && webhookSecret);

  function assertConfigured(): void {
    if (!isConfigured || !clientId || !clientSecret) {
      throw new HttpError(
        503,
        OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_PROVIDER_NOT_CONFIGURED,
        'Open Finance provider "pluggy" is not configured',
      );
    }
  }

  async function obtainApiKey(): Promise<string> {
    assertConfigured();
    const res = await fetch(`${baseUrl}/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId, clientSecret }),
      signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new HttpError(
        502,
        'OPEN_FINANCE_UPSTREAM_ERROR',
        `Pluggy authentication failed with HTTP ${res.status}`,
      );
    }
    const data = (await res.json()) as { apiKey?: unknown };
    if (typeof data.apiKey !== 'string' || data.apiKey.length === 0) {
      throw new HttpError(502, 'OPEN_FINANCE_UPSTREAM_ERROR', 'Pluggy returned invalid auth response');
    }
    return data.apiKey;
  }

  return {
    provider: 'pluggy',
    isConfigured,
    isSandbox: false,

    async createConnectSession({ workspaceId, userId, redirectUri, webhookUrl }) {
      const apiKey = await obtainApiKey();
      const body: Record<string, unknown> = {
        options: {
          clientUserId: `${workspaceId}:${userId}`,
          ...(webhookUrl ? { webhookUrl } : {}),
          ...(redirectUri ? { oauthRedirectUri: redirectUri } : {}),
        },
      };
      const res = await fetch(`${baseUrl}/connect_token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-KEY': apiKey,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new HttpError(
          502,
          'OPEN_FINANCE_UPSTREAM_ERROR',
          `Pluggy connect_token creation failed with HTTP ${res.status}`,
        );
      }
      const data = (await res.json()) as { accessToken?: unknown };
      if (typeof data.accessToken !== 'string' || data.accessToken.length === 0) {
        throw new HttpError(
          502,
          'OPEN_FINANCE_UPSTREAM_ERROR',
          'Pluggy returned invalid connect_token payload',
        );
      }

      return {
        connectToken: data.accessToken,
        widgetUrl: `https://connect.pluggy.ai/?connect_token=${encodeURIComponent(data.accessToken)}`,
        externalConsentId: `pluggy_consent_${crypto.randomUUID()}`,
        expiresInSeconds: CONNECT_SESSION_TTL_SECONDS,
      };
    },

    async fetchConnectionSnapshot({ externalItemId, consentDays }) {
      const apiKey = await obtainApiKey();
      const headers = { 'X-API-KEY': apiKey };

      const [itemRes, accountsRes, investmentsRes] = await Promise.all([
        fetch(`${baseUrl}/items/${encodeURIComponent(externalItemId)}`, {
          headers,
          signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
        }),
        fetch(`${baseUrl}/accounts?itemId=${encodeURIComponent(externalItemId)}`, {
          headers,
          signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
        }),
        fetch(`${baseUrl}/investments?itemId=${encodeURIComponent(externalItemId)}`, {
          headers,
          signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
        }),
      ]);

      if (!itemRes.ok || !accountsRes.ok) {
        throw new HttpError(
          502,
          'OPEN_FINANCE_UPSTREAM_ERROR',
          'Failed to fetch Open Finance snapshot from Pluggy',
        );
      }

      const itemData = (await itemRes.json()) as Record<string, unknown>;
      const accountsPayload = (await accountsRes.json()) as { results?: unknown[] };
      const investmentsPayload = investmentsRes.ok
        ? ((await investmentsRes.json()) as { results?: unknown[] })
        : { results: [] };

      const accounts: ExternalBankAccountSnapshot[] = [];
      const transactions: ExternalBankTransactionSnapshot[] = [];

      for (const raw of accountsPayload.results ?? []) {
        if (raw === null || typeof raw !== 'object') {
          continue;
        }
        const row = raw as Record<string, unknown>;
        const extId = readNonEmptyString(row, ['id']);
        if (extId === null) {
          continue;
        }
        const pluggyType = String(row['type'] ?? 'BANK').toUpperCase();
        const pluggySubtype = String(row['subtype'] ?? 'CHECKING_ACCOUNT').toUpperCase();
        const externalType: OpenFinanceExternalAccountType =
          pluggyType === 'CREDIT' || pluggySubtype === 'CREDIT_CARD'
            ? 'CREDIT_CARD'
            : pluggySubtype.includes('SAVING')
              ? 'SAVINGS'
              : 'CHECKING';
        const productName =
          sanitizeOpenFinanceString(String(row['name'] ?? 'Conta Bancária'), 140) ||
          'Conta Bancária';
        const creditData =
          row['creditData'] !== null && typeof row['creditData'] === 'object'
            ? (row['creditData'] as Record<string, unknown>)
            : null;
        const creditLimit =
          creditData && typeof creditData['creditLimit'] === 'number'
            ? Math.max(0, decimalToSafeCents(creditData['creditLimit']))
            : null;

        accounts.push({
          externalAccountId: extId,
          externalType,
          externalSubtype: sanitizeOpenFinanceString(pluggySubtype, 64) || 'OTHER',
          productName,
          mask:
            typeof row['number'] === 'string' && row['number'].trim().length > 0
              ? row['number'].trim().slice(-4)
              : null,
          currency: normalizeCurrency(row['currencyCode']),
          externalBalanceCents: decimalToSafeCents(row['balance']),
          creditLimitCents: creditLimit,
          statementDueDate:
            creditData?.['balanceDueDate'] !== undefined
              ? sanitizeIsoDate(creditData['balanceDueDate'])
              : null,
          yieldRateBps: null,
          liquidityType: externalType === 'CREDIT_CARD' ? 'NONE' : 'DAILY',
        });

        const txRes = await fetch(
          `${baseUrl}/transactions?accountId=${encodeURIComponent(extId)}&pageSize=100`,
          { headers, signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS) },
        );
        if (txRes.ok) {
          const txPayload = (await txRes.json()) as { results?: unknown[] };
          for (const rawTx of txPayload.results ?? []) {
            if (rawTx === null || typeof rawTx !== 'object') {
              continue;
            }
            const tx = rawTx as Record<string, unknown>;
            const txId = readNonEmptyString(tx, ['id']);
            const amountCents = decimalToSafeCents(tx['amount']);
            if (txId === null || amountCents === 0) {
              continue;
            }
            const desc =
              sanitizeOpenFinanceString(String(tx['description'] ?? 'Lançamento'), 200) ||
              'Lançamento';
            const merchant =
              tx['merchant'] !== null && typeof tx['merchant'] === 'object'
                ? readNonEmptyString(tx['merchant'] as Record<string, unknown>, ['name'])
                : null;
            transactions.push({
              externalTxId: txId,
              externalAccountId: extId,
              postedDate: sanitizeIsoDate(tx['date']),
              amountCents,
              currency: normalizeCurrency(tx['currencyCode']),
              description: desc,
              counterparty:
                merchant !== null ? sanitizeOpenFinanceString(merchant, 120) || null : null,
              category:
                typeof tx['category'] === 'string'
                  ? sanitizeOpenFinanceString(tx['category'], 64) || null
                  : null,
              rawStatus:
                String(tx['status'] ?? 'POSTED').toUpperCase() === 'PENDING' ? 'PENDING' : 'POSTED',
            });
          }
        }
      }

      for (const rawInv of investmentsPayload.results ?? []) {
        if (rawInv === null || typeof rawInv !== 'object') {
          continue;
        }
        const inv = rawInv as Record<string, unknown>;
        const invId = readNonEmptyString(inv, ['id']);
        if (invId === null) {
          continue;
        }
        const name =
          sanitizeOpenFinanceString(String(inv['name'] ?? 'Investimento'), 140) || 'Investimento';
        const subtype =
          sanitizeOpenFinanceString(String(inv['subtype'] ?? inv['type'] ?? 'INVESTMENT'), 64) ||
          'INVESTMENT';
        const liquidityType: OpenFinanceLiquidityType =
          inv['dueDate'] === null || inv['dueDate'] === undefined ? 'DAILY' : 'MATURITY';
        const classification = classifyOpenFinanceProduct({
          externalType: 'INVESTMENT',
          externalSubtype: subtype,
          productName: name,
          liquidityType,
        });
        const rateNum = typeof inv['rate'] === 'number' && Number.isFinite(inv['rate']) ? inv['rate'] : null;
        const yieldRateBps =
          rateNum !== null ? Math.min(100_000, Math.max(0, Math.round(rateNum * 100))) : null;

        accounts.push({
          externalAccountId: `inv_${invId}`,
          externalType: classification.isReserveBox ? 'RESERVE_BOX' : 'INVESTMENT',
          externalSubtype: subtype,
          productName: name,
          mask: null,
          currency: normalizeCurrency(inv['currencyCode']),
          externalBalanceCents: decimalToSafeCents(inv['balance']),
          creditLimitCents: null,
          statementDueDate: null,
          yieldRateBps,
          liquidityType,
        });
      }

      const consentExpiresAt =
        typeof itemData['consentExpiresAt'] === 'string' &&
        Number.isFinite(Date.parse(itemData['consentExpiresAt']))
          ? new Date(itemData['consentExpiresAt']).toISOString()
          : computeConsentExpiryIso(consentDays ?? env.OPEN_FINANCE_DEFAULT_CONSENT_DAYS);

      return {
        externalItemId,
        externalConsentId:
          readNonEmptyString(itemData, ['consentId', 'id']) ?? `pluggy_item_${externalItemId}`,
        consentExpiresAt,
        accounts,
        transactions,
      };
    },

    async revokeItem({ externalItemId }) {
      const apiKey = await obtainApiKey();
      const res = await fetch(`${baseUrl}/items/${encodeURIComponent(externalItemId)}`, {
        method: 'DELETE',
        headers: { 'X-API-KEY': apiKey },
        signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
      });
      if (!res.ok && res.status !== 404) {
        throw new HttpError(
          502,
          'OPEN_FINANCE_UPSTREAM_ERROR',
          `Pluggy item revocation failed with HTTP ${res.status}`,
        );
      }
    },

    verifyWebhookSignature({ rawBody, signatureHeader, timestampHeader, nowSeconds }) {
      return verifyOpenFinanceWebhookSignature({
        secret: webhookSecret,
        signatureHeader,
        timestampHeader,
        rawBody,
        toleranceSeconds,
        nowSeconds,
      });
    },

    parseWebhookEvent(payload, rawBody) {
      return parseCanonicalWebhookPayload(payload, rawBody);
    },
  };
}

// ============================================================================
// 2. Belvo Open Finance Brasil REST Adapter
// ============================================================================

export function createBelvoOpenFinanceAdapter(env: Env): OpenFinanceAggregatorClient {
  const secretId = env.BELVO_SECRET_ID;
  const secretPassword = env.BELVO_SECRET_PASSWORD;
  const webhookSecret = env.BELVO_WEBHOOK_SECRET;
  const baseUrl = env.BELVO_API_BASE_URL;
  const toleranceSeconds = env.OPEN_FINANCE_WEBHOOK_TOLERANCE_SECONDS;
  const isConfigured = Boolean(secretId && secretPassword && webhookSecret);

  function buildAuthHeader(): string {
    if (!isConfigured || !secretId || !secretPassword) {
      throw new HttpError(
        503,
        OPEN_FINANCE_ERROR_CODES.OPEN_FINANCE_PROVIDER_NOT_CONFIGURED,
        'Open Finance provider "belvo" is not configured',
      );
    }
    return `Basic ${Buffer.from(`${secretId}:${secretPassword}`, 'utf8').toString('base64')}`;
  }

  return {
    provider: 'belvo',
    isConfigured,
    isSandbox: false,

    async createConnectSession({ workspaceId, userId, institutionCode }) {
      const authHeader = buildAuthHeader();
      const res = await fetch(`${baseUrl}/api/token/`, {
        method: 'POST',
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          id: secretId,
          password: secretPassword,
          scopes: 'read_institutions,write_links,read_links',
          widget: {
            external_id: `${workspaceId}:${userId}`,
            institution: institutionCode,
          },
        }),
        signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new HttpError(
          502,
          'OPEN_FINANCE_UPSTREAM_ERROR',
          `Belvo token creation failed with HTTP ${res.status}`,
        );
      }
      const data = (await res.json()) as { access?: unknown };
      if (typeof data.access !== 'string' || data.access.length === 0) {
        throw new HttpError(502, 'OPEN_FINANCE_UPSTREAM_ERROR', 'Belvo returned invalid token payload');
      }

      return {
        connectToken: data.access,
        widgetUrl: `https://widget.belvo.io/?access_token=${encodeURIComponent(data.access)}`,
        externalConsentId: `belvo_consent_${crypto.randomUUID()}`,
        expiresInSeconds: CONNECT_SESSION_TTL_SECONDS,
      };
    },

    async fetchConnectionSnapshot({ externalItemId, consentDays }) {
      const authHeader = buildAuthHeader();
      const headers = { Authorization: authHeader };

      const [linkRes, accountsRes, txRes] = await Promise.all([
        fetch(`${baseUrl}/api/links/${encodeURIComponent(externalItemId)}/`, {
          headers,
          signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
        }),
        fetch(`${baseUrl}/api/accounts/?link=${encodeURIComponent(externalItemId)}`, {
          headers,
          signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
        }),
        fetch(`${baseUrl}/api/transactions/?link=${encodeURIComponent(externalItemId)}`, {
          headers,
          signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
        }),
      ]);

      if (!linkRes.ok || !accountsRes.ok) {
        throw new HttpError(
          502,
          'OPEN_FINANCE_UPSTREAM_ERROR',
          'Failed to fetch Open Finance snapshot from Belvo',
        );
      }

      const linkData = (await linkRes.json()) as Record<string, unknown>;
      const accountsPayload = (await accountsRes.json()) as { results?: unknown[] };
      const txPayload = txRes.ok
        ? ((await txRes.json()) as { results?: unknown[] })
        : { results: [] };

      const accounts: ExternalBankAccountSnapshot[] = [];
      for (const raw of accountsPayload.results ?? []) {
        if (raw === null || typeof raw !== 'object') {
          continue;
        }
        const row = raw as Record<string, unknown>;
        const extId = readNonEmptyString(row, ['id']);
        if (extId === null) {
          continue;
        }
        const cat = String(row['category'] ?? 'CHECKING_ACCOUNT').toUpperCase();
        const externalType: OpenFinanceExternalAccountType = cat.includes('CREDIT')
          ? 'CREDIT_CARD'
          : cat.includes('SAVING')
            ? 'SAVINGS'
            : cat.includes('INVEST')
              ? 'INVESTMENT'
              : 'CHECKING';
        const balanceObj =
          row['balance'] !== null && typeof row['balance'] === 'object'
            ? (row['balance'] as Record<string, unknown>)
            : null;
        const creditObj =
          row['credit_data'] !== null && typeof row['credit_data'] === 'object'
            ? (row['credit_data'] as Record<string, unknown>)
            : null;
        const productName =
          sanitizeOpenFinanceString(String(row['name'] ?? 'Conta Belvo'), 140) || 'Conta Belvo';
        const classification = classifyOpenFinanceProduct({
          externalType,
          externalSubtype: cat,
          productName,
          liquidityType: externalType === 'CREDIT_CARD' ? 'NONE' : 'DAILY',
        });

        accounts.push({
          externalAccountId: extId,
          externalType: classification.isReserveBox && externalType !== 'CHECKING'
            ? 'RESERVE_BOX'
            : externalType,
          externalSubtype: sanitizeOpenFinanceString(cat, 64) || 'OTHER',
          productName,
          mask:
            typeof row['number'] === 'string' && row['number'].trim().length > 0
              ? row['number'].trim().slice(-4)
              : null,
          currency: normalizeCurrency(row['currency']),
          externalBalanceCents: decimalToSafeCents(
            balanceObj?.['current'] ?? balanceObj?.['available'] ?? 0,
          ),
          creditLimitCents:
            creditObj && typeof creditObj['credit_limit'] === 'number'
              ? Math.max(0, decimalToSafeCents(creditObj['credit_limit']))
              : null,
          statementDueDate:
            creditObj?.['next_payment_date'] !== undefined
              ? sanitizeIsoDate(creditObj['next_payment_date'])
              : null,
          yieldRateBps: null,
          liquidityType: externalType === 'CREDIT_CARD' ? 'NONE' : 'DAILY',
        });
      }

      const transactions: ExternalBankTransactionSnapshot[] = [];
      for (const rawTx of txPayload.results ?? []) {
        if (rawTx === null || typeof rawTx !== 'object') {
          continue;
        }
        const tx = rawTx as Record<string, unknown>;
        const txId = readNonEmptyString(tx, ['id']);
        const acctObj =
          tx['account'] !== null && typeof tx['account'] === 'object'
            ? (tx['account'] as Record<string, unknown>)
            : null;
        const acctId =
          readNonEmptyString(tx, ['account']) ??
          (acctObj !== null ? readNonEmptyString(acctObj, ['id']) : null);
        const absCents = Math.abs(decimalToSafeCents(tx['amount']));
        if (txId === null || acctId === null || absCents === 0) {
          continue;
        }
        const signedCents =
          String(tx['type'] ?? 'OUTFLOW').toUpperCase() === 'INFLOW' ? absCents : -absCents;
        const merchantObj =
          tx['merchant'] !== null && typeof tx['merchant'] === 'object'
            ? (tx['merchant'] as Record<string, unknown>)
            : null;
        const counterparty =
          merchantObj !== null ? readNonEmptyString(merchantObj, ['name']) : null;

        transactions.push({
          externalTxId: txId,
          externalAccountId: acctId,
          postedDate: sanitizeIsoDate(tx['value_date'] ?? tx['accounting_date']),
          amountCents: signedCents,
          currency: normalizeCurrency(tx['currency']),
          description:
            sanitizeOpenFinanceString(String(tx['description'] ?? 'Lançamento Belvo'), 200) ||
            'Lançamento Belvo',
          counterparty:
            counterparty !== null ? sanitizeOpenFinanceString(counterparty, 120) || null : null,
          category:
            typeof tx['category'] === 'string'
              ? sanitizeOpenFinanceString(tx['category'], 64) || null
              : null,
          rawStatus:
            String(tx['status'] ?? 'PROCESSED').toUpperCase() === 'PENDING' ? 'PENDING' : 'POSTED',
        });
      }

      return {
        externalItemId,
        externalConsentId:
          readNonEmptyString(linkData, ['external_id', 'id']) ?? `belvo_link_${externalItemId}`,
        consentExpiresAt: computeConsentExpiryIso(
          consentDays ?? env.OPEN_FINANCE_DEFAULT_CONSENT_DAYS,
        ),
        accounts,
        transactions,
      };
    },

    async revokeItem({ externalItemId }) {
      const authHeader = buildAuthHeader();
      const res = await fetch(`${baseUrl}/api/links/${encodeURIComponent(externalItemId)}/`, {
        method: 'DELETE',
        headers: { Authorization: authHeader },
        signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
      });
      if (!res.ok && res.status !== 404) {
        throw new HttpError(
          502,
          'OPEN_FINANCE_UPSTREAM_ERROR',
          `Belvo link revocation failed with HTTP ${res.status}`,
        );
      }
    },

    verifyWebhookSignature({ rawBody, signatureHeader, timestampHeader, nowSeconds }) {
      return verifyOpenFinanceWebhookSignature({
        secret: webhookSecret,
        signatureHeader,
        timestampHeader,
        rawBody,
        toleranceSeconds,
        nowSeconds,
      });
    },

    parseWebhookEvent(payload, rawBody) {
      return parseCanonicalWebhookPayload(payload, rawBody);
    },
  };
}

// ============================================================================
// 3. Non-Production Sandbox Open Finance Brasil Adapter
// ============================================================================

interface SandboxItemState {
  readonly externalItemId: string;
  readonly institutionCode: string;
  readonly externalConsentId: string;
  readonly accounts: ExternalBankAccountSnapshot[];
  readonly transactions: ExternalBankTransactionSnapshot[];
}

function buildInitialSandboxItemState(
  externalItemId: string,
  institutionCode: string,
): SandboxItemState {
  const code = institutionCode.trim().toLowerCase();
  const institution = findOpenFinanceInstitution(code);
  const instLabel = institution?.name ?? 'Banco Open Finance';
  const d5 = isoDateDaysAgo(5);
  const d3 = isoDateDaysAgo(3);
  const d1 = isoDateDaysAgo(1);
  const acctPrefix = `${externalItemId}`;

  if (code === 'itau') {
    const checkingId = `${acctPrefix}_itau_checking`;
    const cardId = `${acctPrefix}_itau_card`;
    const reserveId = `${acctPrefix}_itau_cofrinho`;
    return {
      externalItemId,
      institutionCode: code,
      externalConsentId: `sbx_consent_${externalItemId}`,
      accounts: [
        {
          externalAccountId: checkingId,
          externalType: 'CHECKING',
          externalSubtype: 'CHECKING_ACCOUNT',
          productName: 'Conta Corrente Itaú Uniclass',
          mask: '4821',
          currency: 'BRL',
          externalBalanceCents: 845_000, // R$ 8.450,00
          creditLimitCents: null,
          statementDueDate: null,
          yieldRateBps: null,
          liquidityType: 'DAILY',
        },
        {
          externalAccountId: cardId,
          externalType: 'CREDIT_CARD',
          externalSubtype: 'CREDIT_CARD',
          productName: 'Cartão Itaú Personnalité Visa Infinite',
          mask: '9014',
          currency: 'BRL',
          externalBalanceCents: -234_500, // R$ 2.345,00 fatura aberta
          creditLimitCents: 1_800_000, // R$ 18.000,00
          statementDueDate: upcomingDueDate(10),
          yieldRateBps: null,
          liquidityType: 'NONE',
        },
        {
          externalAccountId: reserveId,
          externalType: 'RESERVE_BOX',
          externalSubtype: 'CDB_LIQUIDEZ_DIARIA',
          productName: 'Cofrinho CDB Liquidez Diária 100% CDI',
          mask: '0091',
          currency: 'BRL',
          externalBalanceCents: 1_520_000, // R$ 15.200,00
          creditLimitCents: null,
          statementDueDate: null,
          yieldRateBps: 10_000, // 100.00% CDI
          liquidityType: 'DAILY',
        },
      ],
      transactions: [
        {
          externalTxId: `${externalItemId}_tx_itau_01`,
          externalAccountId: checkingId,
          postedDate: d5,
          amountCents: 450_000,
          currency: 'BRL',
          description: 'PIX Recebido — Honorários Consultoria',
          counterparty: 'Studio Horizonte Ltda',
          category: 'Receitas',
          rawStatus: 'POSTED',
        },
        {
          externalTxId: `${externalItemId}_tx_itau_02`,
          externalAccountId: checkingId,
          postedDate: d3,
          amountCents: -42_850,
          currency: 'BRL',
          description: 'Compra Débito Supermercado Pão de Açúcar',
          counterparty: 'Pão de Açúcar',
          category: 'Alimentação',
          rawStatus: 'POSTED',
        },
        {
          externalTxId: `${externalItemId}_tx_itau_03`,
          externalAccountId: reserveId,
          postedDate: d1,
          amountCents: 14_200,
          currency: 'BRL',
          description: 'Rendimento Cofrinho CDB Liquidez Diária',
          counterparty: 'Itaú Unibanco',
          category: 'Investimentos',
          rawStatus: 'POSTED',
        },
      ],
    };
  }

  if (code === 'c6') {
    const checkingId = `${acctPrefix}_c6_checking`;
    const cardId = `${acctPrefix}_c6_card`;
    const reserveId = `${acctPrefix}_c6_cdb`;
    return {
      externalItemId,
      institutionCode: code,
      externalConsentId: `sbx_consent_${externalItemId}`,
      accounts: [
        {
          externalAccountId: checkingId,
          externalType: 'CHECKING',
          externalSubtype: 'CHECKING_ACCOUNT',
          productName: 'Conta Digital C6 Bank',
          mask: '7720',
          currency: 'BRL',
          externalBalanceCents: 412_000, // R$ 4.120,00
          creditLimitCents: null,
          statementDueDate: null,
          yieldRateBps: null,
          liquidityType: 'DAILY',
        },
        {
          externalAccountId: cardId,
          externalType: 'CREDIT_CARD',
          externalSubtype: 'CREDIT_CARD',
          productName: 'Cartão C6 Carbon Mastercard Black',
          mask: '3317',
          currency: 'BRL',
          externalBalanceCents: -189_000,
          creditLimitCents: 1_500_000,
          statementDueDate: upcomingDueDate(22),
          yieldRateBps: null,
          liquidityType: 'NONE',
        },
        {
          externalAccountId: reserveId,
          externalType: 'RESERVE_BOX',
          externalSubtype: 'CDB_LIQUIDEZ_DIARIA',
          productName: 'CDB Liquidez Diária C6 102% CDI',
          mask: '1020',
          currency: 'BRL',
          externalBalanceCents: 980_000, // R$ 9.800,00
          creditLimitCents: null,
          statementDueDate: null,
          yieldRateBps: 10_200, // 102.00% CDI
          liquidityType: 'DAILY',
        },
      ],
      transactions: [
        {
          externalTxId: `${externalItemId}_tx_c6_01`,
          externalAccountId: checkingId,
          postedDate: d5,
          amountCents: 280_000,
          currency: 'BRL',
          description: 'TED Recebida — Dividendos e Reembolso',
          counterparty: 'Corretora Brasil S.A.',
          category: 'Receitas',
          rawStatus: 'POSTED',
        },
        {
          externalTxId: `${externalItemId}_tx_c6_02`,
          externalAccountId: checkingId,
          postedDate: d3,
          amountCents: -18_900,
          currency: 'BRL',
          description: 'Pedágio Tag C6 + Estacionamento',
          counterparty: 'C6 Tag Mobilidade',
          category: 'Transporte',
          rawStatus: 'POSTED',
        },
        {
          externalTxId: `${externalItemId}_tx_c6_03`,
          externalAccountId: reserveId,
          postedDate: d1,
          amountCents: 9_850,
          currency: 'BRL',
          description: 'Rendimento CDB Liquidez Diária C6 102% CDI',
          counterparty: 'C6 Bank',
          category: 'Investimentos',
          rawStatus: 'POSTED',
        },
      ],
    };
  }

  if (code === 'mercado_pago') {
    const checkingId = `${acctPrefix}_mp_checking`;
    const reserveId = `${acctPrefix}_mp_caixinha`;
    return {
      externalItemId,
      institutionCode: code,
      externalConsentId: `sbx_consent_${externalItemId}`,
      accounts: [
        {
          externalAccountId: checkingId,
          externalType: 'CHECKING',
          externalSubtype: 'PAYMENT_ACCOUNT',
          productName: 'Conta Digital Mercado Pago',
          mask: '6102',
          currency: 'BRL',
          externalBalanceCents: 265_000, // R$ 2.650,00
          creditLimitCents: null,
          statementDueDate: null,
          yieldRateBps: 10_000,
          liquidityType: 'DAILY',
        },
        {
          externalAccountId: reserveId,
          externalType: 'RESERVE_BOX',
          externalSubtype: 'CAIXINHA_CDI',
          productName: 'Caixinha Mercado Pago 105% CDI',
          mask: '1050',
          currency: 'BRL',
          externalBalanceCents: 640_000, // R$ 6.400,00
          creditLimitCents: null,
          statementDueDate: null,
          yieldRateBps: 10_500, // 105.00% CDI
          liquidityType: 'DAILY',
        },
      ],
      transactions: [
        {
          externalTxId: `${externalItemId}_tx_mp_01`,
          externalAccountId: checkingId,
          postedDate: d3,
          amountCents: -29_900,
          currency: 'BRL',
          description: 'Assinatura Meli+ & Entrega Expressa',
          counterparty: 'Mercado Livre',
          category: 'Assinaturas',
          rawStatus: 'POSTED',
        },
        {
          externalTxId: `${externalItemId}_tx_mp_02`,
          externalAccountId: reserveId,
          postedDate: d1,
          amountCents: 6_900,
          currency: 'BRL',
          description: 'Rendimento Caixinha Mercado Pago 105% CDI',
          counterparty: 'Mercado Pago',
          category: 'Investimentos',
          rawStatus: 'POSTED',
        },
      ],
    };
  }

  if (code === 'nubank') {
    const checkingId = `${acctPrefix}_nu_checking`;
    const cardId = `${acctPrefix}_nu_card`;
    const reserveId = `${acctPrefix}_nu_caixinha`;
    return {
      externalItemId,
      institutionCode: code,
      externalConsentId: `sbx_consent_${externalItemId}`,
      accounts: [
        {
          externalAccountId: checkingId,
          externalType: 'CHECKING',
          externalSubtype: 'PAYMENT_ACCOUNT',
          productName: 'NuConta',
          mask: '8841',
          currency: 'BRL',
          externalBalanceCents: 390_000,
          creditLimitCents: null,
          statementDueDate: null,
          yieldRateBps: null,
          liquidityType: 'DAILY',
        },
        {
          externalAccountId: cardId,
          externalType: 'CREDIT_CARD',
          externalSubtype: 'CREDIT_CARD',
          productName: 'Cartão Nubank Ultravioleta',
          mask: '4829',
          currency: 'BRL',
          externalBalanceCents: -145_000,
          creditLimitCents: 1_200_000,
          statementDueDate: upcomingDueDate(5),
          yieldRateBps: null,
          liquidityType: 'NONE',
        },
        {
          externalAccountId: reserveId,
          externalType: 'RESERVE_BOX',
          externalSubtype: 'CAIXINHA_RDB',
          productName: 'Caixinha Reserva de Emergência 100% CDI',
          mask: '1000',
          currency: 'BRL',
          externalBalanceCents: 1_150_000,
          creditLimitCents: null,
          statementDueDate: null,
          yieldRateBps: 10_000,
          liquidityType: 'DAILY',
        },
      ],
      transactions: [
        {
          externalTxId: `${externalItemId}_tx_nu_01`,
          externalAccountId: checkingId,
          postedDate: d3,
          amountCents: -15_400,
          currency: 'BRL',
          description: 'PIX Padaria Artesanal',
          counterparty: 'Padaria Central',
          category: 'Alimentação',
          rawStatus: 'POSTED',
        },
        {
          externalTxId: `${externalItemId}_tx_nu_02`,
          externalAccountId: reserveId,
          postedDate: d1,
          amountCents: 11_200,
          currency: 'BRL',
          description: 'Rendimento Caixinha RDB Nubank',
          counterparty: 'Nu Financeira',
          category: 'Investimentos',
          rawStatus: 'POSTED',
        },
      ],
    };
  }

  if (code === 'inter') {
    const checkingId = `${acctPrefix}_inter_checking`;
    const reserveId = `${acctPrefix}_inter_porquinho`;
    return {
      externalItemId,
      institutionCode: code,
      externalConsentId: `sbx_consent_${externalItemId}`,
      accounts: [
        {
          externalAccountId: checkingId,
          externalType: 'CHECKING',
          externalSubtype: 'CHECKING_ACCOUNT',
          productName: 'Conta Digital Inter',
          mask: '5519',
          currency: 'BRL',
          externalBalanceCents: 318_000,
          creditLimitCents: null,
          statementDueDate: null,
          yieldRateBps: null,
          liquidityType: 'DAILY',
        },
        {
          externalAccountId: reserveId,
          externalType: 'RESERVE_BOX',
          externalSubtype: 'PORQUINHO_CDB',
          productName: 'Porquinho CDB Liquidez Diária 100% CDI',
          mask: '1001',
          currency: 'BRL',
          externalBalanceCents: 730_000,
          creditLimitCents: null,
          statementDueDate: null,
          yieldRateBps: 10_000,
          liquidityType: 'DAILY',
        },
      ],
      transactions: [
        {
          externalTxId: `${externalItemId}_tx_inter_01`,
          externalAccountId: checkingId,
          postedDate: d3,
          amountCents: -24_500,
          currency: 'BRL',
          description: 'Boleto Energia Elétrica',
          counterparty: 'Enel Distribuição',
          category: 'Moradia',
          rawStatus: 'POSTED',
        },
        {
          externalTxId: `${externalItemId}_tx_inter_02`,
          externalAccountId: reserveId,
          postedDate: d1,
          amountCents: 7_150,
          currency: 'BRL',
          description: 'Rendimento Porquinho CDB Inter',
          counterparty: 'Banco Inter',
          category: 'Investimentos',
          rawStatus: 'POSTED',
        },
      ],
    };
  }

  // Generic realistic Brazilian institution fixture for btg, bradesco, santander, caixa
  const checkingId = `${acctPrefix}_${code}_checking`;
  const reserveId = `${acctPrefix}_${code}_reserve`;
  return {
    externalItemId,
    institutionCode: code,
    externalConsentId: `sbx_consent_${externalItemId}`,
    accounts: [
      {
        externalAccountId: checkingId,
        externalType: 'CHECKING',
        externalSubtype: 'CHECKING_ACCOUNT',
        productName: `Conta Corrente ${instLabel}`,
        mask: '4100',
        currency: 'BRL',
        externalBalanceCents: 350_000,
        creditLimitCents: null,
        statementDueDate: null,
        yieldRateBps: null,
        liquidityType: 'DAILY',
      },
      {
        externalAccountId: reserveId,
        externalType: 'RESERVE_BOX',
        externalSubtype: 'CDB_LIQUIDEZ_DIARIA',
        productName: institution?.typicalReserveProduct ?? `CDB Liquidez Diária ${instLabel}`,
        mask: '1000',
        currency: 'BRL',
        externalBalanceCents: 520_000,
        creditLimitCents: null,
        statementDueDate: null,
        yieldRateBps: 10_000,
        liquidityType: 'DAILY',
      },
    ],
    transactions: [
      {
        externalTxId: `${externalItemId}_tx_${code}_01`,
        externalAccountId: checkingId,
        postedDate: d3,
        amountCents: -19_500,
        currency: 'BRL',
        description: `Compra Débito ${instLabel}`,
        counterparty: 'Estabelecimento Comercial',
        category: 'Serviços',
        rawStatus: 'POSTED',
      },
      {
        externalTxId: `${externalItemId}_tx_${code}_02`,
        externalAccountId: reserveId,
        postedDate: d1,
        amountCents: 5_100,
        currency: 'BRL',
        description: `Rendimento Reserva ${instLabel}`,
        counterparty: instLabel,
        category: 'Investimentos',
        rawStatus: 'POSTED',
      },
    ],
  };
}

export function createSandboxOpenFinanceAdapter(env: Env): SandboxOpenFinanceAdapter {
  const webhookSecret = env.OPEN_FINANCE_SANDBOX_WEBHOOK_SECRET;
  const toleranceSeconds = env.OPEN_FINANCE_WEBHOOK_TOLERANCE_SECONDS;
  const itemsById = new Map<string, SandboxItemState>();

  function getOrCreateItem(externalItemId: string, institutionCode: string): SandboxItemState {
    const existing = itemsById.get(externalItemId);
    if (existing !== undefined) {
      return existing;
    }
    const created = buildInitialSandboxItemState(externalItemId, institutionCode);
    itemsById.set(externalItemId, created);
    return created;
  }

  return {
    provider: 'sandbox',
    isConfigured: env.NODE_ENV !== 'production' && env.OPEN_FINANCE_SANDBOX_ENABLED,
    isSandbox: true,

    async createConnectSession({ institutionCode }) {
      const code = institutionCode.trim().toLowerCase();
      const sandboxItemId = `sbx_item_${code}_${crypto.randomBytes(6).toString('hex')}`;
      const connectToken = `sbx_tok_${crypto.randomBytes(18).toString('base64url')}`;
      const externalConsentId = `sbx_consent_${crypto.randomBytes(8).toString('hex')}`;

      getOrCreateItem(sandboxItemId, code);

      return {
        connectToken,
        widgetUrl: `https://sandbox.openfinance.qgbank.local/consent?institution=${encodeURIComponent(code)}&token=${encodeURIComponent(connectToken)}`,
        externalConsentId,
        expiresInSeconds: CONNECT_SESSION_TTL_SECONDS,
        sandboxItemId,
      };
    },

    async fetchConnectionSnapshot({ externalItemId, institutionCode, consentDays }) {
      const item = getOrCreateItem(externalItemId, institutionCode);
      return {
        externalItemId: item.externalItemId,
        externalConsentId: item.externalConsentId,
        consentExpiresAt: computeConsentExpiryIso(
          consentDays ?? env.OPEN_FINANCE_DEFAULT_CONSENT_DAYS,
        ),
        accounts: item.accounts.map((a) => ({ ...a })),
        transactions: item.transactions.map((t) => ({ ...t })),
      };
    },

    async revokeItem({ externalItemId }) {
      itemsById.delete(externalItemId);
    },

    verifyWebhookSignature({ rawBody, signatureHeader, timestampHeader, nowSeconds }) {
      return verifyOpenFinanceWebhookSignature({
        secret: webhookSecret,
        signatureHeader,
        timestampHeader,
        rawBody,
        toleranceSeconds,
        nowSeconds,
      });
    },

    parseWebhookEvent(payload, rawBody) {
      return parseCanonicalWebhookPayload(payload, rawBody);
    },

    addSyntheticTransaction(externalItemId: string, tx: ExternalBankTransactionSnapshot): void {
      const existing = itemsById.get(externalItemId);
      if (existing === undefined) {
        const created = buildInitialSandboxItemState(externalItemId, 'itau');
        created.transactions.push({ ...tx });
        itemsById.set(externalItemId, created);
        return;
      }
      existing.transactions.push({ ...tx });
    },

    updateSyntheticBalance(
      externalItemId: string,
      externalAccountId: string,
      newBalanceCents: number,
    ): void {
      const existing = itemsById.get(externalItemId);
      if (existing === undefined) {
        return;
      }
      const idx = existing.accounts.findIndex((a) => a.externalAccountId === externalAccountId);
      if (idx >= 0) {
        const current = existing.accounts[idx]!;
        existing.accounts[idx] = {
          ...current,
          externalBalanceCents: newBalanceCents,
        };
      }
    },

    getWebhookSecret(): string {
      return webhookSecret;
    },
  };
}

/**
 * Builds the default map of Open Finance Brasil aggregators from validated env config.
 * Strictly omits `sandbox` in `NODE_ENV=production` or whenever `OPEN_FINANCE_SANDBOX_ENABLED` is false.
 */
export function createDefaultOpenFinanceProviders(
  env: Env,
): Partial<Record<OpenFinanceProvider, OpenFinanceAggregatorClient>> {
  const providers: Partial<Record<OpenFinanceProvider, OpenFinanceAggregatorClient>> = {
    pluggy: createPluggyOpenFinanceAdapter(env),
    belvo: createBelvoOpenFinanceAdapter(env),
  };

  if (env.NODE_ENV !== 'production' && env.OPEN_FINANCE_SANDBOX_ENABLED) {
    providers.sandbox = createSandboxOpenFinanceAdapter(env);
  }

  return providers;
}
