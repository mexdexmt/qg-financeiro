import crypto from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../db/pool';
import type { BillingYearMonth } from '../domain/billing-cycle';
import {
  buildCashFlowSankey,
  type CashFlowSankeyFlowInput,
} from '../domain/cashflow-sankey';
import { deriveTransactionDirection } from '../domain/notes-facets';
import {
  computeConsentHealth,
  type OpenFinanceConnectionStatus,
} from '../domain/open-finance';
import {
  computePaydaySortAllocation,
  DEFAULT_PAYDAY_MIN_AMOUNT_CENTS,
  detectPaydayCandidates,
  PAYDAY_SORTER_ERROR_CODES,
  PaydaySorterError,
  type PaydayInflowInput,
  type PaydaySortBucketInput,
  type PaydaySuggestionStatus,
} from '../domain/payday-sorter';
import {
  computeAnnualizedSubscriptionCents,
  computeCategoryRolloverBudgets,
  computeMonthlyEquivalentSubscriptionCents,
  computePortfolioProfitability,
  computeProactiveAlerts,
  computeSafeToSpend,
  DEFAULT_BENCHMARK_SERIES,
  detectRecurringSubscriptions,
  type BenchmarkIndexCode,
  type CategoryBudgetConfigInput,
  type EvaluatedCategoryBudget,
  type MonthlyCategorySpendInput,
  type MonthlyPortfolioSeriesInput,
  type RecurringOutflowInput,
  type SubscriptionCadence,
  type SubscriptionStatus,
} from '../domain/profitability-and-subscriptions';
import {
  detectInternalTransferCandidates,
  evaluateTransactionRules,
  RECONCILIATION_ERROR_CODES,
  sanitizeMetadataString,
  type AssetLedgerFlowInput,
  type EvaluableTransactionRule,
  type InternalTransferStatus,
  type RuleDirectionFilter,
  type RuleMatchField,
  type RuleMatchOperator,
} from '../domain/reconciliation-and-rules';
import { HttpError } from '../http/errors';
import type {
  ApplyPaydaySuggestionInput,
  ApplyPaydaySuggestionResult,
  ApplyTransactionRulesInput,
  ApplyTransactionRulesResult,
  CashFlowSankeyWorkspaceResult,
  ConfirmTransferInput,
  CreateTransactionRuleInput,
  DeleteTransactionRuleInput,
  DetectedSubscriptionRecord,
  DismissPaydaySuggestionInput,
  GetCashFlowSankeyInput,
  GetReconciliationOverviewInput,
  InternalTransferItemRecord,
  ListCategoryBudgetsInput,
  ListCategoryBudgetsResult,
  ListPaydaySuggestionsInput,
  ListPaydaySuggestionsResult,
  ListRulesInput,
  ListSubscriptionsInput,
  ListSubscriptionsResult,
  ListTransfersInput,
  ListTransfersResult,
  PaydayAllocationLineRecord,
  PaydayRuleRecord,
  PaydaySuggestionRecord,
  ReconciliationOverviewResult,
  ReconciliationRepository,
  TransactionRuleRecord,
  UpdateSubscriptionInput,
  UpdateTransactionRuleInput,
  UpsertCategoryBudgetInput,
  UpsertPaydayRuleInput,
} from './m10-reconciliation-types';
import { computeBucketSplitRequestHash, type BucketRepository } from './m3-types';
import type { Phase3bRepositories } from './m7-types';
import {
  computeTransactionRequestHash,
  parseSafeBigIntCents,
  type AccountSubtype,
  type AccountType,
  type Visibility,
  type WorkspaceRole,
  type WorkspaceType,
} from './types';

function toIsoTimestamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toNullableIsoTimestamp(value: Date | string | null): string | null {
  return value === null ? null : toIsoTimestamp(value);
}

function deterministicUuidFromKey(seed: string): string {
  const hash = crypto.createHash('sha256').update(seed, 'utf8').digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function currentUtcYearMonth(now: Date = new Date()): string {
  return now.toISOString().slice(0, 7);
}

function currentUtcIsoDate(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function buildTrailingMonths(endMonth: string, count: number): string[] {
  const endYear = Number(endMonth.slice(0, 4));
  const endMon = Number(endMonth.slice(5, 7));
  const endIdx = endYear * 12 + (endMon - 1);
  const startIdx = endIdx - count + 1;
  const result: string[] = [];
  for (let idx = startIdx; idx <= endIdx; idx += 1) {
    const y = Math.floor(idx / 12);
    const m = (idx % 12) + 1;
    result.push(`${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`);
  }
  return result;
}

function lastDayOfYearMonth(ym: string): string {
  const y = Number(ym.slice(0, 4));
  const m = Number(ym.slice(5, 7));
  const d = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${ym}-${String(d).padStart(2, '0')}`;
}

function parseEpochDay(isoDate: string): number {
  const y = Number(isoDate.slice(0, 4));
  const m = Number(isoDate.slice(5, 7));
  const d = Number(isoDate.slice(8, 10));
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
}

function computeTransferPairConfidence(
  outDate: string,
  inDate: string,
  outDesc: string,
  inDesc: string,
): number {
  const dayDiff = Math.abs(parseEpochDay(inDate) - parseEpochDay(outDate));
  const combined = `${outDesc} ${inDesc}`
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase();
  const hasKeyword = ['PIX', 'TED', 'TRANSF', 'CAIXINHA', 'CDB', 'RESGATE', 'APLIC'].some((kw) =>
    combined.includes(kw),
  );
  if (dayDiff === 0) {
    return hasKeyword ? 10_000 : 9_000;
  }
  if (dayDiff === 1 && hasKeyword) {
    return 8_200;
  }
  if (dayDiff <= 2) {
    return 7_500;
  }
  return 7_000;
}

interface WorkspaceContext {
  readonly id: string;
  readonly type: WorkspaceType;
  readonly defaultCurrency: string;
  readonly role: WorkspaceRole;
}

interface RawTransferLinkRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly outflow_transaction_id: string;
  readonly inflow_transaction_id: string;
  readonly amount_cents: string | number;
  readonly currency: string;
  readonly transfer_date: string;
  readonly match_confidence_bps: number;
  readonly status: InternalTransferStatus;
  readonly confirmed_at: Date | string | null;
}

interface RawRuleRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly priority: number;
  readonly match_field: RuleMatchField;
  readonly match_operator: RuleMatchOperator;
  readonly match_pattern: string;
  readonly direction_filter: RuleDirectionFilter | null;
  readonly min_amount_cents: string | number | null;
  readonly max_amount_cents: string | number | null;
  readonly target_category: string;
  readonly target_counterparty: string | null;
  readonly mark_as_internal_transfer: boolean;
  readonly is_active: boolean;
  readonly times_applied: number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawSubscriptionRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly normalized_merchant: string;
  readonly display_name: string;
  readonly category: string;
  readonly cadence: SubscriptionCadence;
  readonly expected_amount_cents: string | number;
  readonly previous_amount_cents: string | number | null;
  readonly price_delta_cents: string | number;
  readonly expected_day_of_month: number;
  readonly currency: string;
  readonly status: SubscriptionStatus;
  readonly last_seen_date: string;
  readonly next_expected_date: string;
  readonly linked_account_id: string | null;
}

interface RawCategoryBudgetRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly category: string;
  readonly currency: string;
  readonly monthly_limit_cents: string | number;
  readonly rollover_enabled: boolean;
  readonly rollover_cap_cents: string | number | null;
  readonly effective_from_month: string;
  readonly is_active: boolean;
}

interface RawPaydayRuleRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly match_pattern: string | null;
  readonly min_amount_cents: string | number;
  readonly source_account_id: string | null;
  readonly prioritize_drift: boolean;
  readonly is_active: boolean;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawPaydaySuggestionRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly transaction_id: string;
  readonly source_account_id: string;
  readonly source_account_name: string | null;
  readonly amount_cents: string | number;
  readonly currency: string;
  readonly payday_date: string;
  readonly description: string;
  readonly status: PaydaySuggestionStatus;
  readonly applied_execution_id: string | null;
  readonly applied_at: Date | string | null;
}

function mapPaydayRuleRow(row: RawPaydayRuleRow): PaydayRuleRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    name: row.name,
    matchPattern: row.match_pattern,
    minAmountCents: parseSafeBigIntCents(row.min_amount_cents, 'min_amount_cents'),
    sourceAccountId: row.source_account_id,
    prioritizeDrift: row.prioritize_drift,
    isActive: row.is_active,
    createdAt: toIsoTimestamp(row.created_at),
    updatedAt: toIsoTimestamp(row.updated_at),
  };
}

function deriveInternalPaydaySortLedgerKey(
  workspaceId: string,
  ownerUserId: string,
  reqIdempotencyKey: string,
): string {
  const digest = crypto
    .createHash('sha256')
    .update(`${workspaceId}:${ownerUserId}:${reqIdempotencyKey}`, 'utf8')
    .digest('hex');
  return `internal ps:${digest}`;
}

interface HydratedLedgerTx {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly currency: string;
  readonly effectiveDate: string;
  readonly description: string;
  readonly reversalOfTransactionId: string | null;
  readonly createdAt: string;
  readonly customDescription: string | null;
  readonly category: string | null;
  readonly counterparty: string | null;
  readonly customDate: string | null;
  readonly entries: Array<{
    readonly accountId: string;
    readonly accountName: string;
    readonly accountType: AccountType;
    readonly accountSubtype: AccountSubtype;
    readonly amountCents: number;
  }>;
}

function mapRuleRow(row: RawRuleRow): TransactionRuleRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    name: row.name,
    priority: Number(row.priority),
    matchField: row.match_field,
    matchOperator: row.match_operator,
    matchPattern: row.match_pattern,
    directionFilter: row.direction_filter,
    minAmountCents:
      row.min_amount_cents === null
        ? null
        : parseSafeBigIntCents(row.min_amount_cents, 'min_amount_cents'),
    maxAmountCents:
      row.max_amount_cents === null
        ? null
        : parseSafeBigIntCents(row.max_amount_cents, 'max_amount_cents'),
    targetCategory: row.target_category,
    targetCounterparty: row.target_counterparty,
    markAsInternalTransfer: row.mark_as_internal_transfer,
    isActive: row.is_active,
    timesApplied: Number(row.times_applied),
    createdAt: toIsoTimestamp(row.created_at),
    updatedAt: toIsoTimestamp(row.updated_at),
  };
}

function mapSubscriptionRow(row: RawSubscriptionRow): DetectedSubscriptionRecord {
  const expectedAmountCents = parseSafeBigIntCents(
    row.expected_amount_cents,
    'expected_amount_cents',
  );
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    normalizedMerchant: row.normalized_merchant,
    displayName: row.display_name,
    category: row.category,
    cadence: row.cadence,
    expectedAmountCents,
    previousAmountCents:
      row.previous_amount_cents === null
        ? null
        : parseSafeBigIntCents(row.previous_amount_cents, 'previous_amount_cents'),
    priceDeltaCents: parseSafeBigIntCents(row.price_delta_cents, 'price_delta_cents'),
    annualizedCostCents: computeAnnualizedSubscriptionCents(expectedAmountCents, row.cadence),
    expectedDayOfMonth: Number(row.expected_day_of_month),
    currency: row.currency.trim(),
    status: row.status,
    lastSeenDate: row.last_seen_date,
    nextExpectedDate: row.next_expected_date,
    linkedAccountId: row.linked_account_id,
  };
}

async function queryWorkspaceContext(
  client: Pool | PoolClient,
  workspaceId: string,
  userId: string,
): Promise<WorkspaceContext> {
  const res = await client.query<{
    id: string;
    type: WorkspaceType;
    default_currency: string;
    role: WorkspaceRole;
  }>(
    `SELECT w.id, w.type, w.default_currency, wm.role
       FROM public.workspace_members wm
       JOIN public.workspaces w ON w.id = wm.workspace_id
      WHERE wm.workspace_id = $1
        AND wm.user_id = $2
        AND wm.status = 'ACTIVE'`,
    [workspaceId, userId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
  }
  return {
    id: row.id,
    type: row.type,
    defaultCurrency: row.default_currency.trim(),
    role: row.role,
  };
}

function assertWriteRole(role: WorkspaceRole, message: string): void {
  if (role === 'VIEWER') {
    throw new HttpError(403, 'INSUFFICIENT_ROLE', message);
  }
}

/**
 * Plain read-only SELECT (NEVER FOR UPDATE on append-only ledger_transactions / ledger_entries).
 */
async function loadVisibleTransactions(
  client: Pool | PoolClient,
  workspaceId: string,
  userId: string,
): Promise<{ readonly txs: HydratedLedgerTx[]; readonly reversedIds: Set<string> }> {
  const txRes = await client.query<{
    id: string;
    workspace_id: string;
    owner_user_id: string;
    visibility: Visibility;
    currency: string;
    effective_date: string;
    description: string;
    reversal_of_transaction_id: string | null;
    created_at: Date | string;
    custom_description: string | null;
    category: string | null;
    counterparty: string | null;
    custom_date: string | null;
  }>(
    `SELECT lt.id,
            lt.workspace_id,
            lt.owner_user_id,
            lt.visibility,
            lt.currency,
            to_char(lt.effective_date, 'YYYY-MM-DD') AS effective_date,
            lt.description,
            lt.reversal_of_transaction_id,
            lt.created_at,
            tm.custom_description,
            tm.category,
            tm.counterparty,
            to_char(tm.custom_date, 'YYYY-MM-DD') AS custom_date
       FROM public.ledger_transactions lt
       LEFT JOIN public.transaction_metadata tm
         ON tm.transaction_id = lt.id
        AND tm.workspace_id = lt.workspace_id
      WHERE lt.workspace_id = $1
        AND (lt.visibility = 'SHARED' OR (lt.visibility = 'PRIVATE' AND lt.owner_user_id = $2))
      ORDER BY lt.effective_date DESC, lt.created_at DESC, lt.id DESC`,
    [workspaceId, userId],
  );

  const reversedIds = new Set<string>();
  const txMap = new Map<string, HydratedLedgerTx>();
  const txs: HydratedLedgerTx[] = [];

  for (const row of txRes.rows) {
    if (row.reversal_of_transaction_id !== null) {
      reversedIds.add(row.reversal_of_transaction_id);
      reversedIds.add(row.id);
    }
    const hydrated: HydratedLedgerTx = {
      id: row.id,
      workspaceId: row.workspace_id,
      ownerUserId: row.owner_user_id,
      visibility: row.visibility,
      currency: row.currency.trim(),
      effectiveDate: row.effective_date,
      description: row.description,
      reversalOfTransactionId: row.reversal_of_transaction_id,
      createdAt: toIsoTimestamp(row.created_at),
      customDescription: row.custom_description,
      category: row.category,
      counterparty: row.counterparty,
      customDate: row.custom_date,
      entries: [],
    };
    txMap.set(hydrated.id, hydrated);
    txs.push(hydrated);
  }

  if (txs.length > 0) {
    const txIds = txs.map((t) => t.id);
    const entryRes = await client.query<{
      transaction_id: string;
      account_id: string;
      account_name: string;
      account_type: AccountType;
      account_subtype: AccountSubtype;
      amount_cents: string | number;
    }>(
      `SELECT le.transaction_id,
              le.account_id,
              a.name AS account_name,
              a.type AS account_type,
              a.subtype AS account_subtype,
              le.amount_cents
         FROM public.ledger_entries le
         JOIN public.accounts a
           ON a.id = le.account_id
          AND a.workspace_id = le.workspace_id
        WHERE le.workspace_id = $1
          AND le.transaction_id = ANY($2::uuid[])
        ORDER BY le.id ASC`,
      [workspaceId, txIds],
    );

    for (const row of entryRes.rows) {
      const tx = txMap.get(row.transaction_id);
      if (tx !== undefined) {
        tx.entries.push({
          accountId: row.account_id,
          accountName: row.account_name,
          accountType: row.account_type,
          accountSubtype: row.account_subtype,
          amountCents: parseSafeBigIntCents(row.amount_cents, 'amount_cents'),
        });
      }
    }
  }

  return { txs, reversedIds };
}

function extractTransferAssetLegsFromTx(
  outTx: HydratedLedgerTx,
  inTx: HydratedLedgerTx,
): {
  readonly outflowAccountId: string;
  readonly outflowAccountName: string;
  readonly inflowAccountId: string;
  readonly inflowAccountName: string;
  readonly outflowDescription: string;
  readonly inflowDescription: string;
  readonly amountCents: number;
  readonly currency: string;
  readonly transferDate: string;
} | null {
  if (outTx.currency !== inTx.currency) {
    return null;
  }
  for (const outEntry of outTx.entries) {
    if (outEntry.accountType !== 'ASSET' || outEntry.amountCents >= 0) {
      continue;
    }
    const absOut = Math.abs(outEntry.amountCents);
    for (const inEntry of inTx.entries) {
      if (
        inEntry.accountType !== 'ASSET' ||
        inEntry.amountCents <= 0 ||
        inEntry.accountId === outEntry.accountId
      ) {
        continue;
      }
      if (inEntry.amountCents === absOut) {
        return {
          outflowAccountId: outEntry.accountId,
          outflowAccountName: outEntry.accountName,
          inflowAccountId: inEntry.accountId,
          inflowAccountName: inEntry.accountName,
          outflowDescription: outTx.customDescription ?? outTx.description,
          inflowDescription: inTx.customDescription ?? inTx.description,
          amountCents: absOut,
          currency: outTx.currency,
          transferDate: outTx.effectiveDate,
        };
      }
    }
  }
  return null;
}

function extractPaydayInflowFromTx(tx: HydratedLedgerTx): PaydayInflowInput | null {
  let hasEquityOrExpense = false;
  let hasNegativeAsset = false;
  let primaryAsset: { readonly accountId: string; readonly accountName: string; readonly amountCents: number } | null =
    null;
  let firstIncomeName: string | null = null;

  for (const e of tx.entries) {
    if (e.accountType === 'EQUITY' || e.accountType === 'EXPENSE') {
      hasEquityOrExpense = true;
    } else if (e.accountType === 'INCOME') {
      if (firstIncomeName === null) {
        firstIncomeName = e.accountName;
      }
    } else if (e.accountType === 'ASSET') {
      if (e.amountCents < 0) {
        hasNegativeAsset = true;
      } else if (e.amountCents > 0) {
        if (primaryAsset === null || e.amountCents > primaryAsset.amountCents) {
          primaryAsset = {
            accountId: e.accountId,
            accountName: e.accountName,
            amountCents: e.amountCents,
          };
        }
      }
    }
  }

  if (hasEquityOrExpense || hasNegativeAsset || primaryAsset === null) {
    return null;
  }

  return {
    transactionId: tx.id,
    workspaceId: tx.workspaceId,
    sourceAccountId: primaryAsset.accountId,
    sourceAccountName: primaryAsset.accountName,
    accountType: 'ASSET',
    amountCents: primaryAsset.amountCents,
    currency: tx.currency,
    paydayDate: tx.customDate ?? tx.effectiveDate,
    description: tx.customDescription ?? tx.description,
    category: tx.category ?? firstIncomeName,
    counterparty: tx.counterparty,
    visibility: tx.visibility,
  };
}

function buildSankeyFlowsFromTxs(
  txs: readonly HydratedLedgerTx[],
  reversedIds: ReadonlySet<string>,
  currency: string,
  fromDate: string,
  toDate: string,
): CashFlowSankeyFlowInput[] {
  const flows: CashFlowSankeyFlowInput[] = [];

  for (const tx of txs) {
    if (reversedIds.has(tx.id) || tx.currency !== currency) {
      continue;
    }
    const effectiveDate = tx.customDate ?? tx.effectiveDate;
    if (effectiveDate < fromDate || effectiveDate > toDate) {
      continue;
    }

    let hasEquity = false;
    let hasIncome = false;
    let hasExpense = false;
    let incomeCreditBig = 0n;
    let expenseDebitBig = 0n;
    let liabilityCreditBig = 0n;
    let liabilityDebitBig = 0n;
    let liquidAssetOutBig = 0n;
    let reserveAssetInBig = 0n;
    let firstIncomeName: string | null = null;
    let firstExpenseName: string | null = null;

    for (const e of tx.entries) {
      switch (e.accountType) {
        case 'EQUITY':
          hasEquity = true;
          break;
        case 'INCOME':
          hasIncome = true;
          if (e.amountCents < 0) {
            incomeCreditBig += BigInt(-e.amountCents);
            if (firstIncomeName === null) {
              firstIncomeName = e.accountName;
            }
          }
          break;
        case 'EXPENSE':
          hasExpense = true;
          if (e.amountCents > 0) {
            expenseDebitBig += BigInt(e.amountCents);
            if (firstExpenseName === null) {
              firstExpenseName = e.accountName;
            }
          }
          break;
        case 'LIABILITY':
          if (e.amountCents < 0) {
            liabilityCreditBig += BigInt(-e.amountCents);
          } else if (e.amountCents > 0) {
            liabilityDebitBig += BigInt(e.amountCents);
          }
          break;
        case 'ASSET':
          if (
            (e.accountSubtype === 'CHECKING' || e.accountSubtype === 'CASH') &&
            e.amountCents < 0
          ) {
            liquidAssetOutBig += BigInt(-e.amountCents);
          } else if (
            (e.accountSubtype === 'SAVINGS' || e.accountSubtype === 'INVESTMENT') &&
            e.amountCents > 0
          ) {
            reserveAssetInBig += BigInt(e.amountCents);
          }
          break;
      }
    }

    if (hasEquity) {
      continue;
    }

    const customCat = tx.category !== null && tx.category.trim().length > 0 ? tx.category.trim() : null;

    if (incomeCreditBig > 0n && !hasExpense) {
      flows.push({
        transactionId: tx.id,
        kind: 'INCOME',
        category: customCat ?? firstIncomeName ?? 'Receitas',
        amountCents: parseSafeBigIntCents(incomeCreditBig, 'income_cents'),
        effectiveDate,
      });
    } else if (expenseDebitBig > 0n && !hasIncome) {
      if (liabilityCreditBig > 0n) {
        flows.push({
          transactionId: tx.id,
          kind: 'CARD',
          category: customCat ?? firstExpenseName ?? 'Cartões de Crédito',
          amountCents: parseSafeBigIntCents(expenseDebitBig, 'card_purchase_cents'),
          effectiveDate,
        });
      } else {
        flows.push({
          transactionId: tx.id,
          kind: 'EXPENSE',
          category: customCat ?? firstExpenseName ?? 'Outros',
          amountCents: parseSafeBigIntCents(expenseDebitBig, 'expense_cents'),
          effectiveDate,
        });
      }
    } else if (!hasIncome && !hasExpense) {
      if (liabilityDebitBig > 0n && liquidAssetOutBig > 0n) {
        flows.push({
          transactionId: tx.id,
          kind: 'CARD',
          category: 'Cartões de Crédito',
          amountCents: parseSafeBigIntCents(liabilityDebitBig, 'card_payment_cents'),
          effectiveDate,
        });
      } else if (liquidAssetOutBig > 0n && reserveAssetInBig > 0n) {
        const contribBig =
          reserveAssetInBig < liquidAssetOutBig ? reserveAssetInBig : liquidAssetOutBig;
        flows.push({
          transactionId: tx.id,
          kind: 'RESERVE',
          category: customCat ?? 'Reservas & Investimentos',
          amountCents: parseSafeBigIntCents(contribBig, 'reserve_cents'),
          effectiveDate,
        });
      }
    }
  }

  return flows;
}

export function createPgM10ReconciliationRepository(
  resolvePool: () => Pool,
  deps: { readonly phase3b: Phase3bRepositories; readonly buckets: BucketRepository },
): ReconciliationRepository {
  async function loadTransfersInternal(
    client: Pool | PoolClient,
    workspaceId: string,
    userId: string,
    includeDismissed: boolean,
    preloaded?: { readonly txs: HydratedLedgerTx[]; readonly reversedIds: Set<string> },
  ): Promise<{
    readonly result: ListTransfersResult;
    readonly confirmedTxIds: Set<string>;
    readonly confirmedLinks: readonly InternalTransferItemRecord[];
    readonly txs: HydratedLedgerTx[];
    readonly reversedIds: Set<string>;
  }> {
    const { txs, reversedIds } = preloaded ?? (await loadVisibleTransactions(client, workspaceId, userId));
    const txById = new Map<string, HydratedLedgerTx>(txs.map((t) => [t.id, t]));

    const linksRes = await client.query<RawTransferLinkRow>(
      `SELECT id,
              workspace_id,
              outflow_transaction_id,
              inflow_transaction_id,
              amount_cents,
              currency,
              to_char(transfer_date, 'YYYY-MM-DD') AS transfer_date,
              match_confidence_bps,
              status,
              confirmed_at
         FROM public.internal_transfer_links
        WHERE workspace_id = $1
        ORDER BY transfer_date DESC, created_at DESC, id DESC`,
      [workspaceId],
    );

    const persistedVisible: InternalTransferItemRecord[] = [];
    const existingPairKeys: Array<{
      readonly outflowTransactionId: string;
      readonly inflowTransactionId: string;
      readonly status: InternalTransferStatus;
    }> = [];
    const confirmedTxIds = new Set<string>();
    const confirmedLinks: InternalTransferItemRecord[] = [];

    for (const row of linksRes.rows) {
      const outTx = txById.get(row.outflow_transaction_id);
      const inTx = txById.get(row.inflow_transaction_id);
      if (outTx === undefined || inTx === undefined) {
        continue;
      }

      existingPairKeys.push({
        outflowTransactionId: row.outflow_transaction_id,
        inflowTransactionId: row.inflow_transaction_id,
        status: row.status,
      });

      const legs = extractTransferAssetLegsFromTx(outTx, inTx);
      const item: InternalTransferItemRecord = {
        id: row.id,
        workspaceId: row.workspace_id,
        outflowTransactionId: row.outflow_transaction_id,
        inflowTransactionId: row.inflow_transaction_id,
        outflowAccountId: legs?.outflowAccountId ?? outTx.entries[0]?.accountId ?? '',
        outflowAccountName: legs?.outflowAccountName ?? 'Conta origem',
        inflowAccountId: legs?.inflowAccountId ?? inTx.entries[0]?.accountId ?? '',
        inflowAccountName: legs?.inflowAccountName ?? 'Conta destino',
        outflowDescription: legs?.outflowDescription ?? outTx.customDescription ?? outTx.description,
        inflowDescription: legs?.inflowDescription ?? inTx.customDescription ?? inTx.description,
        amountCents: parseSafeBigIntCents(row.amount_cents, 'amount_cents'),
        currency: row.currency.trim(),
        transferDate: row.transfer_date,
        matchConfidenceBps: Number(row.match_confidence_bps),
        status: row.status,
        confirmedAt: toNullableIsoTimestamp(row.confirmed_at),
      };

      if (row.status === 'CONFIRMED') {
        confirmedTxIds.add(row.outflow_transaction_id);
        confirmedTxIds.add(row.inflow_transaction_id);
        confirmedLinks.push(item);
      }

      if (includeDismissed || row.status !== 'DISMISSED') {
        persistedVisible.push(item);
      }
    }

    const assetFlows: AssetLedgerFlowInput[] = [];
    for (const tx of txs) {
      if (reversedIds.has(tx.id)) {
        continue;
      }
      for (const entry of tx.entries) {
        if (entry.accountType !== 'ASSET') {
          continue;
        }
        assetFlows.push({
          transactionId: tx.id,
          workspaceId,
          accountId: entry.accountId,
          accountName: entry.accountName,
          accountType: entry.accountType,
          amountCents: entry.amountCents,
          currency: tx.currency,
          effectiveDate: tx.effectiveDate,
          description: tx.customDescription ?? tx.description,
          counterparty: tx.counterparty,
        });
      }
    }

    const liveCandidates = detectInternalTransferCandidates(assetFlows, existingPairKeys);
    const liveItems: InternalTransferItemRecord[] = liveCandidates.map((cand) => ({
      id: deterministicUuidFromKey(
        `transfer:${workspaceId}:${cand.outflowTransactionId}:${cand.inflowTransactionId}`,
      ),
      workspaceId: cand.workspaceId,
      outflowTransactionId: cand.outflowTransactionId,
      inflowTransactionId: cand.inflowTransactionId,
      outflowAccountId: cand.outflowAccountId,
      outflowAccountName: cand.outflowAccountName,
      inflowAccountId: cand.inflowAccountId,
      inflowAccountName: cand.inflowAccountName,
      outflowDescription: cand.outflowDescription,
      inflowDescription: cand.inflowDescription,
      amountCents: cand.amountCents,
      currency: cand.currency,
      transferDate: cand.transferDate,
      matchConfidenceBps: cand.matchConfidenceBps,
      status: 'SUGGESTED',
      confirmedAt: null,
    }));

    const combined = [...persistedVisible, ...liveItems];
    const statusOrder: Record<InternalTransferStatus, number> = {
      SUGGESTED: 0,
      CONFIRMED: 1,
      DISMISSED: 2,
    };
    combined.sort((a, b) => {
      const sDiff = statusOrder[a.status] - statusOrder[b.status];
      if (sDiff !== 0) {
        return sDiff;
      }
      if (a.transferDate !== b.transferDate) {
        return b.transferDate.localeCompare(a.transferDate);
      }
      return b.matchConfidenceBps - a.matchConfidenceBps;
    });

    let confirmedCount = 0;
    let suggestedCount = 0;
    let deduplicatedVolumeBig = 0n;
    for (const item of combined) {
      if (item.status === 'CONFIRMED') {
        confirmedCount += 1;
        deduplicatedVolumeBig += BigInt(item.amountCents);
      } else if (item.status === 'SUGGESTED') {
        suggestedCount += 1;
      }
    }

    return {
      result: {
        workspaceId,
        confirmedCount,
        suggestedCount,
        deduplicatedVolumeCents: parseSafeBigIntCents(
          deduplicatedVolumeBig,
          'deduplicated_volume_cents',
        ),
        transfers: combined,
      },
      confirmedTxIds,
      confirmedLinks,
      txs,
      reversedIds,
    };
  }

  async function loadSubscriptionsInternal(
    client: Pool | PoolClient,
    workspaceId: string,
    userId: string,
    canWrite: boolean,
    includeIgnored: boolean,
    referenceDate: string,
    txs: readonly HydratedLedgerTx[],
    reversedIds: ReadonlySet<string>,
    confirmedTxIds: ReadonlySet<string>,
  ): Promise<ListSubscriptionsResult> {
    const outflows: RecurringOutflowInput[] = [];
    for (const tx of txs) {
      if (reversedIds.has(tx.id) || confirmedTxIds.has(tx.id)) {
        continue;
      }
      const dirEntries = tx.entries.map((e) => ({
        accountType: e.accountType,
        amountCents: e.amountCents,
      }));
      if (deriveTransactionDirection(dirEntries) !== 'outflow') {
        continue;
      }

      let expenseSum = 0n;
      let negAssetSum = 0n;
      let firstAssetAccountId: string | null = null;
      let firstExpenseAccountName: string | null = null;
      for (const e of tx.entries) {
        if (e.accountType === 'EXPENSE' && e.amountCents > 0) {
          expenseSum += BigInt(e.amountCents);
          if (firstExpenseAccountName === null) {
            firstExpenseAccountName = e.accountName;
          }
        } else if (e.accountType === 'ASSET') {
          if (firstAssetAccountId === null) {
            firstAssetAccountId = e.accountId;
          }
          if (e.amountCents < 0) {
            negAssetSum += BigInt(-e.amountCents);
          }
        }
      }
      const amountBig = expenseSum > 0n ? expenseSum : negAssetSum;
      if (amountBig <= 0n) {
        continue;
      }
      outflows.push({
        transactionId: tx.id,
        effectiveDate: tx.customDate ?? tx.effectiveDate,
        amountCents: parseSafeBigIntCents(amountBig, 'amount_cents'),
        currency: tx.currency,
        description: tx.customDescription ?? tx.description,
        counterparty: tx.counterparty,
        category: tx.category ?? firstExpenseAccountName,
        accountId: firstAssetAccountId,
        visibility: tx.visibility,
        isInternalTransfer: false,
      });
    }

    const persistedRes = await client.query<RawSubscriptionRow>(
      `SELECT id,
              workspace_id,
              owner_user_id,
              visibility,
              normalized_merchant,
              display_name,
              category,
              cadence,
              expected_amount_cents,
              previous_amount_cents,
              price_delta_cents,
              expected_day_of_month,
              currency,
              status,
              to_char(last_seen_date, 'YYYY-MM-DD') AS last_seen_date,
              to_char(next_expected_date, 'YYYY-MM-DD') AS next_expected_date,
              linked_account_id
         FROM public.detected_subscriptions
        WHERE workspace_id = $1
          AND revoked_at IS NULL
          AND (visibility = 'SHARED' OR (visibility = 'PRIVATE' AND owner_user_id = $2))
        ORDER BY expected_amount_cents DESC, display_name ASC, id ASC`,
      [workspaceId, userId],
    );

    const persistedByMerchant = new Map<string, DetectedSubscriptionRecord>();
    for (const row of persistedRes.rows) {
      const mapped = mapSubscriptionRow(row);
      persistedByMerchant.set(mapped.normalizedMerchant, mapped);
    }

    const detected = detectRecurringSubscriptions(
      outflows,
      [...persistedByMerchant.values()].map((s) => ({
        id: s.id,
        normalizedMerchant: s.normalizedMerchant,
        displayName: s.displayName,
        category: s.category,
        status: s.status,
        visibility: s.visibility,
        linkedAccountId: s.linkedAccountId,
      })),
      referenceDate,
    );

    const ephemeralForViewer: DetectedSubscriptionRecord[] = [];

    for (const cand of detected) {
      const existing = persistedByMerchant.get(cand.normalizedMerchant);
      if (existing !== undefined) {
        if (canWrite && (existing.status === 'SUGGESTED' || cand.lastSeenDate > existing.lastSeenDate)) {
          const updRes = await client.query<RawSubscriptionRow>(
            `UPDATE public.detected_subscriptions
                SET cadence = $2,
                    expected_amount_cents = $3,
                    previous_amount_cents = $4,
                    price_delta_cents = $5,
                    expected_day_of_month = $6,
                    last_seen_date = $7::date,
                    next_expected_date = $8::date,
                    updated_at = now()
              WHERE id = $1
                AND workspace_id = $9
              RETURNING id, workspace_id, owner_user_id, visibility, normalized_merchant,
                        display_name, category, cadence, expected_amount_cents,
                        previous_amount_cents, price_delta_cents, expected_day_of_month,
                        currency, status,
                        to_char(last_seen_date, 'YYYY-MM-DD') AS last_seen_date,
                        to_char(next_expected_date, 'YYYY-MM-DD') AS next_expected_date,
                        linked_account_id`,
            [
              existing.id,
              cand.cadence,
              cand.expectedAmountCents,
              cand.previousAmountCents,
              cand.priceDeltaCents,
              cand.expectedDayOfMonth,
              cand.lastSeenDate,
              cand.nextExpectedDate,
              workspaceId,
            ],
          );
          if (updRes.rows[0] !== undefined) {
            persistedByMerchant.set(cand.normalizedMerchant, mapSubscriptionRow(updRes.rows[0]));
          }
        }
      } else if (canWrite) {
        const insRes = await client.query<RawSubscriptionRow>(
          `INSERT INTO public.detected_subscriptions (
             workspace_id, owner_user_id, visibility, normalized_merchant, display_name,
             category, cadence, expected_amount_cents, previous_amount_cents, price_delta_cents,
             expected_day_of_month, currency, status, last_seen_date, next_expected_date,
             linked_account_id
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'SUGGESTED', $13::date, $14::date, $15)
           ON CONFLICT (workspace_id, owner_user_id, visibility, normalized_merchant)
           WHERE revoked_at IS NULL
           DO UPDATE SET
             cadence = EXCLUDED.cadence,
             expected_amount_cents = CASE
               WHEN public.detected_subscriptions.status = 'SUGGESTED'
                    OR EXCLUDED.last_seen_date > public.detected_subscriptions.last_seen_date
               THEN EXCLUDED.expected_amount_cents
               ELSE public.detected_subscriptions.expected_amount_cents
             END,
             previous_amount_cents = EXCLUDED.previous_amount_cents,
             price_delta_cents = EXCLUDED.price_delta_cents,
             expected_day_of_month = EXCLUDED.expected_day_of_month,
             last_seen_date = GREATEST(public.detected_subscriptions.last_seen_date, EXCLUDED.last_seen_date),
             next_expected_date = EXCLUDED.next_expected_date,
             updated_at = now()
           RETURNING id, workspace_id, owner_user_id, visibility, normalized_merchant,
                     display_name, category, cadence, expected_amount_cents,
                     previous_amount_cents, price_delta_cents, expected_day_of_month,
                     currency, status,
                     to_char(last_seen_date, 'YYYY-MM-DD') AS last_seen_date,
                     to_char(next_expected_date, 'YYYY-MM-DD') AS next_expected_date,
                     linked_account_id`,
          [
            workspaceId,
            userId,
            cand.visibility,
            cand.normalizedMerchant,
            cand.displayName,
            cand.category,
            cand.cadence,
            cand.expectedAmountCents,
            cand.previousAmountCents,
            cand.priceDeltaCents,
            cand.expectedDayOfMonth,
            cand.currency,
            cand.lastSeenDate,
            cand.nextExpectedDate,
            cand.linkedAccountId,
          ],
        );
        if (insRes.rows[0] !== undefined) {
          persistedByMerchant.set(cand.normalizedMerchant, mapSubscriptionRow(insRes.rows[0]));
        }
      } else {
        ephemeralForViewer.push({
          id: deterministicUuidFromKey(
            `sub:${workspaceId}:${cand.visibility}:${cand.normalizedMerchant}`,
          ),
          workspaceId,
          ownerUserId: userId,
          visibility: cand.visibility,
          normalizedMerchant: cand.normalizedMerchant,
          displayName: cand.displayName,
          category: cand.category,
          cadence: cand.cadence,
          expectedAmountCents: cand.expectedAmountCents,
          previousAmountCents: cand.previousAmountCents,
          priceDeltaCents: cand.priceDeltaCents,
          annualizedCostCents: cand.annualizedCostCents,
          expectedDayOfMonth: cand.expectedDayOfMonth,
          currency: cand.currency,
          status: 'SUGGESTED',
          lastSeenDate: cand.lastSeenDate,
          nextExpectedDate: cand.nextExpectedDate,
          linkedAccountId: cand.linkedAccountId,
        });
      }
    }

    const allRecords = [...persistedByMerchant.values(), ...ephemeralForViewer];
    allRecords.sort((a, b) => {
      if (b.expectedAmountCents !== a.expectedAmountCents) {
        return b.expectedAmountCents - a.expectedAmountCents;
      }
      if (a.displayName !== b.displayName) {
        return a.displayName.localeCompare(b.displayName);
      }
      return a.id.localeCompare(b.id);
    });

    let monthlyTotalBig = 0n;
    let annualTotalBig = 0n;
    let priceHikesCount = 0;
    for (const sub of allRecords) {
      if (sub.status === 'SUGGESTED' || sub.status === 'CONFIRMED') {
        monthlyTotalBig += BigInt(
          computeMonthlyEquivalentSubscriptionCents(sub.expectedAmountCents, sub.cadence),
        );
        annualTotalBig += BigInt(sub.annualizedCostCents);
        if (sub.priceDeltaCents > 0) {
          priceHikesCount += 1;
        }
      }
    }

    const filtered = includeIgnored
      ? allRecords
      : allRecords.filter((s) => s.status !== 'IGNORED');

    return {
      workspaceId,
      monthlyTotalCents: parseSafeBigIntCents(monthlyTotalBig, 'monthly_total_cents'),
      annualTotalCents: parseSafeBigIntCents(annualTotalBig, 'annual_total_cents'),
      priceHikesCount,
      subscriptions: filtered,
    };
  }

  function collectMonthlySpendsFromTxs(
    txs: readonly HydratedLedgerTx[],
    reversedIds: ReadonlySet<string>,
    confirmedTxIds: ReadonlySet<string>,
  ): MonthlyCategorySpendInput[] {
    const spends: MonthlyCategorySpendInput[] = [];
    for (const tx of txs) {
      if (reversedIds.has(tx.id) || confirmedTxIds.has(tx.id)) {
        continue;
      }
      const dirEntries = tx.entries.map((e) => ({
        accountType: e.accountType,
        amountCents: e.amountCents,
      }));
      if (deriveTransactionDirection(dirEntries) !== 'outflow') {
        continue;
      }

      let expenseSum = 0n;
      let negAssetSum = 0n;
      let fallbackExpenseName: string | null = null;
      for (const e of tx.entries) {
        if (e.accountType === 'EXPENSE' && e.amountCents > 0) {
          expenseSum += BigInt(e.amountCents);
          if (fallbackExpenseName === null) {
            fallbackExpenseName = e.accountName;
          }
        } else if (e.accountType === 'ASSET' && e.amountCents < 0) {
          negAssetSum += BigInt(-e.amountCents);
        }
      }

      const amountBig = expenseSum > 0n ? expenseSum : negAssetSum;
      if (amountBig <= 0n) {
        continue;
      }

      const effectiveCategory =
        tx.category !== null && tx.category.trim().length > 0
          ? tx.category.trim()
          : fallbackExpenseName;
      if (effectiveCategory === null) {
        continue;
      }

      const effectiveDate = tx.customDate ?? tx.effectiveDate;
      spends.push({
        yearMonth: effectiveDate.slice(0, 7),
        category: effectiveCategory,
        currency: tx.currency,
        spentCents: parseSafeBigIntCents(amountBig, 'spent_cents'),
      });
    }
    return spends;
  }

  async function loadBudgetsInternal(
    client: Pool | PoolClient,
    workspaceId: string,
    userId: string,
    month: string,
    txs: readonly HydratedLedgerTx[],
    reversedIds: ReadonlySet<string>,
    confirmedTxIds: ReadonlySet<string>,
  ): Promise<ListCategoryBudgetsResult> {
    const res = await client.query<RawCategoryBudgetRow>(
      `SELECT id,
              workspace_id,
              owner_user_id,
              visibility,
              category,
              currency,
              monthly_limit_cents,
              rollover_enabled,
              rollover_cap_cents,
              effective_from_month,
              is_active
         FROM public.category_budgets
        WHERE workspace_id = $1
          AND revoked_at IS NULL
          AND is_active = true
          AND (visibility = 'SHARED' OR (visibility = 'PRIVATE' AND owner_user_id = $2))
        ORDER BY category ASC, id ASC`,
      [workspaceId, userId],
    );

    const configs: CategoryBudgetConfigInput[] = res.rows.map((r) => ({
      id: r.id,
      workspaceId: r.workspace_id,
      ownerUserId: r.owner_user_id,
      visibility: r.visibility,
      category: r.category,
      currency: r.currency.trim(),
      monthlyLimitCents: parseSafeBigIntCents(r.monthly_limit_cents, 'monthly_limit_cents'),
      rolloverEnabled: r.rollover_enabled,
      rolloverCapCents:
        r.rollover_cap_cents === null
          ? null
          : parseSafeBigIntCents(r.rollover_cap_cents, 'rollover_cap_cents'),
      effectiveFromMonth: r.effective_from_month.trim(),
      isActive: r.is_active,
    }));

    const spends = collectMonthlySpendsFromTxs(txs, reversedIds, confirmedTxIds);
    const evaluated = computeCategoryRolloverBudgets(configs, spends, month);

    let totalLimitBig = 0n;
    let totalSpentBig = 0n;
    for (const item of evaluated) {
      totalLimitBig += BigInt(item.effective_limit_cents);
      totalSpentBig += BigInt(item.spent_cents);
    }

    return {
      workspaceId,
      month,
      totalEffectiveLimitCents: parseSafeBigIntCents(totalLimitBig, 'total_effective_limit_cents'),
      totalSpentCents: parseSafeBigIntCents(totalSpentBig, 'total_spent_cents'),
      budgets: evaluated,
    };
  }

  return {
    async listTransfers(input: ListTransfersInput): Promise<ListTransfersResult> {
      const pool = resolvePool();
      await queryWorkspaceContext(pool, input.workspaceId, input.userId);
      const loaded = await loadTransfersInternal(
        pool,
        input.workspaceId,
        input.userId,
        input.includeDismissed,
      );
      return loaded.result;
    },

    async confirmTransfer(input: ConfirmTransferInput): Promise<InternalTransferItemRecord> {
      return withTransaction(async (client) => {
        const ws = await queryWorkspaceContext(client, input.workspaceId, input.userId);
        assertWriteRole(ws.role, 'VIEWER members cannot reconcile internal transfers');

        if (input.outflowTransactionId === input.inflowTransactionId) {
          throw new HttpError(
            422,
            RECONCILIATION_ERROR_CODES.TRANSFER_INVALID_PAIR,
            'Outflow and inflow transactions must be distinct',
          );
        }

        // Plain SELECT on append-only ledger_transactions & ledger_entries (NEVER FOR UPDATE!)
        const txRes = await client.query<{
          id: string;
          workspace_id: string;
          owner_user_id: string;
          visibility: Visibility;
          currency: string;
          effective_date: string;
          description: string;
          reversal_of_transaction_id: string | null;
          created_at: Date | string;
          custom_description: string | null;
          category: string | null;
          counterparty: string | null;
          custom_date: string | null;
        }>(
          `SELECT lt.id,
                  lt.workspace_id,
                  lt.owner_user_id,
                  lt.visibility,
                  lt.currency,
                  to_char(lt.effective_date, 'YYYY-MM-DD') AS effective_date,
                  lt.description,
                  lt.reversal_of_transaction_id,
                  lt.created_at,
                  tm.custom_description,
                  tm.category,
                  tm.counterparty,
                  to_char(tm.custom_date, 'YYYY-MM-DD') AS custom_date
             FROM public.ledger_transactions lt
             LEFT JOIN public.transaction_metadata tm
               ON tm.transaction_id = lt.id
              AND tm.workspace_id = lt.workspace_id
            WHERE lt.workspace_id = $1
              AND lt.id = ANY($2::uuid[])
              AND (lt.visibility = 'SHARED' OR (lt.visibility = 'PRIVATE' AND lt.owner_user_id = $3))`,
          [input.workspaceId, [input.outflowTransactionId, input.inflowTransactionId], input.userId],
        );

        const txMap = new Map<string, HydratedLedgerTx>();
        for (const row of txRes.rows) {
          txMap.set(row.id, {
            id: row.id,
            workspaceId: row.workspace_id,
            ownerUserId: row.owner_user_id,
            visibility: row.visibility,
            currency: row.currency.trim(),
            effectiveDate: row.effective_date,
            description: row.description,
            reversalOfTransactionId: row.reversal_of_transaction_id,
            createdAt: toIsoTimestamp(row.created_at),
            customDescription: row.custom_description,
            category: row.category,
            counterparty: row.counterparty,
            customDate: row.custom_date,
            entries: [],
          });
        }

        const outTx = txMap.get(input.outflowTransactionId);
        const inTx = txMap.get(input.inflowTransactionId);
        if (outTx === undefined || inTx === undefined) {
          throw new HttpError(
            404,
            RECONCILIATION_ERROR_CODES.TRANSFER_LINK_NOT_FOUND,
            'Transfer transaction pair not found',
          );
        }

        const entriesRes = await client.query<{
          transaction_id: string;
          account_id: string;
          account_name: string;
          account_type: AccountType;
          account_subtype: AccountSubtype;
          amount_cents: string | number;
        }>(
          `SELECT le.transaction_id,
                  le.account_id,
                  a.name AS account_name,
                  a.type AS account_type,
                  a.subtype AS account_subtype,
                  le.amount_cents
             FROM public.ledger_entries le
             JOIN public.accounts a
               ON a.id = le.account_id
              AND a.workspace_id = le.workspace_id
            WHERE le.workspace_id = $1
              AND le.transaction_id = ANY($2::uuid[])
            ORDER BY le.id ASC`,
          [input.workspaceId, [input.outflowTransactionId, input.inflowTransactionId]],
        );

        for (const row of entriesRes.rows) {
          txMap.get(row.transaction_id)?.entries.push({
            accountId: row.account_id,
            accountName: row.account_name,
            accountType: row.account_type,
            accountSubtype: row.account_subtype,
            amountCents: parseSafeBigIntCents(row.amount_cents, 'amount_cents'),
          });
        }

        const legs = extractTransferAssetLegsFromTx(outTx, inTx);
        if (legs === null) {
          throw new HttpError(
            422,
            RECONCILIATION_ERROR_CODES.TRANSFER_INVALID_PAIR,
            'Transactions must represent opposite-sign equal-amount ASSET flows across distinct accounts in the same currency',
          );
        }

        const confidenceBps = computeTransferPairConfidence(
          outTx.effectiveDate,
          inTx.effectiveDate,
          legs.outflowDescription,
          legs.inflowDescription,
        );
        const nextStatus: InternalTransferStatus =
          input.action === 'CONFIRM' ? 'CONFIRMED' : 'DISMISSED';

        const upsertRes = await client.query<RawTransferLinkRow>(
          `INSERT INTO public.internal_transfer_links (
             workspace_id, outflow_transaction_id, inflow_transaction_id,
             amount_cents, currency, transfer_date, match_confidence_bps,
             status, confirmed_by_user_id, confirmed_at
           )
           VALUES (
             $1, $2, $3, $4, $5, $6::date, $7, $8, $9,
             CASE WHEN $8 = 'CONFIRMED' THEN now() ELSE NULL END
           )
           ON CONFLICT (workspace_id, outflow_transaction_id, inflow_transaction_id)
           DO UPDATE SET
             amount_cents = EXCLUDED.amount_cents,
             currency = EXCLUDED.currency,
             transfer_date = EXCLUDED.transfer_date,
             match_confidence_bps = EXCLUDED.match_confidence_bps,
             status = EXCLUDED.status,
             confirmed_by_user_id = EXCLUDED.confirmed_by_user_id,
             confirmed_at = CASE WHEN EXCLUDED.status = 'CONFIRMED' THEN now() ELSE NULL END,
             updated_at = now()
           RETURNING id, workspace_id, outflow_transaction_id, inflow_transaction_id,
                     amount_cents, currency,
                     to_char(transfer_date, 'YYYY-MM-DD') AS transfer_date,
                     match_confidence_bps, status, confirmed_at`,
          [
            input.workspaceId,
            input.outflowTransactionId,
            input.inflowTransactionId,
            legs.amountCents,
            legs.currency,
            legs.transferDate,
            confidenceBps,
            nextStatus,
            input.userId,
          ],
        );

        const link = upsertRes.rows[0]!;

        await client.query(
          `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
           VALUES ($1, 'RECONCILIATION_UPDATED', $2)`,
          [input.userId, input.ipHash],
        );

        return {
          id: link.id,
          workspaceId: link.workspace_id,
          outflowTransactionId: link.outflow_transaction_id,
          inflowTransactionId: link.inflow_transaction_id,
          outflowAccountId: legs.outflowAccountId,
          outflowAccountName: legs.outflowAccountName,
          inflowAccountId: legs.inflowAccountId,
          inflowAccountName: legs.inflowAccountName,
          outflowDescription: legs.outflowDescription,
          inflowDescription: legs.inflowDescription,
          amountCents: parseSafeBigIntCents(link.amount_cents, 'amount_cents'),
          currency: link.currency.trim(),
          transferDate: link.transfer_date,
          matchConfidenceBps: Number(link.match_confidence_bps),
          status: link.status,
          confirmedAt: toNullableIsoTimestamp(link.confirmed_at),
        };
      }, resolvePool());
    },

    async listRules(input: ListRulesInput): Promise<TransactionRuleRecord[]> {
      const pool = resolvePool();
      await queryWorkspaceContext(pool, input.workspaceId, input.userId);
      const res = await pool.query<RawRuleRow>(
        `SELECT id, workspace_id, owner_user_id, visibility, name, priority,
                match_field, match_operator, match_pattern, direction_filter,
                min_amount_cents, max_amount_cents, target_category, target_counterparty,
                mark_as_internal_transfer, is_active, times_applied, created_at, updated_at
           FROM public.transaction_rules
          WHERE workspace_id = $1
            AND revoked_at IS NULL
            AND (visibility = 'SHARED' OR (visibility = 'PRIVATE' AND owner_user_id = $2))
          ORDER BY priority ASC, created_at ASC, id ASC`,
        [input.workspaceId, input.userId],
      );
      return res.rows.map(mapRuleRow);
    },

    async createRule(input: CreateTransactionRuleInput): Promise<TransactionRuleRecord> {
      return withTransaction(async (client) => {
        const ws = await queryWorkspaceContext(client, input.workspaceId, input.ownerUserId);
        assertWriteRole(ws.role, 'VIEWER members cannot create transaction rules');

        if (
          input.minAmountCents !== null &&
          input.maxAmountCents !== null &&
          input.minAmountCents > input.maxAmountCents
        ) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'min_amount_cents cannot exceed max_amount_cents',
          );
        }

        const name = sanitizeMetadataString(input.name, 100);
        const matchPattern = sanitizeMetadataString(input.matchPattern, 120);
        const targetCategory = sanitizeMetadataString(input.targetCategory, 64);
        const targetCounterparty =
          input.targetCounterparty !== null
            ? sanitizeMetadataString(input.targetCounterparty, 120) || null
            : null;

        if (name.length === 0 || matchPattern.length === 0 || targetCategory.length === 0) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'Rule name, match_pattern, and target_category must contain valid non-formula characters',
          );
        }

        const res = await client.query<RawRuleRow>(
          `INSERT INTO public.transaction_rules (
             workspace_id, owner_user_id, visibility, name, priority,
             match_field, match_operator, match_pattern, direction_filter,
             min_amount_cents, max_amount_cents, target_category, target_counterparty,
             mark_as_internal_transfer
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
           RETURNING id, workspace_id, owner_user_id, visibility, name, priority,
                     match_field, match_operator, match_pattern, direction_filter,
                     min_amount_cents, max_amount_cents, target_category, target_counterparty,
                     mark_as_internal_transfer, is_active, times_applied, created_at, updated_at`,
          [
            input.workspaceId,
            input.ownerUserId,
            input.visibility,
            name,
            input.priority,
            input.matchField,
            input.matchOperator,
            matchPattern,
            input.directionFilter,
            input.minAmountCents,
            input.maxAmountCents,
            targetCategory,
            targetCounterparty,
            input.markAsInternalTransfer,
          ],
        );

        await client.query(
          `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
           VALUES ($1, 'TRANSACTION_RULE_CREATED', $2)`,
          [input.ownerUserId, input.ipHash],
        );

        return mapRuleRow(res.rows[0]!);
      }, resolvePool());
    },

    async updateRule(input: UpdateTransactionRuleInput): Promise<TransactionRuleRecord> {
      return withTransaction(async (client) => {
        const res = await client.query<RawRuleRow & { readonly role: WorkspaceRole }>(
          `SELECT tr.id, tr.workspace_id, tr.owner_user_id, tr.visibility, tr.name, tr.priority,
                  tr.match_field, tr.match_operator, tr.match_pattern, tr.direction_filter,
                  tr.min_amount_cents, tr.max_amount_cents, tr.target_category, tr.target_counterparty,
                  tr.mark_as_internal_transfer, tr.is_active, tr.times_applied, tr.created_at, tr.updated_at,
                  wm.role
             FROM public.transaction_rules tr
             JOIN public.workspace_members wm
               ON wm.workspace_id = tr.workspace_id
              AND wm.user_id = $2
              AND wm.status = 'ACTIVE'
            WHERE tr.id = $1
              AND tr.revoked_at IS NULL
              AND (tr.visibility = 'SHARED' OR (tr.visibility = 'PRIVATE' AND tr.owner_user_id = $2))`,
          [input.ruleId, input.userId],
        );
        const existing = res.rows[0];
        if (existing === undefined) {
          throw new HttpError(
            404,
            RECONCILIATION_ERROR_CODES.TRANSACTION_RULE_NOT_FOUND,
            'Transaction rule not found',
          );
        }
        assertWriteRole(existing.role, 'VIEWER members cannot update transaction rules');

        const cur = mapRuleRow(existing);
        const nextName =
          input.name !== undefined ? sanitizeMetadataString(input.name, 100) : cur.name;
        const nextPattern =
          input.matchPattern !== undefined
            ? sanitizeMetadataString(input.matchPattern, 120)
            : cur.matchPattern;
        const nextCategory =
          input.targetCategory !== undefined
            ? sanitizeMetadataString(input.targetCategory, 64)
            : cur.targetCategory;
        const nextCounterparty =
          input.targetCounterparty !== undefined
            ? input.targetCounterparty !== null
              ? sanitizeMetadataString(input.targetCounterparty, 120) || null
              : null
            : cur.targetCounterparty;

        if (nextName.length === 0 || nextPattern.length === 0 || nextCategory.length === 0) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'Rule name, match_pattern, and target_category must contain valid non-formula characters',
          );
        }

        const nextMin =
          input.minAmountCents !== undefined ? input.minAmountCents : cur.minAmountCents;
        const nextMax =
          input.maxAmountCents !== undefined ? input.maxAmountCents : cur.maxAmountCents;
        if (nextMin !== null && nextMax !== null && nextMin > nextMax) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'min_amount_cents cannot exceed max_amount_cents',
          );
        }

        const updRes = await client.query<RawRuleRow>(
          `UPDATE public.transaction_rules
              SET name = $2,
                  priority = $3,
                  match_field = $4,
                  match_operator = $5,
                  match_pattern = $6,
                  direction_filter = $7,
                  min_amount_cents = $8,
                  max_amount_cents = $9,
                  target_category = $10,
                  target_counterparty = $11,
                  mark_as_internal_transfer = $12,
                  is_active = $13,
                  updated_at = now()
            WHERE id = $1
            RETURNING id, workspace_id, owner_user_id, visibility, name, priority,
                      match_field, match_operator, match_pattern, direction_filter,
                      min_amount_cents, max_amount_cents, target_category, target_counterparty,
                      mark_as_internal_transfer, is_active, times_applied, created_at, updated_at`,
          [
            cur.id,
            nextName,
            input.priority ?? cur.priority,
            input.matchField ?? cur.matchField,
            input.matchOperator ?? cur.matchOperator,
            nextPattern,
            input.directionFilter !== undefined ? input.directionFilter : cur.directionFilter,
            nextMin,
            nextMax,
            nextCategory,
            nextCounterparty,
            input.markAsInternalTransfer ?? cur.markAsInternalTransfer,
            input.isActive ?? cur.isActive,
          ],
        );

        await client.query(
          `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
           VALUES ($1, 'TRANSACTION_RULE_UPDATED', $2)`,
          [input.userId, input.ipHash],
        );

        return mapRuleRow(updRes.rows[0]!);
      }, resolvePool());
    },

    async deleteRule(
      input: DeleteTransactionRuleInput,
    ): Promise<{ readonly deleted: true; readonly ruleId: string }> {
      return withTransaction(async (client) => {
        const res = await client.query<{ id: string; role: WorkspaceRole }>(
          `SELECT tr.id, wm.role
             FROM public.transaction_rules tr
             JOIN public.workspace_members wm
               ON wm.workspace_id = tr.workspace_id
              AND wm.user_id = $2
              AND wm.status = 'ACTIVE'
            WHERE tr.id = $1
              AND tr.revoked_at IS NULL
              AND (tr.visibility = 'SHARED' OR (tr.visibility = 'PRIVATE' AND tr.owner_user_id = $2))`,
          [input.ruleId, input.userId],
        );
        const existing = res.rows[0];
        if (existing === undefined) {
          throw new HttpError(
            404,
            RECONCILIATION_ERROR_CODES.TRANSACTION_RULE_NOT_FOUND,
            'Transaction rule not found',
          );
        }
        assertWriteRole(existing.role, 'VIEWER members cannot delete transaction rules');

        // Soft-revoke ONLY (zero DELETE SQL for qg_app least-privilege compliance)
        await client.query(
          `UPDATE public.transaction_rules
              SET is_active = false,
                  revoked_at = now(),
                  updated_at = now()
            WHERE id = $1`,
          [existing.id],
        );

        await client.query(
          `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
           VALUES ($1, 'TRANSACTION_RULE_DELETED', $2)`,
          [input.userId, input.ipHash],
        );

        return { deleted: true, ruleId: existing.id };
      }, resolvePool());
    },

    async applyRules(input: ApplyTransactionRulesInput): Promise<ApplyTransactionRulesResult> {
      return withTransaction(async (client) => {
        const ws = await queryWorkspaceContext(client, input.workspaceId, input.userId);
        assertWriteRole(ws.role, 'VIEWER members cannot apply transaction rules');

        const rulesRes = await client.query<RawRuleRow>(
          `SELECT id, workspace_id, owner_user_id, visibility, name, priority,
                  match_field, match_operator, match_pattern, direction_filter,
                  min_amount_cents, max_amount_cents, target_category, target_counterparty,
                  mark_as_internal_transfer, is_active, times_applied, created_at, updated_at
             FROM public.transaction_rules
            WHERE workspace_id = $1
              AND revoked_at IS NULL
              AND is_active = true
              AND (visibility = 'SHARED' OR (visibility = 'PRIVATE' AND owner_user_id = $2))
            ORDER BY priority ASC, created_at ASC, id ASC`,
          [input.workspaceId, input.userId],
        );
        const evaluableRules: EvaluableTransactionRule[] = rulesRes.rows.map(mapRuleRow);

        const { txs, reversedIds } = await loadVisibleTransactions(
          client,
          input.workspaceId,
          input.userId,
        );

        const matches: Array<{
          readonly transactionId: string;
          readonly ruleId: string;
          readonly ruleName: string;
          readonly description: string;
          readonly targetCategory: string;
          readonly targetCounterparty: string | null;
        }> = [];
        const ruleHitCounts = new Map<string, number>();

        for (const tx of txs) {
          if (reversedIds.has(tx.id)) {
            continue;
          }
          if (input.onlyUncategorized && tx.category !== null && tx.category.trim().length > 0) {
            continue;
          }

          const dirEntries = tx.entries.map((e) => ({
            accountType: e.accountType,
            amountCents: e.amountCents,
          }));
          const direction = deriveTransactionDirection(dirEntries);

          let primaryAmountBig = 0n;
          for (const e of tx.entries) {
            const abs = BigInt(Math.abs(e.amountCents));
            if (abs > primaryAmountBig) {
              primaryAmountBig = abs;
            }
          }
          const amountCents = parseSafeBigIntCents(primaryAmountBig, 'amount_cents');

          const match = evaluateTransactionRules(evaluableRules, {
            description: tx.description,
            customDescription: tx.customDescription,
            counterparty: tx.counterparty,
            direction,
            amountCents,
          });
          if (match === null) {
            continue;
          }

          matches.push({
            transactionId: tx.id,
            ruleId: match.ruleId,
            ruleName: match.ruleName,
            description: tx.customDescription ?? tx.description,
            targetCategory: match.targetCategory,
            targetCounterparty: match.targetCounterparty,
          });
          ruleHitCounts.set(match.ruleId, (ruleHitCounts.get(match.ruleId) ?? 0) + 1);
        }

        if (input.dryRun) {
          return {
            workspaceId: input.workspaceId,
            dryRun: true,
            matchedCount: matches.length,
            updatedCount: 0,
            matches,
          };
        }

        for (const match of matches) {
          const hasCounterparty = match.targetCounterparty !== null;
          await client.query(
            `INSERT INTO public.transaction_metadata (
               transaction_id, workspace_id, category, counterparty, updated_by_user_id, updated_at
             )
             VALUES ($1, $2, $3, $4, $5, now())
             ON CONFLICT (transaction_id) DO UPDATE
               SET category = EXCLUDED.category,
                   counterparty = CASE
                     WHEN $6 THEN EXCLUDED.counterparty
                     ELSE public.transaction_metadata.counterparty
                   END,
                   updated_by_user_id = EXCLUDED.updated_by_user_id,
                   updated_at = now()`,
            [
              match.transactionId,
              input.workspaceId,
              match.targetCategory,
              match.targetCounterparty,
              input.userId,
              hasCounterparty,
            ],
          );
        }

        for (const [ruleId, hitCount] of ruleHitCounts.entries()) {
          await client.query(
            `UPDATE public.transaction_rules
                SET times_applied = times_applied + $2,
                    updated_at = now()
              WHERE id = $1`,
            [ruleId, hitCount],
          );
        }

        await client.query(
          `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
           VALUES ($1, 'RECONCILIATION_UPDATED', $2)`,
          [input.userId, input.ipHash],
        );

        return {
          workspaceId: input.workspaceId,
          dryRun: false,
          matchedCount: matches.length,
          updatedCount: matches.length,
          matches,
        };
      }, resolvePool());
    },

    async listSubscriptions(input: ListSubscriptionsInput): Promise<ListSubscriptionsResult> {
      return withTransaction(async (client) => {
        const ws = await queryWorkspaceContext(client, input.workspaceId, input.userId);
        const transfers = await loadTransfersInternal(client, input.workspaceId, input.userId, true);
        const referenceDate = input.referenceDate ?? currentUtcIsoDate();
        return loadSubscriptionsInternal(
          client,
          input.workspaceId,
          input.userId,
          ws.role !== 'VIEWER',
          input.includeIgnored,
          referenceDate,
          transfers.txs,
          transfers.reversedIds,
          transfers.confirmedTxIds,
        );
      }, resolvePool());
    },

    async updateSubscription(input: UpdateSubscriptionInput): Promise<DetectedSubscriptionRecord> {
      return withTransaction(async (client) => {
        const res = await client.query<RawSubscriptionRow & { readonly role: WorkspaceRole }>(
          `SELECT ds.id, ds.workspace_id, ds.owner_user_id, ds.visibility, ds.normalized_merchant,
                  ds.display_name, ds.category, ds.cadence, ds.expected_amount_cents,
                  ds.previous_amount_cents, ds.price_delta_cents, ds.expected_day_of_month,
                  ds.currency, ds.status,
                  to_char(ds.last_seen_date, 'YYYY-MM-DD') AS last_seen_date,
                  to_char(ds.next_expected_date, 'YYYY-MM-DD') AS next_expected_date,
                  ds.linked_account_id,
                  wm.role
             FROM public.detected_subscriptions ds
             JOIN public.workspace_members wm
               ON wm.workspace_id = ds.workspace_id
              AND wm.user_id = $2
              AND wm.status = 'ACTIVE'
            WHERE ds.id = $1
              AND ds.revoked_at IS NULL
              AND (ds.visibility = 'SHARED' OR (ds.visibility = 'PRIVATE' AND ds.owner_user_id = $2))`,
          [input.subscriptionId, input.userId],
        );
        const existing = res.rows[0];
        if (existing === undefined) {
          throw new HttpError(
            404,
            RECONCILIATION_ERROR_CODES.SUBSCRIPTION_NOT_FOUND,
            'Subscription not found',
          );
        }
        assertWriteRole(existing.role, 'VIEWER members cannot update subscriptions');

        const cur = mapSubscriptionRow(existing);
        const nextDisplayName =
          input.displayName !== undefined
            ? sanitizeMetadataString(input.displayName, 120)
            : cur.displayName;
        const nextCategory =
          input.category !== undefined
            ? sanitizeMetadataString(input.category, 64)
            : cur.category;
        if (nextDisplayName.length === 0 || nextCategory.length === 0) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'display_name and category must contain valid non-formula characters',
          );
        }

        const nextExpected = input.expectedAmountCents ?? cur.expectedAmountCents;
        const nextDelta =
          input.expectedAmountCents !== undefined
            ? cur.previousAmountCents !== null
              ? nextExpected - cur.previousAmountCents
              : 0
            : cur.priceDeltaCents;

        const updRes = await client.query<RawSubscriptionRow>(
          `UPDATE public.detected_subscriptions
              SET status = $2,
                  display_name = $3,
                  category = $4,
                  expected_amount_cents = $5,
                  price_delta_cents = $6,
                  expected_day_of_month = $7,
                  updated_at = now()
            WHERE id = $1
            RETURNING id, workspace_id, owner_user_id, visibility, normalized_merchant,
                      display_name, category, cadence, expected_amount_cents,
                      previous_amount_cents, price_delta_cents, expected_day_of_month,
                      currency, status,
                      to_char(last_seen_date, 'YYYY-MM-DD') AS last_seen_date,
                      to_char(next_expected_date, 'YYYY-MM-DD') AS next_expected_date,
                      linked_account_id`,
          [
            cur.id,
            input.status ?? cur.status,
            nextDisplayName,
            nextCategory,
            nextExpected,
            nextDelta,
            input.expectedDayOfMonth ?? cur.expectedDayOfMonth,
          ],
        );

        await client.query(
          `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
           VALUES ($1, 'SUBSCRIPTION_UPDATED', $2)`,
          [input.userId, input.ipHash],
        );

        return mapSubscriptionRow(updRes.rows[0]!);
      }, resolvePool());
    },

    async listBudgets(input: ListCategoryBudgetsInput): Promise<ListCategoryBudgetsResult> {
      const pool = resolvePool();
      await queryWorkspaceContext(pool, input.workspaceId, input.userId);
      const transfers = await loadTransfersInternal(pool, input.workspaceId, input.userId, true);
      return loadBudgetsInternal(
        pool,
        input.workspaceId,
        input.userId,
        input.month,
        transfers.txs,
        transfers.reversedIds,
        transfers.confirmedTxIds,
      );
    },

    async upsertBudget(input: UpsertCategoryBudgetInput): Promise<EvaluatedCategoryBudget> {
      return withTransaction(async (client) => {
        const ws = await queryWorkspaceContext(client, input.workspaceId, input.ownerUserId);
        assertWriteRole(ws.role, 'VIEWER members cannot update category budgets');

        const sanitizedCategory = sanitizeMetadataString(input.category, 64);
        if (sanitizedCategory.length === 0) {
          throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid budget category');
        }

        const currency = (input.currency ?? ws.defaultCurrency).trim().toUpperCase();
        const targetMonth = input.evaluationMonth ?? currentUtcYearMonth();
        const effectiveFromMonth = input.effectiveFromMonth ?? targetMonth;
        const isActive = input.isActive ?? true;

        const existingRes =
          input.visibility === 'SHARED'
            ? await client.query<RawCategoryBudgetRow>(
                `SELECT id, workspace_id, owner_user_id, visibility, category, currency,
                        monthly_limit_cents, rollover_enabled, rollover_cap_cents,
                        effective_from_month, is_active
                   FROM public.category_budgets
                  WHERE workspace_id = $1
                    AND visibility = 'SHARED'
                    AND lower(category) = lower($2)
                    AND currency = $3
                    AND revoked_at IS NULL
                    AND is_active = true
                  LIMIT 1`,
                [input.workspaceId, sanitizedCategory, currency],
              )
            : await client.query<RawCategoryBudgetRow>(
                `SELECT id, workspace_id, owner_user_id, visibility, category, currency,
                        monthly_limit_cents, rollover_enabled, rollover_cap_cents,
                        effective_from_month, is_active
                   FROM public.category_budgets
                  WHERE workspace_id = $1
                    AND visibility = 'PRIVATE'
                    AND owner_user_id = $2
                    AND lower(category) = lower($3)
                    AND currency = $4
                    AND revoked_at IS NULL
                    AND is_active = true
                  LIMIT 1`,
                [input.workspaceId, input.ownerUserId, sanitizedCategory, currency],
              );

        let saved: RawCategoryBudgetRow;
        if (existingRes.rows[0] !== undefined) {
          const existing = existingRes.rows[0];
          const updRes = await client.query<RawCategoryBudgetRow>(
            `UPDATE public.category_budgets
                SET category = $2,
                    monthly_limit_cents = $3,
                    rollover_enabled = $4,
                    rollover_cap_cents = $5,
                    effective_from_month = $6,
                    is_active = $7,
                    revoked_at = CASE WHEN $7 THEN NULL ELSE now() END,
                    updated_at = now()
              WHERE id = $1
              RETURNING id, workspace_id, owner_user_id, visibility, category, currency,
                        monthly_limit_cents, rollover_enabled, rollover_cap_cents,
                        effective_from_month, is_active`,
            [
              existing.id,
              sanitizedCategory,
              input.monthlyLimitCents,
              input.rolloverEnabled,
              input.rolloverCapCents,
              input.effectiveFromMonth ?? existing.effective_from_month.trim(),
              isActive,
            ],
          );
          saved = updRes.rows[0]!;
        } else {
          const insRes = await client.query<RawCategoryBudgetRow>(
            `INSERT INTO public.category_budgets (
               workspace_id, owner_user_id, visibility, category, currency,
               monthly_limit_cents, rollover_enabled, rollover_cap_cents,
               effective_from_month, is_active, revoked_at
             )
             VALUES (
               $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
               CASE WHEN $10 THEN NULL ELSE now() END
             )
             RETURNING id, workspace_id, owner_user_id, visibility, category, currency,
                       monthly_limit_cents, rollover_enabled, rollover_cap_cents,
                       effective_from_month, is_active`,
            [
              input.workspaceId,
              input.ownerUserId,
              input.visibility,
              sanitizedCategory,
              currency,
              input.monthlyLimitCents,
              input.rolloverEnabled,
              input.rolloverCapCents,
              effectiveFromMonth,
              isActive,
            ],
          );
          saved = insRes.rows[0]!;
        }

        await client.query(
          `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
           VALUES ($1, 'CATEGORY_BUDGET_UPDATED', $2)`,
          [input.ownerUserId, input.ipHash],
        );

        const monthlyLimit = parseSafeBigIntCents(saved.monthly_limit_cents, 'monthly_limit_cents');
        const cap =
          saved.rollover_cap_cents === null
            ? null
            : parseSafeBigIntCents(saved.rollover_cap_cents, 'rollover_cap_cents');

        if (!saved.is_active) {
          return {
            id: saved.id,
            workspace_id: saved.workspace_id,
            owner_user_id: saved.owner_user_id,
            visibility: saved.visibility,
            category: saved.category,
            currency: saved.currency.trim(),
            monthly_limit_cents: monthlyLimit,
            rollover_enabled: saved.rollover_enabled,
            rollover_cap_cents: cap,
            effective_from_month: saved.effective_from_month.trim(),
            rollover_carryover_cents: 0,
            effective_limit_cents: monthlyLimit,
            spent_cents: 0,
            remaining_cents: monthlyLimit,
            utilization_bps: 0,
            is_over_budget: false,
            is_active: false,
          };
        }

        const transfers = await loadTransfersInternal(
          client,
          input.workspaceId,
          input.ownerUserId,
          true,
        );
        const spends = collectMonthlySpendsFromTxs(
          transfers.txs,
          transfers.reversedIds,
          transfers.confirmedTxIds,
        );
        const [evaluated] = computeCategoryRolloverBudgets(
          [
            {
              id: saved.id,
              workspaceId: saved.workspace_id,
              ownerUserId: saved.owner_user_id,
              visibility: saved.visibility,
              category: saved.category,
              currency: saved.currency.trim(),
              monthlyLimitCents: monthlyLimit,
              rolloverEnabled: saved.rollover_enabled,
              rolloverCapCents: cap,
              effectiveFromMonth: saved.effective_from_month.trim(),
              isActive: saved.is_active,
            },
          ],
          spends,
          targetMonth,
        );
        return evaluated!;
      }, resolvePool());
    },

    async getOverview(input: GetReconciliationOverviewInput): Promise<ReconciliationOverviewResult> {
      const now = input.now ?? new Date();
      const referenceDate = currentUtcIsoDate(now);

      const core = await withTransaction(async (client) => {
        const ws = await queryWorkspaceContext(client, input.workspaceId, input.userId);
        const currency = ws.defaultCurrency;

        // 1. Transfers & deduplication overlay
        const transfers = await loadTransfersInternal(
          client,
          input.workspaceId,
          input.userId,
          false,
        );

        // 2. Active rules count
        const rulesCountRes = await client.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt
             FROM public.transaction_rules
            WHERE workspace_id = $1
              AND revoked_at IS NULL
              AND is_active = true
              AND (visibility = 'SHARED' OR (visibility = 'PRIVATE' AND owner_user_id = $2))`,
          [input.workspaceId, input.userId],
        );
        const activeRulesCount = Number(rulesCountRes.rows[0]?.cnt ?? 0);

        // 3. Subscriptions
        const subscriptionsResult = await loadSubscriptionsInternal(
          client,
          input.workspaceId,
          input.userId,
          ws.role !== 'VIEWER',
          false,
          referenceDate,
          transfers.txs,
          transfers.reversedIds,
          transfers.confirmedTxIds,
        );

        // 4. Budgets
        const budgetsResult = await loadBudgetsInternal(
          client,
          input.workspaceId,
          input.userId,
          input.month,
          transfers.txs,
          transfers.reversedIds,
          transfers.confirmedTxIds,
        );
        const overBudgetCategoriesCount = budgetsResult.budgets.filter((b) => b.is_over_budget).length;

        // 5. Visible ASSET accounts (liquid vs portfolio)
        const acctsRes = await client.query<{
          id: string;
          subtype: AccountSubtype;
        }>(
          `SELECT id, subtype
             FROM public.accounts
            WHERE workspace_id = $1
              AND type = 'ASSET'
              AND currency = $2
              AND is_archived = false
              AND (visibility = 'SHARED' OR (visibility = 'PRIVATE' AND owner_user_id = $3))`,
          [input.workspaceId, currency, input.userId],
        );
        const liquidAccountIds = new Set<string>();
        const portfolioAccountIds = new Set<string>();
        for (const a of acctsRes.rows) {
          if (a.subtype === 'CHECKING' || a.subtype === 'CASH') {
            liquidAccountIds.add(a.id);
          } else if (a.subtype === 'SAVINGS' || a.subtype === 'INVESTMENT') {
            portfolioAccountIds.add(a.id);
          }
        }

        let liquidCashBig = 0n;
        const ledgerBalanceByAccount = new Map<string, bigint>();
        for (const tx of transfers.txs) {
          if (tx.currency !== currency) {
            continue;
          }
          for (const e of tx.entries) {
            const prev = ledgerBalanceByAccount.get(e.accountId) ?? 0n;
            ledgerBalanceByAccount.set(e.accountId, prev + BigInt(e.amountCents));
            if (liquidAccountIds.has(e.accountId)) {
              liquidCashBig += BigInt(e.amountCents);
            }
          }
        }

        // Pending recurring EXPENSE bills
        const recRes = await client.query<{ total: string | number }>(
          `SELECT COALESCE(SUM(amount_cents), 0)::bigint AS total
             FROM public.recurring_cashflows
            WHERE workspace_id = $1
              AND is_active = true
              AND direction = 'EXPENSE'
              AND currency = $2
              AND (visibility = 'SHARED' OR (visibility = 'PRIVATE' AND owner_user_id = $3))`,
          [input.workspaceId, currency, input.userId],
        );
        const pendingRecurringBillsCents = parseSafeBigIntCents(
          recRes.rows[0]?.total ?? 0,
          'pending_recurring_bills_cents',
        );

        // Open card statements for target month
        const stmtRes = await client.query<{ total: string | number }>(
          `SELECT COALESCE(SUM(GREATEST(cs.total_cents - cs.paid_cents, 0)), 0)::bigint AS total
             FROM public.card_statements cs
             JOIN public.credit_cards cc
               ON cc.id = cs.credit_card_id
              AND cc.workspace_id = cs.workspace_id
            WHERE cs.workspace_id = $1
              AND cs.statement_month = $2
              AND cs.status <> 'PAID'
              AND cc.currency = $3
              AND cc.is_archived = false
              AND (cc.visibility = 'SHARED' OR (cc.visibility = 'PRIVATE' AND cc.owner_user_id = $4))`,
          [input.workspaceId, input.month, currency, input.userId],
        );
        const openCardStatementsCents = parseSafeBigIntCents(
          stmtRes.rows[0]?.total ?? 0,
          'open_card_statements_cents',
        );

        // Planned monthly goal/bucket contributions
        const goalsRes = await client.query<{ total: string | number }>(
          `SELECT COALESCE(SUM(monthly_contribution_cents), 0)::bigint AS total
             FROM public.savings_goals
            WHERE workspace_id = $1
              AND is_active = true
              AND status = 'ACTIVE'
              AND currency = $2
              AND (visibility = 'SHARED' OR (visibility = 'PRIVATE' AND owner_user_id = $3))`,
          [input.workspaceId, currency, input.userId],
        );
        const plannedBucketContributionsCents = parseSafeBigIntCents(
          goalsRes.rows[0]?.total ?? 0,
          'planned_bucket_contributions_cents',
        );

        let pendingSubsCurrencyBig = 0n;
        for (const sub of subscriptionsResult.subscriptions) {
          if (
            (sub.status === 'SUGGESTED' || sub.status === 'CONFIRMED') &&
            sub.currency === currency
          ) {
            pendingSubsCurrencyBig += BigInt(
              computeMonthlyEquivalentSubscriptionCents(sub.expectedAmountCents, sub.cadence),
            );
          }
        }

        const safeToSpend = computeSafeToSpend({
          month: input.month,
          currency,
          liquidCashCents: parseSafeBigIntCents(liquidCashBig, 'liquid_cash_cents'),
          pendingRecurringBillsCents,
          pendingSubscriptionsCents: parseSafeBigIntCents(
            pendingSubsCurrencyBig,
            'pending_subscriptions_cents',
          ),
          openCardStatementsCents,
          plannedBucketContributionsCents,
        });

        // 6. Benchmarks (CDI & IPCA) from benchmark_series + fallback
        const windowMonths = buildTrailingMonths(input.month, input.months);
        const benchRes = await client.query<{
          index_code: BenchmarkIndexCode;
          year_month: string;
          monthly_rate_bps: number;
        }>(
          `SELECT index_code, year_month, monthly_rate_bps
             FROM public.benchmark_series
            WHERE year_month = ANY($1::char(7)[])`,
          [windowMonths],
        );
        const benchmarkMap = new Map<string, number>();
        for (const pt of DEFAULT_BENCHMARK_SERIES) {
          benchmarkMap.set(`${pt.indexCode}:${pt.yearMonth}`, pt.monthlyRateBps);
        }
        for (const row of benchRes.rows) {
          benchmarkMap.set(`${row.index_code}:${row.year_month.trim()}`, Number(row.monthly_rate_bps));
        }

        // Open Finance connections & reserve balances
        const ofConnRes = await client.query<{
          id: string;
          institution_name: string;
          status: OpenFinanceConnectionStatus;
          consent_expires_at: Date | string | null;
        }>(
          `SELECT id, institution_name, status, consent_expires_at
             FROM public.open_finance_connections
            WHERE workspace_id = $1
              AND revoked_at IS NULL
              AND (visibility = 'SHARED' OR (visibility = 'PRIVATE' AND owner_user_id = $2))`,
          [input.workspaceId, input.userId],
        );

        const activeConnIds = ofConnRes.rows.map((c) => c.id);
        let extraOpenFinanceReserveBig = 0n;
        if (activeConnIds.length > 0) {
          const ofLinkedRes = await client.query<{
            qg_account_id: string | null;
            external_balance_cents: string | number;
          }>(
            `SELECT qg_account_id, external_balance_cents
               FROM public.open_finance_linked_accounts
              WHERE workspace_id = $1
                AND connection_id = ANY($2::uuid[])
                AND revoked_at IS NULL
                AND currency = $3
                AND external_type IN ('RESERVE_BOX', 'INVESTMENT', 'SAVINGS')`,
            [input.workspaceId, activeConnIds, currency],
          );
          for (const linked of ofLinkedRes.rows) {
            const extBal = BigInt(
              Math.max(0, parseSafeBigIntCents(linked.external_balance_cents, 'external_balance_cents')),
            );
            const ledBal =
              linked.qg_account_id !== null
                ? (ledgerBalanceByAccount.get(linked.qg_account_id) ?? 0n)
                : 0n;
            if (extBal > ledBal) {
              extraOpenFinanceReserveBig += extBal - ledBal;
            }
          }
        }

        // Portfolio profitability computation
        const startDate = `${windowMonths[0]!}-01`;
        const endDate = lastDayOfYearMonth(input.month);
        const confirmedPeerAccountByTxId = new Map<string, string>();
        for (const link of transfers.confirmedLinks) {
          confirmedPeerAccountByTxId.set(link.outflowTransactionId, link.inflowAccountId);
          confirmedPeerAccountByTxId.set(link.inflowTransactionId, link.outflowAccountId);
        }

        let openingPortfolioBig = 0n;
        let totalNetDepositsBig = 0n;
        let totalEndingDeltaBig = 0n;
        const monthOpeningAdj = new Map<string, bigint>();
        const monthDeposits = new Map<string, bigint>();
        const monthNetDelta = new Map<string, bigint>();

        for (const tx of transfers.txs) {
          if (tx.currency !== currency || tx.effectiveDate > endDate) {
            continue;
          }
          let portfolioDelta = 0n;
          let hasEquity = false;
          let hasIncome = false;
          let hasExpense = false;
          for (const e of tx.entries) {
            if (portfolioAccountIds.has(e.accountId)) {
              portfolioDelta += BigInt(e.amountCents);
            }
            if (e.accountType === 'EQUITY') {
              hasEquity = true;
            } else if (e.accountType === 'INCOME') {
              hasIncome = true;
            } else if (e.accountType === 'EXPENSE') {
              hasExpense = true;
            }
          }

          if (portfolioDelta === 0n) {
            continue;
          }

          if (tx.effectiveDate < startDate) {
            openingPortfolioBig += portfolioDelta;
            continue;
          }

          const txMonth = tx.effectiveDate.slice(0, 7);
          if (hasEquity) {
            openingPortfolioBig += portfolioDelta;
            monthOpeningAdj.set(txMonth, (monthOpeningAdj.get(txMonth) ?? 0n) + portfolioDelta);
            continue;
          }

          totalEndingDeltaBig += portfolioDelta;
          monthNetDelta.set(txMonth, (monthNetDelta.get(txMonth) ?? 0n) + portfolioDelta);

          if (transfers.confirmedTxIds.has(tx.id)) {
            const peerAcctId = confirmedPeerAccountByTxId.get(tx.id);
            const peerIsPortfolio = peerAcctId !== undefined && portfolioAccountIds.has(peerAcctId);
            if (!peerIsPortfolio) {
              totalNetDepositsBig += portfolioDelta;
              monthDeposits.set(txMonth, (monthDeposits.get(txMonth) ?? 0n) + portfolioDelta);
            }
            continue;
          }

          if (!hasIncome && !hasExpense) {
            totalNetDepositsBig += portfolioDelta;
            monthDeposits.set(txMonth, (monthDeposits.get(txMonth) ?? 0n) + portfolioDelta);
          }
        }

        openingPortfolioBig += extraOpenFinanceReserveBig;
        const endingPortfolioBig = openingPortfolioBig + totalEndingDeltaBig;

        let runningOpeningBig = openingPortfolioBig;
        for (const ym of windowMonths) {
          runningOpeningBig -= monthOpeningAdj.get(ym) ?? 0n;
        }

        const monthlySeries: MonthlyPortfolioSeriesInput[] = [];
        for (const ym of windowMonths) {
          const openAdj = monthOpeningAdj.get(ym) ?? 0n;
          const mOpen = runningOpeningBig + openAdj;
          const mDep = monthDeposits.get(ym) ?? 0n;
          const mDelta = monthNetDelta.get(ym) ?? 0n;
          const mEnd = mOpen + mDelta;

          monthlySeries.push({
            yearMonth: ym,
            openingCents: parseSafeBigIntCents(mOpen, 'opening_cents'),
            netDepositsCents: parseSafeBigIntCents(mDep, 'net_deposits_cents'),
            endingCents: parseSafeBigIntCents(mEnd, 'ending_cents'),
            cdiBps: benchmarkMap.get(`CDI:${ym}`) ?? 82,
            ipcaBps: benchmarkMap.get(`IPCA:${ym}`) ?? 41,
          });
          runningOpeningBig = mEnd;
        }

        const profitability = computePortfolioProfitability({
          currency,
          periodMonths: input.months,
          openingPortfolioCents: parseSafeBigIntCents(openingPortfolioBig, 'opening_portfolio_cents'),
          netDepositsCents: parseSafeBigIntCents(totalNetDepositsBig, 'net_deposits_cents'),
          endingPortfolioCents: parseSafeBigIntCents(endingPortfolioBig, 'ending_portfolio_cents'),
          monthlySeries,
        });

        const ofAlertInputs = ofConnRes.rows.map((c) => {
          const expIso = toNullableIsoTimestamp(c.consent_expires_at);
          return {
            id: c.id,
            institutionName: c.institution_name,
            status: computeConsentHealth(c.status, expIso, now).health,
            consentExpiresAt: expIso,
          };
        });

        let pendingSuggestionsVolBig = 0n;
        for (const t of transfers.result.transfers) {
          if (t.status === 'SUGGESTED') {
            pendingSuggestionsVolBig += BigInt(t.amountCents);
          }
        }

        return {
          currency,
          safeToSpend,
          profitability,
          transfersResult: transfers.result,
          subscriptionsResult,
          budgetsResult,
          activeRulesCount,
          overBudgetCategoriesCount,
          ofAlertInputs,
          pendingTransferSuggestionsVolumeCents: parseSafeBigIntCents(
            pendingSuggestionsVolBig,
            'pending_transfer_suggestions_volume_cents',
          ),
        };
      }, resolvePool());

      // Containment check outside transaction (read-only)
      const containmentResp = await deps.phase3b.getContainmentPlan({
        workspaceId: input.workspaceId,
        userId: input.userId,
        month: input.month as BillingYearMonth,
        currency: core.currency,
      });

      const alerts = computeProactiveAlerts({
        workspaceId: input.workspaceId,
        creditContainment:
          containmentResp.evaluation !== null
            ? {
                month: containmentResp.evaluation.month,
                globalStatus: containmentResp.evaluation.globalStatus,
                globalUtilizationBps: containmentResp.evaluation.globalUtilizationBps,
                totalMonthCents: containmentResp.evaluation.totalMonthCents,
                globalMonthlyCeilingCents: containmentResp.evaluation.globalMonthlyCeilingCents,
              }
            : null,
        openFinanceConnections: core.ofAlertInputs,
        subscriptions: core.subscriptionsResult.subscriptions.map((s) => ({
          id: s.id,
          displayName: s.displayName,
          status: s.status,
          expectedAmountCents: s.expectedAmountCents,
          previousAmountCents: s.previousAmountCents,
          priceDeltaCents: s.priceDeltaCents,
          currency: s.currency,
        })),
        budgets: core.budgetsResult.budgets,
        pendingTransferSuggestionsCount: core.transfersResult.suggestedCount,
        pendingTransferSuggestionsVolumeCents: core.pendingTransferSuggestionsVolumeCents,
      });

      return {
        workspaceId: input.workspaceId,
        month: input.month,
        safeToSpend: core.safeToSpend,
        profitability: core.profitability,
        alerts,
        kpis: {
          deduplicatedTransfersCount: core.transfersResult.confirmedCount,
          deduplicatedVolumeCents: core.transfersResult.deduplicatedVolumeCents,
          pendingTransferSuggestionsCount: core.transfersResult.suggestedCount,
          activeRulesCount: core.activeRulesCount,
          activeSubscriptionsMonthlyCents: core.subscriptionsResult.monthlyTotalCents,
          activeSubscriptionsAnnualCents: core.subscriptionsResult.annualTotalCents,
          priceHikesCount: core.subscriptionsResult.priceHikesCount,
          overBudgetCategoriesCount: core.overBudgetCategoriesCount,
        },
      };
    },

    // ========================================================================
    // Phase 11B (Stage 11B) — Contextual Salary Sorter & Cash-Flow Sankey
    // ========================================================================

    async listPaydaySuggestions(
      input: ListPaydaySuggestionsInput,
    ): Promise<ListPaydaySuggestionsResult> {
      const pool = resolvePool();
      const ws = await queryWorkspaceContext(pool, input.workspaceId, input.userId);

      const ruleRes = await pool.query<RawPaydayRuleRow>(
        `SELECT id, workspace_id, owner_user_id, visibility, name, match_pattern,
                min_amount_cents, source_account_id, prioritize_drift, is_active,
                created_at, updated_at
           FROM public.payday_rules
          WHERE workspace_id = $1
            AND revoked_at IS NULL
            AND is_active = true
            AND (visibility = 'SHARED' OR (visibility = 'PRIVATE' AND owner_user_id = $2))
          ORDER BY CASE WHEN owner_user_id = $2 AND visibility = 'PRIVATE' THEN 0 ELSE 1 END,
                   updated_at DESC,
                   id DESC
          LIMIT 1`,
        [input.workspaceId, input.userId],
      );
      const activeRule = ruleRes.rows[0] !== undefined ? mapPaydayRuleRow(ruleRes.rows[0]) : null;

      const transfers = await loadTransfersInternal(pool, input.workspaceId, input.userId, true);

      const persistedRes = await pool.query<RawPaydaySuggestionRow>(
        `SELECT pss.id, pss.workspace_id, pss.owner_user_id, pss.visibility,
                pss.transaction_id, pss.source_account_id,
                a.name AS source_account_name,
                pss.amount_cents, pss.currency,
                to_char(pss.payday_date, 'YYYY-MM-DD') AS payday_date,
                pss.description, pss.status,
                pss.applied_execution_id, pss.applied_at
           FROM public.payday_sort_suggestions pss
           LEFT JOIN public.accounts a
             ON a.id = pss.source_account_id
            AND a.workspace_id = pss.workspace_id
          WHERE pss.workspace_id = $1
            AND (pss.visibility = 'SHARED' OR (pss.visibility = 'PRIVATE' AND pss.owner_user_id = $2))
          ORDER BY pss.payday_date DESC, pss.created_at DESC, pss.id DESC`,
        [input.workspaceId, input.userId],
      );

      const persistedByTxId = new Map<string, RawPaydaySuggestionRow>();
      for (const row of persistedRes.rows) {
        persistedByTxId.set(row.transaction_id, row);
      }

      const bucketsCache = new Map<string, readonly PaydaySortBucketInput[]>();
      const resolveBucketsForCurrency = async (
        currency: string,
      ): Promise<readonly PaydaySortBucketInput[]> => {
        const cached = bucketsCache.get(currency);
        if (cached !== undefined) {
          return cached;
        }
        const res = await deps.buckets.getBuckets({
          workspaceId: input.workspaceId,
          userId: input.userId,
          currency,
        });
        const mapped: PaydaySortBucketInput[] = res.buckets.map((b) => ({
          bucketId: b.id,
          bucketName: b.name,
          category: b.category,
          targetBps: b.targetBps,
          actualBps: b.actualBps,
          driftBps: b.driftBps,
          linkedAccountId: b.linkedAccountId,
        }));
        bucketsCache.set(currency, mapped);
        return mapped;
      };

      const computePreviewAllocations = async (
        currency: string,
        amountCents: number,
      ): Promise<{
        readonly standardAllocations: readonly PaydayAllocationLineRecord[];
        readonly driftAllocations: readonly PaydayAllocationLineRecord[];
      }> => {
        const bucketInputs = await resolveBucketsForCurrency(currency);
        if (bucketInputs.length === 0) {
          return { standardAllocations: [], driftAllocations: [] };
        }
        return {
          standardAllocations: computePaydaySortAllocation({
            amountCents,
            buckets: bucketInputs,
            prioritizeDrift: false,
          }),
          driftAllocations: computePaydaySortAllocation({
            amountCents,
            buckets: bucketInputs,
            prioritizeDrift: true,
          }),
        };
      };

      const inflows: PaydayInflowInput[] = [];
      for (const tx of transfers.txs) {
        if (transfers.reversedIds.has(tx.id)) {
          continue;
        }
        const inflow = extractPaydayInflowFromTx(tx);
        if (inflow !== null) {
          inflows.push(inflow);
        }
      }

      const liveCandidates = detectPaydayCandidates(
        inflows,
        transfers.confirmedTxIds,
        persistedRes.rows.map((r) => ({
          transactionId: r.transaction_id,
          status: r.status,
        })),
        activeRule !== null
          ? {
              minAmountCents: activeRule.minAmountCents,
              matchPattern: activeRule.matchPattern,
              sourceAccountId: activeRule.sourceAccountId,
              prioritizeDrift: activeRule.prioritizeDrift,
              isActive: activeRule.isActive,
            }
          : null,
      );

      const results: PaydaySuggestionRecord[] = [];
      const emittedTxIds = new Set<string>();

      for (const row of persistedRes.rows) {
        if (row.status === 'PENDING' && transfers.confirmedTxIds.has(row.transaction_id)) {
          continue;
        }
        if (row.status !== 'PENDING' && !input.includeHistory) {
          continue;
        }
        const amountCents = parseSafeBigIntCents(row.amount_cents, 'amount_cents');
        const currency = row.currency.trim();
        const { standardAllocations, driftAllocations } = await computePreviewAllocations(
          currency,
          amountCents,
        );
        emittedTxIds.add(row.transaction_id);
        results.push({
          id: row.id,
          workspaceId: row.workspace_id,
          transactionId: row.transaction_id,
          sourceAccountId: row.source_account_id,
          sourceAccountName: row.source_account_name ?? 'Conta origem',
          amountCents,
          currency,
          paydayDate: row.payday_date,
          description: row.description,
          status: row.status,
          appliedExecutionId: row.applied_execution_id,
          appliedAt: toNullableIsoTimestamp(row.applied_at),
          standardAllocations,
          driftAllocations,
        });
      }

      for (const cand of liveCandidates) {
        if (emittedTxIds.has(cand.transactionId)) {
          continue;
        }
        const persisted = persistedByTxId.get(cand.transactionId);
        if (persisted !== undefined) {
          continue;
        }
        const { standardAllocations, driftAllocations } = await computePreviewAllocations(
          cand.currency,
          cand.amountCents,
        );
        emittedTxIds.add(cand.transactionId);
        results.push({
          id: deterministicUuidFromKey(`payday:${input.workspaceId}:${cand.transactionId}`),
          workspaceId: input.workspaceId,
          transactionId: cand.transactionId,
          sourceAccountId: cand.sourceAccountId,
          sourceAccountName: cand.sourceAccountName,
          amountCents: cand.amountCents,
          currency: cand.currency,
          paydayDate: cand.paydayDate,
          description: cand.description,
          status: 'PENDING',
          appliedExecutionId: null,
          appliedAt: null,
          standardAllocations,
          driftAllocations,
        });
      }

      const statusRank: Record<PaydaySuggestionStatus, number> = {
        PENDING: 0,
        APPLIED: 1,
        DISMISSED: 2,
      };
      results.sort((a, b) => {
        const sDiff = statusRank[a.status] - statusRank[b.status];
        if (sDiff !== 0) {
          return sDiff;
        }
        if (a.paydayDate !== b.paydayDate) {
          return b.paydayDate.localeCompare(a.paydayDate);
        }
        if (a.amountCents !== b.amountCents) {
          return b.amountCents - a.amountCents;
        }
        return a.transactionId.localeCompare(b.transactionId);
      });

      return {
        workspaceId: ws.id,
        rule: activeRule,
        suggestions: results,
      };
    },

    async upsertPaydayRule(input: UpsertPaydayRuleInput): Promise<PaydayRuleRecord> {
      return withTransaction(async (client) => {
        const ws = await queryWorkspaceContext(client, input.workspaceId, input.ownerUserId);
        assertWriteRole(ws.role, 'VIEWER members cannot configure payday rules');

        const name = sanitizeMetadataString(input.name, 100);
        if (name.length === 0) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'Payday rule name must contain valid non-formula characters',
          );
        }

        let matchPattern: string | null = null;
        if (input.matchPattern !== null && input.matchPattern.trim().length > 0) {
          const sanitized = sanitizeMetadataString(input.matchPattern, 120);
          if (sanitized.length === 0) {
            throw new HttpError(
              400,
              'VALIDATION_ERROR',
              'match_pattern must contain valid non-formula characters',
            );
          }
          matchPattern = sanitized;
        }

        if (input.sourceAccountId !== null) {
          const acctRes = await client.query<{
            id: string;
            owner_user_id: string;
            type: AccountType;
            visibility: Visibility;
            is_archived: boolean;
          }>(
            `SELECT id, owner_user_id, type, visibility, is_archived
               FROM public.accounts
              WHERE id = $1
                AND workspace_id = $2`,
            [input.sourceAccountId, input.workspaceId],
          );
          const acct = acctRes.rows[0];
          if (
            acct === undefined ||
            (acct.visibility === 'PRIVATE' && acct.owner_user_id !== input.ownerUserId)
          ) {
            throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Source account not found');
          }
          if (acct.is_archived) {
            throw new HttpError(
              422,
              'ARCHIVED_ACCOUNT',
              'Cannot bind payday rule to an archived account',
            );
          }
          if (acct.type !== 'ASSET') {
            throw new HttpError(
              422,
              'INVALID_ACCOUNT_TYPE',
              'Payday rule source_account_id must reference an ASSET account',
            );
          }
          if (input.visibility === 'SHARED' && acct.visibility === 'PRIVATE') {
            throw new HttpError(
              422,
              'VISIBILITY_MISMATCH',
              'SHARED payday rule cannot reference a PRIVATE account',
            );
          }
        }

        const existingRes =
          input.visibility === 'SHARED'
            ? await client.query<RawPaydayRuleRow>(
                `SELECT id, workspace_id, owner_user_id, visibility, name, match_pattern,
                        min_amount_cents, source_account_id, prioritize_drift, is_active,
                        created_at, updated_at
                   FROM public.payday_rules
                  WHERE workspace_id = $1
                    AND visibility = 'SHARED'
                    AND revoked_at IS NULL
                    AND is_active = true
                  ORDER BY CASE WHEN owner_user_id = $2 THEN 0 ELSE 1 END, id ASC
                  LIMIT 1
                    FOR UPDATE`,
                [input.workspaceId, input.ownerUserId],
              )
            : await client.query<RawPaydayRuleRow>(
                `SELECT id, workspace_id, owner_user_id, visibility, name, match_pattern,
                        min_amount_cents, source_account_id, prioritize_drift, is_active,
                        created_at, updated_at
                   FROM public.payday_rules
                  WHERE workspace_id = $1
                    AND owner_user_id = $2
                    AND visibility = 'PRIVATE'
                    AND revoked_at IS NULL
                    AND is_active = true
                  LIMIT 1
                    FOR UPDATE`,
                [input.workspaceId, input.ownerUserId],
              );

        let saved: RawPaydayRuleRow;
        if (existingRes.rows[0] !== undefined) {
          const existing = existingRes.rows[0];
          const updRes = await client.query<RawPaydayRuleRow>(
            `UPDATE public.payday_rules
                SET name = $2,
                    match_pattern = $3,
                    min_amount_cents = $4,
                    source_account_id = $5,
                    prioritize_drift = $6,
                    is_active = $7,
                    revoked_at = CASE WHEN $7 THEN NULL ELSE now() END,
                    updated_at = now()
              WHERE id = $1
              RETURNING id, workspace_id, owner_user_id, visibility, name, match_pattern,
                        min_amount_cents, source_account_id, prioritize_drift, is_active,
                        created_at, updated_at`,
            [
              existing.id,
              name,
              matchPattern,
              input.minAmountCents,
              input.sourceAccountId,
              input.prioritizeDrift,
              input.isActive,
            ],
          );
          saved = updRes.rows[0]!;
        } else {
          const insRes = await client.query<RawPaydayRuleRow>(
            `INSERT INTO public.payday_rules (
               workspace_id, owner_user_id, visibility, name, match_pattern,
               min_amount_cents, source_account_id, prioritize_drift, is_active, revoked_at
             )
             VALUES (
               $1, $2, $3, $4, $5, $6, $7, $8, $9,
               CASE WHEN $9 THEN NULL ELSE now() END
             )
             RETURNING id, workspace_id, owner_user_id, visibility, name, match_pattern,
                       min_amount_cents, source_account_id, prioritize_drift, is_active,
                       created_at, updated_at`,
            [
              input.workspaceId,
              input.ownerUserId,
              input.visibility,
              name,
              matchPattern,
              input.minAmountCents,
              input.sourceAccountId,
              input.prioritizeDrift,
              input.isActive,
            ],
          );
          saved = insRes.rows[0]!;
        }

        await client.query(
          `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
           VALUES ($1, 'PAYDAY_RULE_SAVED', $2)`,
          [input.ownerUserId, input.ipHash],
        );

        return mapPaydayRuleRow(saved);
      }, resolvePool());
    },

    async applyPaydaySuggestion(
      input: ApplyPaydaySuggestionInput,
    ): Promise<ApplyPaydaySuggestionResult> {
      const pool = resolvePool();
      const ws = await queryWorkspaceContext(pool, input.workspaceId, input.userId);
      assertWriteRole(ws.role, 'VIEWER members cannot apply payday sort allocations');

      // 1. Check persisted suggestion state (fast-path idempotent replay / processed guard)
      const existingRes = await pool.query<RawPaydaySuggestionRow>(
        `SELECT pss.id, pss.workspace_id, pss.owner_user_id, pss.visibility,
                pss.transaction_id, pss.source_account_id,
                a.name AS source_account_name,
                pss.amount_cents, pss.currency,
                to_char(pss.payday_date, 'YYYY-MM-DD') AS payday_date,
                pss.description, pss.status,
                pss.applied_execution_id, pss.applied_at
           FROM public.payday_sort_suggestions pss
           LEFT JOIN public.accounts a
             ON a.id = pss.source_account_id
            AND a.workspace_id = pss.workspace_id
          WHERE pss.workspace_id = $1
            AND pss.transaction_id = $2`,
        [input.workspaceId, input.transactionId],
      );
      const existingRow = existingRes.rows[0];
      if (existingRow !== undefined) {
        if (existingRow.visibility === 'PRIVATE' && existingRow.owner_user_id !== input.userId) {
          throw new HttpError(
            404,
            PAYDAY_SORTER_ERROR_CODES.PAYDAY_SUGGESTION_NOT_FOUND,
            'Payday suggestion not found',
          );
        }
        if (existingRow.status === 'DISMISSED') {
          throw new HttpError(
            409,
            PAYDAY_SORTER_ERROR_CODES.PAYDAY_SUGGESTION_ALREADY_PROCESSED,
            'Payday suggestion has already been dismissed',
          );
        }
        if (existingRow.status === 'APPLIED') {
          const amountCents = parseSafeBigIntCents(existingRow.amount_cents, 'amount_cents');
          const currency = existingRow.currency.trim();
          const bucketsRes = await deps.buckets.getBuckets({
            workspaceId: input.workspaceId,
            userId: input.userId,
            currency,
          });
          const bucketInputs: PaydaySortBucketInput[] = bucketsRes.buckets.map((b) => ({
            bucketId: b.id,
            bucketName: b.name,
            category: b.category,
            targetBps: b.targetBps,
            actualBps: b.actualBps,
            driftBps: b.driftBps,
            linkedAccountId: b.linkedAccountId,
          }));
          const standardAllocations =
            bucketInputs.length > 0
              ? computePaydaySortAllocation({
                  amountCents,
                  buckets: bucketInputs,
                  prioritizeDrift: false,
                })
              : [];
          const driftAllocations =
            bucketInputs.length > 0
              ? computePaydaySortAllocation({
                  amountCents,
                  buckets: bucketInputs,
                  prioritizeDrift: true,
                })
              : [];
          const appliedAllocations = input.prioritizeDrift
            ? driftAllocations
            : standardAllocations;
          const executionId =
            existingRow.applied_execution_id ??
            deterministicUuidFromKey(`payday-exec:${input.workspaceId}:${input.transactionId}`);

          return {
            suggestion: {
              id: existingRow.id,
              workspaceId: existingRow.workspace_id,
              transactionId: existingRow.transaction_id,
              sourceAccountId: existingRow.source_account_id,
              sourceAccountName: existingRow.source_account_name ?? 'Conta origem',
              amountCents,
              currency,
              paydayDate: existingRow.payday_date,
              description: existingRow.description,
              status: 'APPLIED',
              appliedExecutionId: executionId,
              appliedAt: toNullableIsoTimestamp(existingRow.applied_at),
              standardAllocations,
              driftAllocations,
            },
            appliedAllocations,
            executionId,
            replayed: true,
          };
        }
      }

      // 2. Validate visible inflow transaction (plain SELECT; NEVER FOR UPDATE on ledger_transactions)
      const transfers = await loadTransfersInternal(pool, input.workspaceId, input.userId, true);
      if (
        transfers.reversedIds.has(input.transactionId) ||
        transfers.confirmedTxIds.has(input.transactionId)
      ) {
        throw new HttpError(
          404,
          PAYDAY_SORTER_ERROR_CODES.PAYDAY_SUGGESTION_NOT_FOUND,
          'Payday suggestion transaction not found',
        );
      }
      const targetTx = transfers.txs.find((t) => t.id === input.transactionId);
      if (targetTx === undefined) {
        throw new HttpError(
          404,
          PAYDAY_SORTER_ERROR_CODES.PAYDAY_SUGGESTION_NOT_FOUND,
          'Payday suggestion transaction not found',
        );
      }
      const inflow = extractPaydayInflowFromTx(targetTx);
      if (inflow === null) {
        throw new HttpError(
          404,
          PAYDAY_SORTER_ERROR_CODES.PAYDAY_SUGGESTION_NOT_FOUND,
          'Transaction is not an eligible payday inflow',
        );
      }

      // 3. Load active workspace buckets
      const bucketsRes = await deps.buckets.getBuckets({
        workspaceId: input.workspaceId,
        userId: input.userId,
        currency: inflow.currency,
      });
      if (bucketsRes.buckets.length === 0) {
        throw new HttpError(
          422,
          PAYDAY_SORTER_ERROR_CODES.PAYDAY_NO_ACTIVE_BUCKETS,
          'No active allocation buckets are configured for this workspace',
        );
      }

      const bucketInputs: PaydaySortBucketInput[] = bucketsRes.buckets.map((b) => ({
        bucketId: b.id,
        bucketName: b.name,
        category: b.category,
        targetBps: b.targetBps,
        actualBps: b.actualBps,
        driftBps: b.driftBps,
        linkedAccountId: b.linkedAccountId,
      }));

      const standardAllocations = computePaydaySortAllocation({
        amountCents: inflow.amountCents,
        buckets: bucketInputs,
        prioritizeDrift: false,
      });
      const driftAllocations = computePaydaySortAllocation({
        amountCents: inflow.amountCents,
        buckets: bucketInputs,
        prioritizeDrift: true,
      });

      let appliedAllocations: readonly PaydayAllocationLineRecord[];
      const hasCustom =
        input.customAllocations !== undefined && input.customAllocations.length > 0;
      if (hasCustom) {
        const activeById = new Map(bucketsRes.buckets.map((b) => [b.id, b]));
        const customInputs: PaydaySortBucketInput[] = [];
        for (const custom of input.customAllocations!) {
          const active = activeById.get(custom.bucketId);
          if (active === undefined) {
            throw new HttpError(
              422,
              PAYDAY_SORTER_ERROR_CODES.PAYDAY_INVALID_SPLIT_TOTAL,
              `Bucket "${custom.bucketId}" is not an active workspace allocation bucket`,
            );
          }
          customInputs.push({
            bucketId: active.id,
            bucketName: active.name,
            category: active.category,
            targetBps: custom.targetBps,
            actualBps: active.actualBps,
            driftBps: active.driftBps,
            linkedAccountId: active.linkedAccountId,
          });
        }
        try {
          appliedAllocations = computePaydaySortAllocation({
            amountCents: inflow.amountCents,
            buckets: customInputs,
            prioritizeDrift: false,
          });
        } catch (err) {
          if (err instanceof PaydaySorterError) {
            throw new HttpError(422, err.code, err.message);
          }
          throw err;
        }
      } else {
        appliedAllocations = input.prioritizeDrift ? driftAllocations : standardAllocations;
      }

      // 4. Determine whether all funded buckets have compatible active external ASSET linked accounts
      const fundedLines = appliedAllocations.filter((a) => a.allocatedCents > 0);
      const allFundedLinked =
        fundedLines.length > 0 && fundedLines.every((a) => a.linkedAccountId !== null);
      const hasExternalTarget = fundedLines.some(
        (a) => a.linkedAccountId !== null && a.linkedAccountId !== inflow.sourceAccountId,
      );
      const isExactStandardSplit =
        !hasCustom && appliedAllocations.every((a) => a.effectiveBps === a.targetBps);

      let compatibleLinkedAccounts = false;
      if (allFundedLinked && hasExternalTarget) {
        const checkIds = [
          ...new Set([
            inflow.sourceAccountId,
            ...fundedLines
              .map((a) => a.linkedAccountId)
              .filter((id): id is string => id !== null),
          ]),
        ];
        const acctsCheck = await pool.query<{
          id: string;
          owner_user_id: string;
          type: AccountType;
          currency: string;
          visibility: Visibility;
          is_archived: boolean;
        }>(
          `SELECT id, owner_user_id, type, currency, visibility, is_archived
             FROM public.accounts
            WHERE workspace_id = $1
              AND id = ANY($2::uuid[])`,
          [input.workspaceId, checkIds],
        );
        const byId = new Map(acctsCheck.rows.map((r) => [r.id, r]));
        compatibleLinkedAccounts = checkIds.every((id) => {
          const acct = byId.get(id);
          return (
            acct !== undefined &&
            !acct.is_archived &&
            acct.type === 'ASSET' &&
            acct.currency.trim() === inflow.currency &&
            (acct.visibility === 'SHARED' || acct.owner_user_id === input.userId)
          );
        });
      }

      const splitDescription =
        sanitizeMetadataString(`Distribuição Salário: ${inflow.description}`, 255) ||
        'Distribuição Salário';

      let externalExecutionId: string | null = null;
      if (compatibleLinkedAccounts && isExactStandardSplit) {
        // Delegate standard split cleanly to double-entry `buckets.applyBucketSplit`
        const splitRequestHash = computeBucketSplitRequestHash({
          workspaceId: input.workspaceId,
          sourceAccountId: inflow.sourceAccountId,
          totalCents: inflow.amountCents,
          effectiveDate: inflow.paydayDate,
          description: splitDescription,
          currency: inflow.currency,
          visibility: bucketsRes.visibility,
        });
        const splitRes = await deps.buckets.applyBucketSplit({
          workspaceId: input.workspaceId,
          ownerUserId: input.userId,
          idempotencyKey: input.idempotencyKey,
          requestHash: splitRequestHash,
          sourceAccountId: inflow.sourceAccountId,
          totalCents: inflow.amountCents,
          effectiveDate: inflow.paydayDate,
          description: splitDescription,
          currency: inflow.currency,
          visibility: bucketsRes.visibility ?? undefined,
        });
        externalExecutionId = splitRes.execution.executionId;
      }

      // 5. Atomically persist APPLIED suggestion (and post balanced ledger tx for drift/custom mode)
      const persisted = await withTransaction(async (client) => {
        const lockedExisting = await client.query<RawPaydaySuggestionRow>(
          `SELECT pss.id, pss.workspace_id, pss.owner_user_id, pss.visibility,
                  pss.transaction_id, pss.source_account_id,
                  a.name AS source_account_name,
                  pss.amount_cents, pss.currency,
                  to_char(pss.payday_date, 'YYYY-MM-DD') AS payday_date,
                  pss.description, pss.status,
                  pss.applied_execution_id, pss.applied_at
             FROM public.payday_sort_suggestions pss
             LEFT JOIN public.accounts a
               ON a.id = pss.source_account_id
              AND a.workspace_id = pss.workspace_id
            WHERE pss.workspace_id = $1
              AND pss.transaction_id = $2
              FOR UPDATE OF pss`,
          [input.workspaceId, input.transactionId],
        );

        const locked = lockedExisting.rows[0];
        if (locked !== undefined) {
          if (locked.status === 'DISMISSED') {
            throw new HttpError(
              409,
              PAYDAY_SORTER_ERROR_CODES.PAYDAY_SUGGESTION_ALREADY_PROCESSED,
              'Payday suggestion has already been dismissed',
            );
          }
          if (locked.status === 'APPLIED') {
            return {
              row: locked,
              executionId:
                locked.applied_execution_id ??
                deterministicUuidFromKey(`payday-exec:${input.workspaceId}:${input.transactionId}`),
              replayed: true,
            };
          }
        }

        let executionId =
          externalExecutionId ??
          deterministicUuidFromKey(`payday-exec:${input.workspaceId}:${input.transactionId}`);

        // Drift or custom weighted split with compatible external linked accounts:
        // Post exact balanced double-entry transfer without mutating the payday transaction.
        if (externalExecutionId === null && compatibleLinkedAccounts && !isExactStandardSplit) {
          const externalLegs: Array<{
            readonly accountId: string;
            readonly amountCents: number;
            readonly memo: string;
          }> = [];
          let netTransferredBig = 0n;

          for (const line of fundedLines) {
            if (line.linkedAccountId !== null && line.linkedAccountId !== inflow.sourceAccountId) {
              netTransferredBig += BigInt(line.allocatedCents);
              externalLegs.push({
                accountId: line.linkedAccountId,
                amountCents: line.allocatedCents,
                memo: `Balde: ${line.bucketName}`,
              });
            }
          }

          if (netTransferredBig > 0n && externalLegs.length > 0) {
            const lockAcctIds = [
              ...new Set([inflow.sourceAccountId, ...externalLegs.map((l) => l.accountId)]),
            ].sort();
            const acctRows = await client.query<{ id: string; visibility: Visibility }>(
              `SELECT id, visibility
                 FROM public.accounts
                WHERE workspace_id = $1
                  AND id = ANY($2::uuid[])
                ORDER BY id ASC
                  FOR UPDATE`,
              [input.workspaceId, lockAcctIds],
            );
            const anyPrivate = acctRows.rows.some((r) => r.visibility === 'PRIVATE');
            const txVis: Visibility =
              bucketsRes.visibility === 'PRIVATE' ||
              inflow.visibility === 'PRIVATE' ||
              anyPrivate
                ? 'PRIVATE'
                : 'SHARED';

            const entriesInput = [
              {
                accountId: inflow.sourceAccountId,
                amountCents: -parseSafeBigIntCents(netTransferredBig, 'net_transferred_cents'),
                memo: splitDescription,
              },
              ...externalLegs,
            ];

            const internalLedgerKey = deriveInternalPaydaySortLedgerKey(
              input.workspaceId,
              input.userId,
              input.idempotencyKey,
            );
            const ledgerReqHash = computeTransactionRequestHash({
              workspaceId: input.workspaceId,
              effectiveDate: inflow.paydayDate,
              description: splitDescription,
              visibility: txVis,
              reversalOfTransactionId: null,
              entries: entriesInput,
            });

            // Plain SELECT on append-only ledger_transactions (NEVER FOR UPDATE)
            const existingTxRes = await client.query<{ id: string }>(
              `SELECT id
                 FROM public.ledger_transactions
                WHERE workspace_id = $1
                  AND owner_user_id = $2
                  AND idempotency_key = $3`,
              [input.workspaceId, input.userId, internalLedgerKey],
            );
            if (existingTxRes.rows[0] !== undefined) {
              executionId = existingTxRes.rows[0].id;
            } else {
              const insTx = await client.query<{ id: string }>(
                `INSERT INTO public.ledger_transactions (
                   workspace_id, owner_user_id, idempotency_key, request_hash,
                   currency, effective_date, description, visibility
                 )
                 VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8)
                 RETURNING id`,
                [
                  input.workspaceId,
                  input.userId,
                  internalLedgerKey,
                  ledgerReqHash,
                  inflow.currency,
                  inflow.paydayDate,
                  splitDescription,
                  txVis,
                ],
              );
              const ledgerTxId = insTx.rows[0]!.id;
              for (const entry of entriesInput) {
                await client.query(
                  `INSERT INTO public.ledger_entries (
                     transaction_id, workspace_id, account_id, amount_cents, memo
                   )
                   VALUES ($1, $2, $3, $4, $5)`,
                  [ledgerTxId, input.workspaceId, entry.accountId, entry.amountCents, entry.memo],
                );
              }
              executionId = ledgerTxId;
            }
          }
        }

        const sanitizedDesc =
          sanitizeMetadataString(inflow.description, 255) || inflow.description.slice(0, 255);
        const suggestionVisibility: Visibility = inflow.visibility ?? 'PRIVATE';

        const upsertRes = await client.query<RawPaydaySuggestionRow>(
          `INSERT INTO public.payday_sort_suggestions (
             workspace_id, owner_user_id, visibility, transaction_id, source_account_id,
             amount_cents, currency, payday_date, description, status,
             applied_execution_id, applied_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, $9, 'APPLIED', $10, now())
           ON CONFLICT (workspace_id, transaction_id)
           DO UPDATE SET
             status = 'APPLIED',
             applied_execution_id = EXCLUDED.applied_execution_id,
             applied_at = EXCLUDED.applied_at,
             updated_at = now()
           RETURNING id, workspace_id, owner_user_id, visibility, transaction_id,
                     source_account_id, NULL::text AS source_account_name, amount_cents,
                     currency, to_char(payday_date, 'YYYY-MM-DD') AS payday_date,
                     description, status, applied_execution_id, applied_at`,
          [
            input.workspaceId,
            input.userId,
            suggestionVisibility,
            input.transactionId,
            inflow.sourceAccountId,
            inflow.amountCents,
            inflow.currency,
            inflow.paydayDate,
            sanitizedDesc,
            executionId,
          ],
        );

        if (input.saveAsDefaultRule) {
          const ruleVis: Visibility = suggestionVisibility;
          const existingRuleRes = await client.query<RawPaydayRuleRow>(
            ruleVis === 'SHARED'
              ? `SELECT id, workspace_id, owner_user_id, visibility, name, match_pattern,
                        min_amount_cents, source_account_id, prioritize_drift, is_active,
                        created_at, updated_at
                   FROM public.payday_rules
                  WHERE workspace_id = $1
                    AND visibility = 'SHARED'
                    AND revoked_at IS NULL
                    AND is_active = true
                  ORDER BY CASE WHEN owner_user_id = $2 THEN 0 ELSE 1 END, id ASC
                  LIMIT 1
                    FOR UPDATE`
              : `SELECT id, workspace_id, owner_user_id, visibility, name, match_pattern,
                        min_amount_cents, source_account_id, prioritize_drift, is_active,
                        created_at, updated_at
                   FROM public.payday_rules
                  WHERE workspace_id = $1
                    AND owner_user_id = $2
                    AND visibility = 'PRIVATE'
                    AND revoked_at IS NULL
                    AND is_active = true
                  LIMIT 1
                    FOR UPDATE`,
            [input.workspaceId, input.userId],
          );

          const existingRule = existingRuleRes.rows[0];
          const defaultMin = Math.max(
            1,
            Math.min(DEFAULT_PAYDAY_MIN_AMOUNT_CENTS, inflow.amountCents),
          );
          if (existingRule !== undefined) {
            await client.query(
              `UPDATE public.payday_rules
                  SET source_account_id = $2,
                      prioritize_drift = $3,
                      is_active = true,
                      revoked_at = NULL,
                      updated_at = now()
                WHERE id = $1`,
              [existingRule.id, inflow.sourceAccountId, input.prioritizeDrift],
            );
          } else {
            await client.query(
              `INSERT INTO public.payday_rules (
                 workspace_id, owner_user_id, visibility, name, match_pattern,
                 min_amount_cents, source_account_id, prioritize_drift, is_active
               )
               VALUES ($1, $2, $3, 'Salário Mensal', NULL, $4, $5, $6, true)`,
              [
                input.workspaceId,
                input.userId,
                ruleVis,
                defaultMin,
                inflow.sourceAccountId,
                input.prioritizeDrift,
              ],
            );
          }

          await client.query(
            `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
             VALUES ($1, 'PAYDAY_RULE_SAVED', $2)`,
            [input.userId, input.ipHash],
          );
        }

        await client.query(
          `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
           VALUES ($1, 'PAYDAY_SORT_APPLIED', $2)`,
          [input.userId, input.ipHash],
        );

        return {
          row: upsertRes.rows[0]!,
          executionId,
          replayed: false,
        };
      }, resolvePool());

      return {
        suggestion: {
          id: persisted.row.id,
          workspaceId: persisted.row.workspace_id,
          transactionId: persisted.row.transaction_id,
          sourceAccountId: persisted.row.source_account_id,
          sourceAccountName: inflow.sourceAccountName,
          amountCents: parseSafeBigIntCents(persisted.row.amount_cents, 'amount_cents'),
          currency: persisted.row.currency.trim(),
          paydayDate: persisted.row.payday_date,
          description: persisted.row.description,
          status: 'APPLIED',
          appliedExecutionId: persisted.executionId,
          appliedAt: toNullableIsoTimestamp(persisted.row.applied_at),
          standardAllocations,
          driftAllocations,
        },
        appliedAllocations,
        executionId: persisted.executionId,
        replayed: persisted.replayed,
      };
    },

    async dismissPaydaySuggestion(
      input: DismissPaydaySuggestionInput,
    ): Promise<PaydaySuggestionRecord> {
      const pool = resolvePool();
      await queryWorkspaceContext(pool, input.workspaceId, input.userId);

      // Load visible transactions & transfers outside lock to validate target inflow
      const transfers = await loadTransfersInternal(pool, input.workspaceId, input.userId, true);
      const targetTx = transfers.txs.find((t) => t.id === input.transactionId);
      const inflow =
        targetTx !== undefined && !transfers.reversedIds.has(targetTx.id)
          ? extractPaydayInflowFromTx(targetTx)
          : null;

      const saved = await withTransaction(async (client) => {
        const ws = await queryWorkspaceContext(client, input.workspaceId, input.userId);
        assertWriteRole(ws.role, 'VIEWER members cannot dismiss payday suggestions');

        const existingRes = await client.query<RawPaydaySuggestionRow>(
          `SELECT pss.id, pss.workspace_id, pss.owner_user_id, pss.visibility,
                  pss.transaction_id, pss.source_account_id,
                  a.name AS source_account_name,
                  pss.amount_cents, pss.currency,
                  to_char(pss.payday_date, 'YYYY-MM-DD') AS payday_date,
                  pss.description, pss.status,
                  pss.applied_execution_id, pss.applied_at
             FROM public.payday_sort_suggestions pss
             LEFT JOIN public.accounts a
               ON a.id = pss.source_account_id
              AND a.workspace_id = pss.workspace_id
            WHERE pss.workspace_id = $1
              AND pss.transaction_id = $2
              FOR UPDATE OF pss`,
          [input.workspaceId, input.transactionId],
        );

        const existing = existingRes.rows[0];
        if (existing !== undefined) {
          if (existing.visibility === 'PRIVATE' && existing.owner_user_id !== input.userId) {
            throw new HttpError(
              404,
              PAYDAY_SORTER_ERROR_CODES.PAYDAY_SUGGESTION_NOT_FOUND,
              'Payday suggestion not found',
            );
          }
          if (existing.status === 'APPLIED') {
            throw new HttpError(
              409,
              PAYDAY_SORTER_ERROR_CODES.PAYDAY_SUGGESTION_ALREADY_PROCESSED,
              'Payday suggestion has already been applied',
            );
          }
          if (existing.status === 'DISMISSED') {
            return existing;
          }
        }

        if (inflow === null) {
          throw new HttpError(
            404,
            PAYDAY_SORTER_ERROR_CODES.PAYDAY_SUGGESTION_NOT_FOUND,
            'Payday suggestion transaction not found',
          );
        }

        const sanitizedDesc =
          sanitizeMetadataString(inflow.description, 255) || inflow.description.slice(0, 255);
        const upsertRes = await client.query<RawPaydaySuggestionRow>(
          `INSERT INTO public.payday_sort_suggestions (
             workspace_id, owner_user_id, visibility, transaction_id, source_account_id,
             amount_cents, currency, payday_date, description, status,
             applied_execution_id, applied_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, $9, 'DISMISSED', NULL, NULL)
           ON CONFLICT (workspace_id, transaction_id)
           DO UPDATE SET
             status = 'DISMISSED',
             applied_execution_id = NULL,
             applied_at = NULL,
             updated_at = now()
           RETURNING id, workspace_id, owner_user_id, visibility, transaction_id,
                     source_account_id, NULL::text AS source_account_name, amount_cents,
                     currency, to_char(payday_date, 'YYYY-MM-DD') AS payday_date,
                     description, status, applied_execution_id, applied_at`,
          [
            input.workspaceId,
            input.userId,
            inflow.visibility ?? 'PRIVATE',
            input.transactionId,
            inflow.sourceAccountId,
            inflow.amountCents,
            inflow.currency,
            inflow.paydayDate,
            sanitizedDesc,
          ],
        );

        await client.query(
          `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
           VALUES ($1, 'PAYDAY_SORT_DISMISSED', $2)`,
          [input.userId, input.ipHash],
        );

        return upsertRes.rows[0]!;
      }, resolvePool());

      const amountCents = parseSafeBigIntCents(saved.amount_cents, 'amount_cents');
      const currency = saved.currency.trim();
      const bucketsRes = await deps.buckets.getBuckets({
        workspaceId: input.workspaceId,
        userId: input.userId,
        currency,
      });
      const bucketInputs: PaydaySortBucketInput[] = bucketsRes.buckets.map((b) => ({
        bucketId: b.id,
        bucketName: b.name,
        category: b.category,
        targetBps: b.targetBps,
        actualBps: b.actualBps,
        driftBps: b.driftBps,
        linkedAccountId: b.linkedAccountId,
      }));
      const standardAllocations =
        bucketInputs.length > 0
          ? computePaydaySortAllocation({
              amountCents,
              buckets: bucketInputs,
              prioritizeDrift: false,
            })
          : [];
      const driftAllocations =
        bucketInputs.length > 0
          ? computePaydaySortAllocation({
              amountCents,
              buckets: bucketInputs,
              prioritizeDrift: true,
            })
          : [];

      return {
        id: saved.id,
        workspaceId: saved.workspace_id,
        transactionId: saved.transaction_id,
        sourceAccountId: saved.source_account_id,
        sourceAccountName: saved.source_account_name ?? inflow?.sourceAccountName ?? 'Conta origem',
        amountCents,
        currency,
        paydayDate: saved.payday_date,
        description: saved.description,
        status: 'DISMISSED',
        appliedExecutionId: null,
        appliedAt: null,
        standardAllocations,
        driftAllocations,
      };
    },

    async getCashFlowSankey(
      input: GetCashFlowSankeyInput,
    ): Promise<CashFlowSankeyWorkspaceResult> {
      const pool = resolvePool();
      const ws = await queryWorkspaceContext(pool, input.workspaceId, input.userId);
      const transfers = await loadTransfersInternal(pool, input.workspaceId, input.userId, true);

      const flows = buildSankeyFlowsFromTxs(
        transfers.txs,
        transfers.reversedIds,
        ws.defaultCurrency,
        input.fromDate,
        input.toDate,
      );

      const sankey = buildCashFlowSankey({
        flows,
        confirmedTransferTxIds: transfers.confirmedTxIds,
        currency: ws.defaultCurrency,
        fromDate: input.fromDate,
        toDate: input.toDate,
      });

      return {
        workspace_id: ws.id,
        ...sankey,
      };
    },
  };
}
