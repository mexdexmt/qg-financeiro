import fs from 'node:fs';
import path from 'node:path';
import { loadEnv } from '../../src/config/env';
import { DomainMathError } from '../../src/domain/money';
import {
  buildOpenFinanceLedgerEntries,
  classifyOpenFinanceProduct,
  computeConsentHealth,
  computeOpenFinanceTxFingerprint,
  findOpenFinanceInstitution,
  OPEN_FINANCE_INSTITUTIONS,
  sanitizeOpenFinanceString,
  signOpenFinanceWebhookPayload,
  verifyOpenFinanceWebhookSignature,
} from '../../src/domain/open-finance';
import { createDefaultOpenFinanceProviders } from '../../src/security/open-finance-provider';

const VALID_PROD_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://qg_app:S3cur3Pr0dDbP@ss2026!@db.qgbank.internal:5432/qg_financeiro',
  JWT_SECRET: 'ProdJwtSecretKeyWithHighEntropy#9876543210abcdef',
  IAM_ENCRYPTION_KEY: '7a4c9e1f3b5d80246a8c0e2f4b6d80123456789abcdef0123456789abcdef012',
  CORS_ORIGIN: 'https://app.qgbank.com.br',
};

const ALL_44_AUDIT_ACTIONS = [
  // M4..Phase 3C (19)
  'PROFILE_UPDATED',
  'PREFERENCES_UPDATED',
  'PASSWORD_CHANGED',
  'LOGOUT',
  'WORKSPACE_CREATED',
  'WORKSPACE_INVITE_CREATED',
  'WORKSPACE_INVITE_REVOKED',
  'WORKSPACE_INVITE_ACCEPTED',
  'WORKSPACE_MEMBER_UPDATED',
  'WORKSPACE_MEMBER_REVOKED',
  'STATEMENT_IMPORTED',
  'FAMILY_WIZARD_CREATED',
  'LEDGER_METADATA_UPDATED',
  'NOTE_CREATED',
  'NOTE_DELETED',
  'CARD_APPEARANCE_UPDATED',
  'CONTAINMENT_PLAN_UPDATED',
  'CREDIT_EXIT_PLAN_UPDATED',
  'ACCOUNT_UPDATED',
  // Phase 4 / Stage 9 IAM (18)
  'SESSION_CREATED',
  'SESSION_REFRESHED',
  'SESSION_REVOKED',
  'TOKEN_REUSE_DETECTED',
  'NEW_DEVICE_LOGIN_ALERT',
  'STEP_UP_VERIFIED',
  'OAUTH_LINKED',
  'OAUTH_UNLINKED',
  'OAUTH_LOGIN',
  'MFA_TOTP_ENABLED',
  'MFA_TOTP_DISABLED',
  'MFA_CHALLENGE_PASSED',
  'MFA_CHALLENGE_FAILED',
  'MFA_BACKUP_CODE_USED',
  'MFA_EMAIL_CODE_SENT',
  'PASSKEY_REGISTERED',
  'PASSKEY_LOGIN',
  'PASSKEY_REMOVED',
  // Phase 5 / Stage 10 Open Finance Brasil (7)
  'OPEN_FINANCE_CONSENT_STARTED',
  'OPEN_FINANCE_CONNECTED',
  'OPEN_FINANCE_SYNCED',
  'OPEN_FINANCE_MAPPING_UPDATED',
  'OPEN_FINANCE_CONSENT_REVOKED',
  'OPEN_FINANCE_WEBHOOK_PROCESSED',
  'OPEN_FINANCE_WEBHOOK_REJECTED',
] as const;

describe('Phase 5 (Stage 10) Open Finance Brasil — Pure Domain & Security Invariants (INV-1001..INV-1013)', () => {
  describe('INV-1001: Brazilian Institution Catalog & classifyOpenFinanceProduct', () => {
    it('exposes all 9 supported Brazilian Open Finance institutions with case-insensitive lookup', () => {
      expect(OPEN_FINANCE_INSTITUTIONS).toHaveLength(9);
      const codes = OPEN_FINANCE_INSTITUTIONS.map((i) => i.code);
      expect(codes).toEqual([
        'itau',
        'c6',
        'mercado_pago',
        'nubank',
        'inter',
        'btg',
        'bradesco',
        'santander',
        'caixa',
      ]);

      expect(findOpenFinanceInstitution('ITAU')?.name).toBe('Itaú Unibanco');
      expect(findOpenFinanceInstitution('  mercado_pago ')?.name).toBe('Mercado Pago');
      expect(findOpenFinanceInstitution('unknown_bank')).toBeNull();
    });

    it.each([
      {
        label: 'Caixinha Mercado Pago 105% CDI',
        input: {
          externalType: 'RESERVE_BOX' as const,
          externalSubtype: 'CAIXINHA_CDI',
          productName: 'Caixinha Mercado Pago 105% CDI',
          liquidityType: 'DAILY' as const,
          yieldRateBps: 10_500,
        },
        expected: {
          isReserveBox: true,
          recommendedBucketCategory: 'EMERGENCY_RESERVE',
          recommendedPlanHorizon: '1y',
          recommendedAccountSubtype: 'SAVINGS',
        },
      },
      {
        label: 'CDB Liquidez Diária C6 102% CDI (reported as INVESTMENT)',
        input: {
          externalType: 'INVESTMENT' as const,
          externalSubtype: 'CDB_LIQUIDEZ_DIARIA',
          productName: 'CDB Liquidez Diária C6 102% CDI',
          liquidityType: 'DAILY' as const,
          yieldRateBps: 10_200,
        },
        expected: {
          isReserveBox: true,
          recommendedBucketCategory: 'EMERGENCY_RESERVE',
          recommendedPlanHorizon: '1y',
          recommendedAccountSubtype: 'INVESTMENT',
        },
      },
      {
        label: 'Cofrinho Itaú CDB Liquidez Diária 100% CDI',
        input: {
          externalType: 'RESERVE_BOX' as const,
          externalSubtype: 'CDB_LIQUIDEZ_DIARIA',
          productName: 'Cofrinho Itaú CDB Liquidez Diária 100% CDI',
          liquidityType: 'DAILY' as const,
          yieldRateBps: 10_000,
        },
        expected: {
          isReserveBox: true,
          recommendedBucketCategory: 'EMERGENCY_RESERVE',
          recommendedPlanHorizon: '1y',
          recommendedAccountSubtype: 'SAVINGS',
        },
      },
      {
        label: 'Caixinha Nubank Reserva de Emergência',
        input: {
          externalType: 'RESERVE_BOX' as const,
          externalSubtype: 'CAIXINHA_RDB',
          productName: 'Caixinha Nubank Reserva de Emergência 100% CDI',
          liquidityType: 'DAILY' as const,
          yieldRateBps: 10_000,
        },
        expected: {
          isReserveBox: true,
          recommendedBucketCategory: 'EMERGENCY_RESERVE',
          recommendedPlanHorizon: '1y',
          recommendedAccountSubtype: 'SAVINGS',
        },
      },
      {
        label: 'Porquinho Inter CDB Liquidez Diária',
        input: {
          externalType: 'RESERVE_BOX' as const,
          externalSubtype: 'PORQUINHO_CDB',
          productName: 'Porquinho Inter CDB Liquidez Diária 100% CDI',
          liquidityType: 'DAILY' as const,
          yieldRateBps: 10_000,
        },
        expected: {
          isReserveBox: true,
          recommendedBucketCategory: 'EMERGENCY_RESERVE',
          recommendedPlanHorizon: '1y',
          recommendedAccountSubtype: 'SAVINGS',
        },
      },
      {
        label: 'Tesouro Selic 2029 (daily liquidity fixed-income reserve)',
        input: {
          externalType: 'INVESTMENT' as const,
          externalSubtype: 'TREASURY',
          productName: 'Tesouro Selic 2029',
          liquidityType: 'DAILY' as const,
          yieldRateBps: 10_000,
        },
        expected: {
          isReserveBox: true,
          recommendedBucketCategory: 'EMERGENCY_RESERVE',
          recommendedPlanHorizon: '1y',
          recommendedAccountSubtype: 'INVESTMENT',
        },
      },
      {
        label: 'Caixinha Viagem Europa (1y goal reserve)',
        input: {
          externalType: 'RESERVE_BOX' as const,
          externalSubtype: 'CAIXINHA_RDB',
          productName: 'Caixinha Viagem Europa',
          liquidityType: 'DAILY' as const,
          yieldRateBps: 10_000,
        },
        expected: {
          isReserveBox: true,
          recommendedBucketCategory: 'GOALS',
          recommendedPlanHorizon: '1y',
          recommendedAccountSubtype: 'SAVINGS',
        },
      },
      {
        label: 'Cofrinho Entrada Apartamento (5y medium-term goal reserve)',
        input: {
          externalType: 'RESERVE_BOX' as const,
          externalSubtype: 'COFRINHO',
          productName: 'Cofrinho Entrada Apartamento',
          liquidityType: 'DAILY' as const,
          yieldRateBps: 10_100,
        },
        expected: {
          isReserveBox: true,
          recommendedBucketCategory: 'GOALS',
          recommendedPlanHorizon: '5y',
          recommendedAccountSubtype: 'SAVINGS',
        },
      },
      {
        label: 'Poupança Caixa (SAVINGS)',
        input: {
          externalType: 'SAVINGS' as const,
          externalSubtype: 'SAVINGS_ACCOUNT',
          productName: 'Poupança Integrada Caixa',
          liquidityType: 'DAILY' as const,
          yieldRateBps: null,
        },
        expected: {
          isReserveBox: true,
          recommendedBucketCategory: 'EMERGENCY_RESERVE',
          recommendedPlanHorizon: '1y',
          recommendedAccountSubtype: 'SAVINGS',
        },
      },
    ])('classifies Brazilian reserve "$label" accurately', ({ input, expected }) => {
      expect(classifyOpenFinanceProduct(input)).toEqual(expected);
    });

    it.each([
      {
        label: 'Checking account (Conta Corrente Itaú)',
        input: {
          externalType: 'CHECKING' as const,
          externalSubtype: 'CHECKING_ACCOUNT',
          productName: 'Conta Corrente Itaú Uniclass',
          liquidityType: 'DAILY' as const,
          yieldRateBps: null,
        },
        expected: {
          isReserveBox: false,
          recommendedBucketCategory: 'EMERGENCY_RESERVE',
          recommendedPlanHorizon: '1y',
          recommendedAccountSubtype: 'CHECKING',
        },
      },
      {
        label: 'Credit card (Cartão C6 Carbon)',
        input: {
          externalType: 'CREDIT_CARD' as const,
          externalSubtype: 'CREDIT_CARD',
          productName: 'Cartão C6 Carbon Mastercard Black',
          liquidityType: 'NONE' as const,
          yieldRateBps: null,
        },
        expected: {
          isReserveBox: false,
          recommendedBucketCategory: 'GOALS',
          recommendedPlanHorizon: '1y',
          recommendedAccountSubtype: 'CREDIT_CARD',
        },
      },
      {
        label: 'Long-term fixed income (Tesouro IPCA+ 2035)',
        input: {
          externalType: 'INVESTMENT' as const,
          externalSubtype: 'FIXED_INCOME',
          productName: 'Tesouro IPCA+ 2035',
          liquidityType: 'MATURITY' as const,
          yieldRateBps: 650,
        },
        expected: {
          isReserveBox: false,
          recommendedBucketCategory: 'FIXED_INCOME',
          recommendedPlanHorizon: '5y',
          recommendedAccountSubtype: 'INVESTMENT',
        },
      },
      {
        label: 'Maturity-locked CDB Prefixado 2029',
        input: {
          externalType: 'INVESTMENT' as const,
          externalSubtype: 'CDB',
          productName: 'CDB Prefixado 2029',
          liquidityType: 'MATURITY' as const,
          yieldRateBps: 1_250,
        },
        expected: {
          isReserveBox: false,
          recommendedBucketCategory: 'FIXED_INCOME',
          recommendedPlanHorizon: '5y',
          recommendedAccountSubtype: 'INVESTMENT',
        },
      },
      {
        label: 'Long-term variable income (ETF IVVB11)',
        input: {
          externalType: 'INVESTMENT' as const,
          externalSubtype: 'EQUITY',
          productName: 'ETF IVVB11 S&P 500',
          liquidityType: 'NONE' as const,
          yieldRateBps: null,
        },
        expected: {
          isReserveBox: false,
          recommendedBucketCategory: 'VARIABLE_INCOME',
          recommendedPlanHorizon: '10y',
          recommendedAccountSubtype: 'INVESTMENT',
        },
      },
      {
        label: 'Real-estate investment fund (FII HGLG11)',
        input: {
          externalType: 'INVESTMENT' as const,
          externalSubtype: 'REAL_ESTATE_FUND',
          productName: 'FII HGLG11 Logística',
          liquidityType: 'NONE' as const,
          yieldRateBps: null,
        },
        expected: {
          isReserveBox: false,
          recommendedBucketCategory: 'VARIABLE_INCOME',
          recommendedPlanHorizon: '10y',
          recommendedAccountSubtype: 'INVESTMENT',
        },
      },
    ])('classifies non-reserve product "$label" accurately', ({ input, expected }) => {
      expect(classifyOpenFinanceProduct(input)).toEqual(expected);
    });
  });

  describe('INV-1002: computeConsentHealth lifecycle transitions', () => {
    const fixedNow = new Date('2026-06-01T12:00:00.000Z');
    const isoOffsetDays = (days: number): string =>
      new Date(fixedNow.getTime() + days * 86_400_000).toISOString();

    it('returns HEALTHY when CONNECTED with > 30 days until expiry (or null expiry)', () => {
      expect(computeConsentHealth('CONNECTED', isoOffsetDays(31), fixedNow)).toEqual({
        health: 'HEALTHY',
        daysUntilExpiry: 31,
        needsAction: false,
      });
      expect(computeConsentHealth('CONNECTED', isoOffsetDays(180), fixedNow)).toEqual({
        health: 'HEALTHY',
        daysUntilExpiry: 180,
        needsAction: false,
      });
      expect(computeConsentHealth('CONNECTED', null, fixedNow)).toEqual({
        health: 'HEALTHY',
        daysUntilExpiry: null,
        needsAction: false,
      });
    });

    it('returns EXPIRING_SOON when <= 30 days remain or status is EXPIRING_SOON', () => {
      expect(computeConsentHealth('CONNECTED', isoOffsetDays(30), fixedNow)).toEqual({
        health: 'EXPIRING_SOON',
        daysUntilExpiry: 30,
        needsAction: true,
      });
      expect(computeConsentHealth('CONNECTED', isoOffsetDays(7), fixedNow)).toEqual({
        health: 'EXPIRING_SOON',
        daysUntilExpiry: 7,
        needsAction: true,
      });
      expect(computeConsentHealth('CONNECTED', isoOffsetDays(0.1), fixedNow)).toEqual({
        health: 'EXPIRING_SOON',
        daysUntilExpiry: 1,
        needsAction: true,
      });
      expect(computeConsentHealth('EXPIRING_SOON', isoOffsetDays(90), fixedNow)).toEqual({
        health: 'EXPIRING_SOON',
        daysUntilExpiry: 90,
        needsAction: true,
      });
      expect(computeConsentHealth('EXPIRING_SOON', null, fixedNow)).toEqual({
        health: 'EXPIRING_SOON',
        daysUntilExpiry: 30,
        needsAction: true,
      });
    });

    it('returns EXPIRED when expiry <= 0 days, status is EXPIRED, or timestamp is invalid', () => {
      expect(computeConsentHealth('CONNECTED', isoOffsetDays(0), fixedNow)).toEqual({
        health: 'EXPIRED',
        daysUntilExpiry: 0,
        needsAction: true,
      });
      expect(computeConsentHealth('CONNECTED', isoOffsetDays(-14), fixedNow)).toEqual({
        health: 'EXPIRED',
        daysUntilExpiry: 0,
        needsAction: true,
      });
      expect(computeConsentHealth('EXPIRED', isoOffsetDays(60), fixedNow)).toEqual({
        health: 'EXPIRED',
        daysUntilExpiry: 0,
        needsAction: true,
      });
      expect(computeConsentHealth('CONNECTED', 'not-a-valid-date', fixedNow)).toEqual({
        health: 'EXPIRED',
        daysUntilExpiry: 0,
        needsAction: true,
      });
    });

    it('returns REQUIRES_REAUTH for REQUIRES_REAUTH and ERROR statuses', () => {
      expect(computeConsentHealth('REQUIRES_REAUTH', isoOffsetDays(90), fixedNow)).toEqual({
        health: 'REQUIRES_REAUTH',
        daysUntilExpiry: 90,
        needsAction: true,
      });
      expect(computeConsentHealth('ERROR', null, fixedNow)).toEqual({
        health: 'REQUIRES_REAUTH',
        daysUntilExpiry: 0,
        needsAction: true,
      });
    });

    it('returns PENDING for PENDING_CONSENT status', () => {
      expect(computeConsentHealth('PENDING_CONSENT', null, fixedNow)).toEqual({
        health: 'PENDING',
        daysUntilExpiry: null,
        needsAction: true,
      });
      expect(computeConsentHealth('PENDING_CONSENT', isoOffsetDays(180), fixedNow)).toEqual({
        health: 'PENDING',
        daysUntilExpiry: 180,
        needsAction: true,
      });
    });

    it('returns REVOKED with daysUntilExpiry=0 and needsAction=false regardless of consentExpiresAt', () => {
      expect(computeConsentHealth('REVOKED', isoOffsetDays(200), fixedNow)).toEqual({
        health: 'REVOKED',
        daysUntilExpiry: 0,
        needsAction: false,
      });
      expect(computeConsentHealth('REVOKED', null, fixedNow)).toEqual({
        health: 'REVOKED',
        daysUntilExpiry: 0,
        needsAction: false,
      });
    });
  });

  describe('INV-1003: Signed Webhook HMAC-SHA256 & Replay-Window Verification', () => {
    const secret = 'open-finance-webhook-secret-test-key-2026';
    const nowSeconds = 1_780_000_000;
    const rawBody = JSON.stringify({
      event_id: 'evt_inv1003_01',
      event_type: 'TRANSACTIONS_CREATED',
      item_id: 'sbx_item_itau_01',
    });

    it('signs with canonical sha256=<64-hex> and verifies both prefixed and raw hex signatures', () => {
      const signature = signOpenFinanceWebhookPayload({
        secret,
        timestampSeconds: nowSeconds,
        rawBody,
      });
      expect(signature).toMatch(/^sha256=[0-9a-f]{64}$/);

      // Canonical sha256= prefix with string body
      expect(
        verifyOpenFinanceWebhookSignature({
          secret,
          signatureHeader: signature,
          timestampHeader: String(nowSeconds),
          rawBody,
          nowSeconds,
        }),
      ).toEqual({ valid: true });

      // Canonical sha256= prefix with exact Buffer body
      expect(
        verifyOpenFinanceWebhookSignature({
          secret,
          signatureHeader: signature,
          timestampHeader: String(nowSeconds),
          rawBody: Buffer.from(rawBody, 'utf8'),
          nowSeconds,
        }),
      ).toEqual({ valid: true });

      // Raw 64-hex without prefix (and uppercase hex accepted safely)
      const rawHex = signature.slice('sha256='.length);
      expect(
        verifyOpenFinanceWebhookSignature({
          secret,
          signatureHeader: rawHex.toUpperCase(),
          timestampHeader: String(nowSeconds),
          rawBody,
          nowSeconds,
        }),
      ).toEqual({ valid: true });
    });

    it('rejects tampered raw body (including 1-byte whitespace change) and wrong secret', () => {
      const signature = signOpenFinanceWebhookPayload({
        secret,
        timestampSeconds: nowSeconds,
        rawBody,
      });

      expect(
        verifyOpenFinanceWebhookSignature({
          secret,
          signatureHeader: signature,
          timestampHeader: String(nowSeconds),
          rawBody: `${rawBody} `,
          nowSeconds,
        }),
      ).toEqual({ valid: false, reason: 'invalid_signature' });

      expect(
        verifyOpenFinanceWebhookSignature({
          secret,
          signatureHeader: signature,
          timestampHeader: String(nowSeconds),
          rawBody: rawBody.replace('evt_inv1003_01', 'evt_inv1003_99'),
          nowSeconds,
        }),
      ).toEqual({ valid: false, reason: 'invalid_signature' });

      expect(
        verifyOpenFinanceWebhookSignature({
          secret: 'wrong-webhook-secret-key',
          signatureHeader: signature,
          timestampHeader: String(nowSeconds),
          rawBody,
          nowSeconds,
        }),
      ).toEqual({ valid: false, reason: 'invalid_signature' });
    });

    it('rejects missing secret, missing headers, and malformed signature formats', () => {
      const signature = signOpenFinanceWebhookPayload({
        secret,
        timestampSeconds: nowSeconds,
        rawBody,
      });

      expect(
        verifyOpenFinanceWebhookSignature({
          secret: undefined,
          signatureHeader: signature,
          timestampHeader: String(nowSeconds),
          rawBody,
          nowSeconds,
        }),
      ).toEqual({ valid: false, reason: 'missing_secret' });

      expect(
        verifyOpenFinanceWebhookSignature({
          secret: '   ',
          signatureHeader: signature,
          timestampHeader: String(nowSeconds),
          rawBody,
          nowSeconds,
        }),
      ).toEqual({ valid: false, reason: 'missing_secret' });

      expect(
        verifyOpenFinanceWebhookSignature({
          secret,
          signatureHeader: undefined,
          timestampHeader: String(nowSeconds),
          rawBody,
          nowSeconds,
        }),
      ).toEqual({ valid: false, reason: 'missing_signature' });

      expect(
        verifyOpenFinanceWebhookSignature({
          secret,
          signatureHeader: signature,
          timestampHeader: undefined,
          rawBody,
          nowSeconds,
        }),
      ).toEqual({ valid: false, reason: 'missing_signature' });

      expect(
        verifyOpenFinanceWebhookSignature({
          secret,
          signatureHeader: 'sha256=not-a-hex-digest',
          timestampHeader: String(nowSeconds),
          rawBody,
          nowSeconds,
        }),
      ).toEqual({ valid: false, reason: 'invalid_signature' });
    });

    it('enforces replay tolerance boundaries (accepts ±300s, rejects stale >300s & future >300s)', () => {
      for (const delta of [-300, 0, 300]) {
        const ts = nowSeconds + delta;
        const sig = signOpenFinanceWebhookPayload({ secret, timestampSeconds: ts, rawBody });
        expect(
          verifyOpenFinanceWebhookSignature({
            secret,
            signatureHeader: sig,
            timestampHeader: String(ts),
            rawBody,
            toleranceSeconds: 300,
            nowSeconds,
          }),
        ).toEqual({ valid: true });
      }

      for (const delta of [-301, -3_600, 301, 3_600]) {
        const ts = nowSeconds + delta;
        const sig = signOpenFinanceWebhookPayload({ secret, timestampSeconds: ts, rawBody });
        expect(
          verifyOpenFinanceWebhookSignature({
            secret,
            signatureHeader: sig,
            timestampHeader: String(ts),
            rawBody,
            toleranceSeconds: 300,
            nowSeconds,
          }),
        ).toEqual({ valid: false, reason: 'expired_timestamp' });
      }

      expect(
        verifyOpenFinanceWebhookSignature({
          secret,
          signatureHeader: signOpenFinanceWebhookPayload({
            secret,
            timestampSeconds: nowSeconds,
            rawBody,
          }),
          timestampHeader: 'not-a-timestamp',
          rawBody,
          nowSeconds,
        }),
      ).toEqual({ valid: false, reason: 'expired_timestamp' });
    });
  });

  describe('INV-1004: Fail-Closed Open Finance Environment Validation (loadEnv)', () => {
    it('disables sandbox by default in production and omits sandbox adapter', () => {
      const env = loadEnv(VALID_PROD_ENV);
      expect(env.OPEN_FINANCE_SANDBOX_ENABLED).toBe(false);
      expect(env.OPEN_FINANCE_SANDBOX_WEBHOOK_SECRET).toBe('');
      expect(env.OPEN_FINANCE_DEFAULT_CONSENT_DAYS).toBe(365);
      expect(env.OPEN_FINANCE_WEBHOOK_TOLERANCE_SECONDS).toBe(300);

      const providers = createDefaultOpenFinanceProviders(env);
      expect(providers.sandbox).toBeUndefined();
      expect(providers.pluggy?.isConfigured).toBe(false);
      expect(providers.belvo?.isConfigured).toBe(false);
    });

    it('fails closed when NODE_ENV=production and OPEN_FINANCE_SANDBOX_ENABLED=true', () => {
      expect(() =>
        loadEnv({
          ...VALID_PROD_ENV,
          OPEN_FINANCE_SANDBOX_ENABLED: 'true',
        }),
      ).toThrow(/OPEN_FINANCE_SANDBOX_ENABLED/i);
    });

    it('rejects partial Pluggy credentials and accepts complete Pluggy credentials', () => {
      expect(() =>
        loadEnv({
          ...VALID_PROD_ENV,
          PLUGGY_CLIENT_ID: 'pluggy-client-id',
        }),
      ).toThrow(/PLUGGY_CLIENT_SECRET/i);

      expect(() =>
        loadEnv({
          ...VALID_PROD_ENV,
          PLUGGY_CLIENT_ID: 'pluggy-client-id',
          PLUGGY_CLIENT_SECRET: 'pluggy-client-secret',
        }),
      ).toThrow(/PLUGGY_WEBHOOK_SECRET/i);

      expect(() =>
        loadEnv({
          ...VALID_PROD_ENV,
          PLUGGY_WEBHOOK_SECRET: 'pluggy-webhook-secret',
        }),
      ).toThrow(/PLUGGY_CLIENT_ID/i);

      const okEnv = loadEnv({
        ...VALID_PROD_ENV,
        PLUGGY_CLIENT_ID: 'pluggy-client-id',
        PLUGGY_CLIENT_SECRET: 'pluggy-client-secret',
        PLUGGY_WEBHOOK_SECRET: 'pluggy-webhook-secret',
        PLUGGY_API_BASE_URL: 'https://api.pluggy.ai/',
      });
      expect(okEnv.PLUGGY_API_BASE_URL).toBe('https://api.pluggy.ai');
      expect(createDefaultOpenFinanceProviders(okEnv).pluggy?.isConfigured).toBe(true);
    });

    it('rejects partial Belvo credentials and accepts complete Belvo credentials', () => {
      expect(() =>
        loadEnv({
          ...VALID_PROD_ENV,
          BELVO_SECRET_ID: 'belvo-secret-id',
        }),
      ).toThrow(/BELVO_SECRET_PASSWORD/i);

      expect(() =>
        loadEnv({
          ...VALID_PROD_ENV,
          BELVO_SECRET_ID: 'belvo-secret-id',
          BELVO_SECRET_PASSWORD: 'belvo-secret-password',
        }),
      ).toThrow(/BELVO_WEBHOOK_SECRET/i);

      expect(() =>
        loadEnv({
          ...VALID_PROD_ENV,
          BELVO_WEBHOOK_SECRET: 'belvo-webhook-secret',
        }),
      ).toThrow(/BELVO_SECRET_ID/i);

      const okEnv = loadEnv({
        ...VALID_PROD_ENV,
        BELVO_SECRET_ID: 'belvo-secret-id',
        BELVO_SECRET_PASSWORD: 'belvo-secret-password',
        BELVO_WEBHOOK_SECRET: 'belvo-webhook-secret',
        BELVO_API_BASE_URL: 'https://api.belvo.com/',
      });
      expect(okEnv.BELVO_API_BASE_URL).toBe('https://api.belvo.com');
      expect(createDefaultOpenFinanceProviders(okEnv).belvo?.isConfigured).toBe(true);
    });

    it('rejects non-HTTPS Pluggy and Belvo API base URLs in production', () => {
      expect(() =>
        loadEnv({
          ...VALID_PROD_ENV,
          PLUGGY_API_BASE_URL: 'http://api.pluggy.ai',
        }),
      ).toThrow(/PLUGGY_API_BASE_URL/i);

      expect(() =>
        loadEnv({
          ...VALID_PROD_ENV,
          BELVO_API_BASE_URL: 'http://api.belvo.com',
        }),
      ).toThrow(/BELVO_API_BASE_URL/i);

      // Local HTTP endpoints remain allowed in non-production tests
      const devEnv = loadEnv({
        NODE_ENV: 'test',
        PLUGGY_API_BASE_URL: 'http://127.0.0.1:4100',
        BELVO_API_BASE_URL: 'http://127.0.0.1:4200',
      });
      expect(devEnv.PLUGGY_API_BASE_URL).toBe('http://127.0.0.1:4100');
      expect(devEnv.BELVO_API_BASE_URL).toBe('http://127.0.0.1:4200');
    });

    it('rejects out-of-range consent days and webhook tolerance bounds', () => {
      expect(() =>
        loadEnv({ NODE_ENV: 'test', OPEN_FINANCE_DEFAULT_CONSENT_DAYS: '15' }),
      ).toThrow();
      expect(() =>
        loadEnv({ NODE_ENV: 'test', OPEN_FINANCE_DEFAULT_CONSENT_DAYS: '400' }),
      ).toThrow();
      expect(() =>
        loadEnv({ NODE_ENV: 'test', OPEN_FINANCE_WEBHOOK_TOLERANCE_SECONDS: '10' }),
      ).toThrow();
      expect(() =>
        loadEnv({ NODE_ENV: 'test', OPEN_FINANCE_WEBHOOK_TOLERANCE_SECONDS: '1200' }),
      ).toThrow();
    });
  });

  describe('INV-1005 & INV-1013: Migration 011 Static Contract & Build Exclusion Assertions', () => {
    const repoRoot = path.resolve(__dirname, '../..');
    const migrationSql = fs.readFileSync(
      path.join(repoRoot, 'db/migrations/011_phase5_open_finance.sql'),
      'utf8',
    );

    it('creates all 4 Open Finance tables & indexes idempotently with IF NOT EXISTS', () => {
      for (const table of [
        'public.open_finance_connections',
        'public.open_finance_linked_accounts',
        'public.open_finance_sync_events',
        'public.open_finance_external_transactions',
      ]) {
        expect(migrationSql).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
      }

      expect(migrationSql).toContain(
        'CREATE UNIQUE INDEX IF NOT EXISTS uq_open_finance_connections_provider_item_active',
      );
      expect(migrationSql).toContain(
        'CREATE UNIQUE INDEX IF NOT EXISTS uq_of_linked_accounts_conn_ext_active',
      );
      expect(migrationSql).toContain(
        'CREATE INDEX IF NOT EXISTS idx_open_finance_connections_workspace_status',
      );
      expect(migrationSql).toContain(
        'CREATE INDEX IF NOT EXISTS idx_of_sync_events_workspace_received',
      );
      expect(migrationSql).toContain(
        'CREATE INDEX IF NOT EXISTS idx_of_ext_tx_workspace_date',
      );
    });

    it('adds uq_financial_notes_id_workspace idempotently for tenant-safe plan-note FKs', () => {
      expect(migrationSql).toContain("conname = 'uq_financial_notes_id_workspace'");
      expect(migrationSql).toContain(
        'ADD CONSTRAINT uq_financial_notes_id_workspace UNIQUE (id, workspace_id)',
      );
    });

    it('extends chk_security_audit_logs_action with all 44 canonical audit actions', () => {
      expect(ALL_44_AUDIT_ACTIONS).toHaveLength(44);
      const checkMatch = /ADD CONSTRAINT chk_security_audit_logs_action\s+CHECK\s*\(\s*action IN \(([\s\S]*?)\)\s*\)/m.exec(
        migrationSql,
      );
      expect(checkMatch).not.toBeNull();
      const actionBlock = checkMatch?.[1] ?? '';
      const extractedActions = [...actionBlock.matchAll(/'([A-Z0-9_]+)'/g)].map((m) => m[1]);

      expect(extractedActions).toHaveLength(44);
      expect(new Set(extractedActions).size).toBe(44);
      expect([...extractedActions].sort()).toEqual([...ALL_44_AUDIT_ACTIONS].sort());
    });

    it('grants ONLY SELECT, INSERT, UPDATE to qg_app with ZERO DELETE/TRUNCATE/ALL grants', () => {
      const grantStatements = [...migrationSql.matchAll(/\bGRANT\b[^;]+;/gi)].map((m) => m[0]);
      expect(grantStatements).toHaveLength(1);

      const grantStmt = grantStatements[0]!;
      expect(grantStmt).toMatch(/GRANT\s+SELECT,\s*INSERT,\s*UPDATE\s+ON\s+TABLE/i);
      expect(grantStmt).toContain('public.open_finance_connections');
      expect(grantStmt).toContain('public.open_finance_linked_accounts');
      expect(grantStmt).toContain('public.open_finance_sync_events');
      expect(grantStmt).toContain('public.open_finance_external_transactions');
      expect(grantStmt).toMatch(/TO\s+qg_app\s*;/i);

      for (const stmt of grantStatements) {
        expect(stmt).not.toMatch(/\bDELETE\b/i);
        expect(stmt).not.toMatch(/\bTRUNCATE\b/i);
        expect(stmt).not.toMatch(/\bGRANT\s+ALL\b/i);
      }
    });

    it('excludes in-memory-m9-open-finance-repository from production build & CI guard (INV-1013)', () => {
      const tsconfigBuild = JSON.parse(
        fs.readFileSync(path.join(repoRoot, 'tsconfig.build.json'), 'utf8'),
      ) as { exclude?: string[] };
      expect(tsconfigBuild.exclude).toContain(
        'src/repositories/in-memory-m9-open-finance-repository.ts',
      );

      const ciWorkflow = fs.readFileSync(
        path.join(repoRoot, '.github/workflows/ci.yml'),
        'utf8',
      );
      expect(ciWorkflow).toContain(
        'test ! -f dist/repositories/in-memory-m9-open-finance-repository.js',
      );
    });
  });

  describe('INV-1007 & INV-1008: Deterministic Fingerprints, Double-Entry Conservation & CWE-1236 Hygiene', () => {
    it('computes deterministic 64-hex SHA-256 transaction fingerprints sensitive to every field', () => {
      const base = {
        linkedAccountId: '11111111-1111-4111-8111-111111111111',
        externalTxId: 'tx_itau_001',
        postedDate: '2026-06-01',
        amountCents: -42_850,
        currency: 'BRL',
      };

      const fp1 = computeOpenFinanceTxFingerprint(base);
      const fp2 = computeOpenFinanceTxFingerprint({
        ...base,
        linkedAccountId: ` ${base.linkedAccountId} `,
        externalTxId: ` ${base.externalTxId} `,
        currency: 'brl',
      });

      expect(fp1).toMatch(/^[0-9a-f]{64}$/);
      expect(fp1).toBe(fp2);

      // Mutating any canonical component produces a distinct digest
      expect(
        computeOpenFinanceTxFingerprint({ ...base, externalTxId: 'tx_itau_002' }),
      ).not.toBe(fp1);
      expect(
        computeOpenFinanceTxFingerprint({ ...base, postedDate: '2026-06-02' }),
      ).not.toBe(fp1);
      expect(
        computeOpenFinanceTxFingerprint({ ...base, amountCents: -42_851 }),
      ).not.toBe(fp1);
      expect(
        computeOpenFinanceTxFingerprint({ ...base, currency: 'USD' }),
      ).not.toBe(fp1);
      expect(
        computeOpenFinanceTxFingerprint({
          ...base,
          linkedAccountId: '22222222-2222-4222-8222-222222222222',
        }),
      ).not.toBe(fp1);
    });

    it('builds zero-sum balanced double-entry legs for inflows and outflows', () => {
      const assetId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const incomeId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const expenseId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

      const inflow = buildOpenFinanceLedgerEntries({
        linkedAssetAccountId: assetId,
        incomeCounterAccountId: incomeId,
        expenseCounterAccountId: expenseId,
        amountCents: 450_000,
        description: 'PIX Recebido — Consultoria',
        counterparty: 'Studio Horizonte Ltda',
      });

      expect(inflow.entries).toEqual([
        { accountId: assetId, amountCents: 450_000, memo: 'PIX Recebido — Consultoria' },
        { accountId: incomeId, amountCents: -450_000, memo: 'PIX Recebido — Consultoria' },
      ]);
      expect(inflow.entries.reduce((sum, e) => sum + e.amountCents, 0)).toBe(0);

      const outflow = buildOpenFinanceLedgerEntries({
        linkedAssetAccountId: assetId,
        incomeCounterAccountId: incomeId,
        expenseCounterAccountId: expenseId,
        amountCents: -42_850,
        description: 'Supermercado Pão de Açúcar',
        counterparty: 'Pão de Açúcar',
      });

      expect(outflow.entries).toEqual([
        { accountId: expenseId, amountCents: 42_850, memo: 'Supermercado Pão de Açúcar' },
        { accountId: assetId, amountCents: -42_850, memo: 'Supermercado Pão de Açúcar' },
      ]);
      expect(outflow.entries.reduce((sum, e) => sum + e.amountCents, 0)).toBe(0);
    });

    it('rejects zero-amount and non-integer amounts with DomainMathError', () => {
      const base = {
        linkedAssetAccountId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        incomeCounterAccountId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        expenseCounterAccountId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        description: 'Invalid entry',
      };

      expect(() =>
        buildOpenFinanceLedgerEntries({ ...base, amountCents: 0 }),
      ).toThrow(DomainMathError);

      expect(() =>
        buildOpenFinanceLedgerEntries({ ...base, amountCents: 123.45 }),
      ).toThrow(DomainMathError);
    });

    it('neutralizes CWE-1236 formula-injection payloads on descriptions and counterparties', () => {
      const vectors = [
        "=CMD|' /C calc'!A0",
        '+1+1 PIX',
        '-SUM(A1:A9) Estorno',
        '@HYPERLINK("https://evil.invalid","Click")',
        '\t=1+1 TabAttack',
        '\uFEFF=CMD|calc',
        '\u200B+=@UnicodeBypass',
      ];

      for (const raw of vectors) {
        const sanitized = sanitizeOpenFinanceString(raw, 200);
        expect(sanitized.length).toBeGreaterThan(0);
        expect(/^[=+\-@\t\r\s\p{Z}]/u.test(sanitized)).toBe(false);
        expect(/[\p{Cf}\p{Cc}]/u.test(sanitized)).toBe(false);
      }

      const built = buildOpenFinanceLedgerEntries({
        linkedAssetAccountId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        incomeCounterAccountId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        expenseCounterAccountId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        amountCents: -9_900,
        description: "=CMD|' /C calc'!A0 Compra",
        counterparty: '+\uFEFF@SUM(1,2) Loja',
      });

      expect(built.description).toBe("CMD|' /C calc'!A0 Compra");
      expect(built.counterparty).toBe('SUM(1,2) Loja');
      expect(built.entries.every((e) => !/^[=+\-@]/.test(e.memo))).toBe(true);

      // Pure trigger-only description falls back safely; trigger-only counterparty becomes null
      const fallback = buildOpenFinanceLedgerEntries({
        linkedAssetAccountId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        incomeCounterAccountId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        expenseCounterAccountId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        amountCents: 1_500,
        description: '===+-@',
        counterparty: '===+@',
      });
      expect(fallback.description).toBe('Open Finance entry');
      expect(fallback.counterparty).toBeNull();
    });
  });
});
