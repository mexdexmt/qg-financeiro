import crypto from 'node:crypto';
import type { BillingYearMonth } from '../domain/billing-cycle';
import {
  buildCashFlowSankey,
  type CashFlowSankeyFlowInput,
} from '../domain/cashflow-sankey';
import { deriveTransactionDirection } from '../domain/notes-facets';
import { computeConsentHealth } from '../domain/open-finance';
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
  InMemoryM2InternalState,
  InMemoryMutableAccount,
  InMemoryStoredTransaction,
  InMemoryWorkspaceState,
} from './in-memory-m2-repository';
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
import type { ForecastRepository } from './m2-types';
import {
  computeBucketSplitRequestHash,
  type BucketRepository,
  type GoalRepository,
} from './m3-types';
import type { SecurityAuditAction } from './m4-types';
import type { LedgerMetadataRepository, TransactionMetadataRecord } from './m6-types';
import type { Phase3bRepositories } from './m7-types';
import type { OpenFinanceRepository } from './m9-open-finance-types';
import {
  computeTransactionRequestHash,
  parseSafeBigIntCents,
  type LedgerEntryRecord,
  type LedgerTransactionRecord,
  type Visibility,
  type WorkspaceMembership,
} from './types';

export interface InMemoryM10SharedState {
  readonly workspacesById: Map<string, InMemoryWorkspaceState>;
  readonly accountsById: Map<string, InMemoryMutableAccount>;
  readonly transactionsById: Map<string, InMemoryStoredTransaction>;
  readonly transactionIdByIdempotency: Map<string, string>;
  readonly getActiveMembershipSync: (
    workspaceId: string,
    userId: string,
  ) => WorkspaceMembership | null;
  readonly m2Internal: InMemoryM2InternalState;
  readonly forecast: ForecastRepository;
  readonly buckets: BucketRepository;
  readonly goals: GoalRepository;
  readonly getTransactionMetadata: (txId: string) => TransactionMetadataRecord | null;
  readonly ledgerMetadata: LedgerMetadataRepository;
  readonly phase3b: Phase3bRepositories;
  readonly openFinance: OpenFinanceRepository;
  readonly appendAuditLog: (
    userId: string,
    action: SecurityAuditAction,
    ipHash: string | null,
  ) => void;
}

interface StoredTransferLink {
  readonly id: string;
  readonly workspaceId: string;
  readonly outflowTransactionId: string;
  readonly inflowTransactionId: string;
  amountCents: number;
  currency: string;
  transferDate: string;
  matchConfidenceBps: number;
  status: InternalTransferStatus;
  confirmedByUserId: string | null;
  confirmedAt: string | null;
  readonly createdAt: string;
  updatedAt: string;
}

interface StoredTransactionRule {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  name: string;
  priority: number;
  matchField: RuleMatchField;
  matchOperator: RuleMatchOperator;
  matchPattern: string;
  directionFilter: RuleDirectionFilter | null;
  minAmountCents: number | null;
  maxAmountCents: number | null;
  targetCategory: string;
  targetCounterparty: string | null;
  markAsInternalTransfer: boolean;
  isActive: boolean;
  timesApplied: number;
  readonly createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
}

interface StoredDetectedSubscription {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly normalizedMerchant: string;
  displayName: string;
  category: string;
  cadence: SubscriptionCadence;
  expectedAmountCents: number;
  previousAmountCents: number | null;
  priceDeltaCents: number;
  expectedDayOfMonth: number;
  currency: string;
  status: SubscriptionStatus;
  lastSeenDate: string;
  nextExpectedDate: string;
  linkedAccountId: string | null;
  readonly createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
}

interface StoredCategoryBudget {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  category: string;
  readonly currency: string;
  monthlyLimitCents: number;
  rolloverEnabled: boolean;
  rolloverCapCents: number | null;
  effectiveFromMonth: string;
  isActive: boolean;
  readonly createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
}

interface StoredPaydayRule {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  name: string;
  matchPattern: string | null;
  minAmountCents: number;
  sourceAccountId: string | null;
  prioritizeDrift: boolean;
  isActive: boolean;
  readonly createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
}

interface StoredPaydaySuggestion {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly transactionId: string;
  readonly sourceAccountId: string;
  readonly amountCents: number;
  readonly currency: string;
  readonly paydayDate: string;
  readonly description: string;
  status: PaydaySuggestionStatus;
  appliedExecutionId: string | null;
  appliedAt: string | null;
  readonly createdAt: string;
  updatedAt: string;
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

function buildDefaultBenchmarkLookup(): Map<string, number> {
  const map = new Map<string, number>();
  for (const pt of DEFAULT_BENCHMARK_SERIES) {
    map.set(`${pt.indexCode}:${pt.yearMonth}`, pt.monthlyRateBps);
  }
  return map;
}

function lookupBenchmarkBps(
  map: ReadonlyMap<string, number>,
  indexCode: BenchmarkIndexCode,
  yearMonth: string,
): number {
  const direct = map.get(`${indexCode}:${yearMonth}`);
  if (direct !== undefined) {
    return direct;
  }
  return indexCode === 'CDI' ? 82 : 41;
}

export function createInMemoryM10ReconciliationRepository(
  state: InMemoryM10SharedState,
): ReconciliationRepository {
  const transferLinksById = new Map<string, StoredTransferLink>();
  const transferLinkIdByPair = new Map<string, string>();
  const rulesById = new Map<string, StoredTransactionRule>();
  const subscriptionsById = new Map<string, StoredDetectedSubscription>();
  const budgetsById = new Map<string, StoredCategoryBudget>();
  const paydayRulesById = new Map<string, StoredPaydayRule>();
  const paydaySuggestionsByKey = new Map<string, StoredPaydaySuggestion>();
  const benchmarkLookup = buildDefaultBenchmarkLookup();

  const paydaySuggestionKey = (workspaceId: string, txId: string): string =>
    `${workspaceId}:${txId}`;

  function mapPaydayRule(rule: StoredPaydayRule): PaydayRuleRecord {
    return {
      id: rule.id,
      workspaceId: rule.workspaceId,
      ownerUserId: rule.ownerUserId,
      visibility: rule.visibility,
      name: rule.name,
      matchPattern: rule.matchPattern,
      minAmountCents: rule.minAmountCents,
      sourceAccountId: rule.sourceAccountId,
      prioritizeDrift: rule.prioritizeDrift,
      isActive: rule.isActive,
      createdAt: rule.createdAt,
      updatedAt: rule.updatedAt,
    };
  }

  function extractPaydayInflowFromStoredTx(
    tx: InMemoryStoredTransaction['record'],
  ): PaydayInflowInput | null {
    let hasEquityOrExpense = false;
    let hasNegativeAsset = false;
    let primaryAsset: { readonly accountId: string; readonly accountName: string; readonly amountCents: number } | null =
      null;
    let firstIncomeName: string | null = null;

    for (const entry of tx.entries) {
      const acct = state.accountsById.get(entry.accountId);
      if (acct === undefined) {
        continue;
      }
      if (acct.type === 'EQUITY' || acct.type === 'EXPENSE') {
        hasEquityOrExpense = true;
      } else if (acct.type === 'INCOME') {
        if (firstIncomeName === null) {
          firstIncomeName = acct.name;
        }
      } else if (acct.type === 'ASSET') {
        if (entry.amountCents < 0) {
          hasNegativeAsset = true;
        } else if (entry.amountCents > 0) {
          if (primaryAsset === null || entry.amountCents > primaryAsset.amountCents) {
            primaryAsset = {
              accountId: acct.id,
              accountName: acct.name,
              amountCents: entry.amountCents,
            };
          }
        }
      }
    }

    if (hasEquityOrExpense || hasNegativeAsset || primaryAsset === null) {
      return null;
    }

    const meta = state.getTransactionMetadata(tx.id);
    return {
      transactionId: tx.id,
      workspaceId: tx.workspaceId,
      sourceAccountId: primaryAsset.accountId,
      sourceAccountName: primaryAsset.accountName,
      accountType: 'ASSET',
      amountCents: primaryAsset.amountCents,
      currency: tx.currency,
      paydayDate: meta?.customDate ?? tx.effectiveDate,
      description: meta?.customDescription ?? tx.description,
      category: meta?.category ?? firstIncomeName,
      counterparty: meta?.counterparty ?? null,
      visibility: tx.visibility,
    };
  }

  const transferPairKey = (workspaceId: string, outTxId: string, inTxId: string): string =>
    `${workspaceId}:${outTxId}:${inTxId}`;

  function resolveWorkspaceMember(
    workspaceId: string,
    userId: string,
  ): { readonly workspace: InMemoryWorkspaceState; readonly membership: WorkspaceMembership } {
    const workspace = state.workspacesById.get(workspaceId);
    const membership = state.getActiveMembershipSync(workspaceId, userId);
    if (workspace === undefined || membership === null) {
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
    }
    return { workspace, membership };
  }

  function assertWriteRole(membership: WorkspaceMembership, message: string): void {
    if (membership.role === 'VIEWER') {
      throw new HttpError(403, 'INSUFFICIENT_ROLE', message);
    }
  }

  function isTxVisible(
    tx: InMemoryStoredTransaction['record'],
    workspaceId: string,
    userId: string,
  ): boolean {
    if (tx.workspaceId !== workspaceId) {
      return false;
    }
    return tx.visibility === 'SHARED' || tx.ownerUserId === userId;
  }

  function getReversedTxIdsForWorkspace(workspaceId: string): Set<string> {
    const reversed = new Set<string>();
    for (const stored of state.transactionsById.values()) {
      const tx = stored.record;
      if (tx.workspaceId === workspaceId && tx.reversalOfTransactionId !== null) {
        reversed.add(tx.reversalOfTransactionId);
        reversed.add(tx.id);
      }
    }
    return reversed;
  }

  function mapRuleRecord(rule: StoredTransactionRule): TransactionRuleRecord {
    return {
      id: rule.id,
      workspaceId: rule.workspaceId,
      ownerUserId: rule.ownerUserId,
      visibility: rule.visibility,
      name: rule.name,
      priority: rule.priority,
      matchField: rule.matchField,
      matchOperator: rule.matchOperator,
      matchPattern: rule.matchPattern,
      directionFilter: rule.directionFilter,
      minAmountCents: rule.minAmountCents,
      maxAmountCents: rule.maxAmountCents,
      targetCategory: rule.targetCategory,
      targetCounterparty: rule.targetCounterparty,
      markAsInternalTransfer: rule.markAsInternalTransfer,
      isActive: rule.isActive,
      timesApplied: rule.timesApplied,
      createdAt: rule.createdAt,
      updatedAt: rule.updatedAt,
    };
  }

  function mapSubscriptionRecord(sub: StoredDetectedSubscription): DetectedSubscriptionRecord {
    return {
      id: sub.id,
      workspaceId: sub.workspaceId,
      ownerUserId: sub.ownerUserId,
      visibility: sub.visibility,
      normalizedMerchant: sub.normalizedMerchant,
      displayName: sub.displayName,
      category: sub.category,
      cadence: sub.cadence,
      expectedAmountCents: sub.expectedAmountCents,
      previousAmountCents: sub.previousAmountCents,
      priceDeltaCents: sub.priceDeltaCents,
      annualizedCostCents: computeAnnualizedSubscriptionCents(sub.expectedAmountCents, sub.cadence),
      expectedDayOfMonth: sub.expectedDayOfMonth,
      currency: sub.currency,
      status: sub.status,
      lastSeenDate: sub.lastSeenDate,
      nextExpectedDate: sub.nextExpectedDate,
      linkedAccountId: sub.linkedAccountId,
    };
  }

  function extractTransferAssetLegs(
    workspaceId: string,
    outTxId: string,
    inTxId: string,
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
    const outTx = state.transactionsById.get(outTxId)?.record;
    const inTx = state.transactionsById.get(inTxId)?.record;
    if (outTx === undefined || inTx === undefined) {
      return null;
    }
    if (outTx.workspaceId !== workspaceId || inTx.workspaceId !== workspaceId) {
      return null;
    }
    if (outTx.currency !== inTx.currency) {
      return null;
    }

    for (const outEntry of outTx.entries) {
      const outAcct = state.accountsById.get(outEntry.accountId);
      if (outAcct === undefined || outAcct.type !== 'ASSET' || outEntry.amountCents >= 0) {
        continue;
      }
      const absOut = Math.abs(outEntry.amountCents);
      for (const inEntry of inTx.entries) {
        const inAcct = state.accountsById.get(inEntry.accountId);
        if (
          inAcct === undefined ||
          inAcct.type !== 'ASSET' ||
          inEntry.amountCents <= 0 ||
          inAcct.id === outAcct.id
        ) {
          continue;
        }
        if (inEntry.amountCents === absOut) {
          const outMeta = state.getTransactionMetadata(outTx.id);
          const inMeta = state.getTransactionMetadata(inTx.id);
          return {
            outflowAccountId: outAcct.id,
            outflowAccountName: outAcct.name,
            inflowAccountId: inAcct.id,
            inflowAccountName: inAcct.name,
            outflowDescription: outMeta?.customDescription ?? outTx.description,
            inflowDescription: inMeta?.customDescription ?? inTx.description,
            amountCents: absOut,
            currency: outTx.currency,
            transferDate: outTx.effectiveDate,
          };
        }
      }
    }
    return null;
  }

  function listTransfersSync(
    workspaceId: string,
    userId: string,
    includeDismissed: boolean,
  ): {
    readonly result: ListTransfersResult;
    readonly confirmedTxIds: Set<string>;
    readonly confirmedLinks: readonly InternalTransferItemRecord[];
  } {
    const reversedIds = getReversedTxIdsForWorkspace(workspaceId);
    const persistedVisible: InternalTransferItemRecord[] = [];
    const existingPairKeys: Array<{
      readonly outflowTransactionId: string;
      readonly inflowTransactionId: string;
      readonly status: InternalTransferStatus;
    }> = [];
    const confirmedTxIds = new Set<string>();
    const confirmedLinks: InternalTransferItemRecord[] = [];

    for (const link of transferLinksById.values()) {
      if (link.workspaceId !== workspaceId) {
        continue;
      }
      const outTx = state.transactionsById.get(link.outflowTransactionId)?.record;
      const inTx = state.transactionsById.get(link.inflowTransactionId)?.record;
      if (
        outTx === undefined ||
        inTx === undefined ||
        !isTxVisible(outTx, workspaceId, userId) ||
        !isTxVisible(inTx, workspaceId, userId)
      ) {
        continue;
      }

      existingPairKeys.push({
        outflowTransactionId: link.outflowTransactionId,
        inflowTransactionId: link.inflowTransactionId,
        status: link.status,
      });

      const legs = extractTransferAssetLegs(
        workspaceId,
        link.outflowTransactionId,
        link.inflowTransactionId,
      );
      const item: InternalTransferItemRecord = {
        id: link.id,
        workspaceId: link.workspaceId,
        outflowTransactionId: link.outflowTransactionId,
        inflowTransactionId: link.inflowTransactionId,
        outflowAccountId: legs?.outflowAccountId ?? outTx.entries[0]?.accountId ?? '',
        outflowAccountName: legs?.outflowAccountName ?? 'Conta origem',
        inflowAccountId: legs?.inflowAccountId ?? inTx.entries[0]?.accountId ?? '',
        inflowAccountName: legs?.inflowAccountName ?? 'Conta destino',
        outflowDescription: legs?.outflowDescription ?? outTx.description,
        inflowDescription: legs?.inflowDescription ?? inTx.description,
        amountCents: link.amountCents,
        currency: link.currency,
        transferDate: link.transferDate,
        matchConfidenceBps: link.matchConfidenceBps,
        status: link.status,
        confirmedAt: link.confirmedAt,
      };

      if (link.status === 'CONFIRMED') {
        confirmedTxIds.add(link.outflowTransactionId);
        confirmedTxIds.add(link.inflowTransactionId);
        confirmedLinks.push(item);
      }

      if (includeDismissed || link.status !== 'DISMISSED') {
        persistedVisible.push(item);
      }
    }

    // Build live ASSET flows from visible non-reversal transactions
    const assetFlows: AssetLedgerFlowInput[] = [];
    for (const stored of state.transactionsById.values()) {
      const tx = stored.record;
      if (!isTxVisible(tx, workspaceId, userId) || reversedIds.has(tx.id)) {
        continue;
      }
      const meta = state.getTransactionMetadata(tx.id);
      for (const entry of tx.entries) {
        const acct = state.accountsById.get(entry.accountId);
        if (acct === undefined || acct.type !== 'ASSET') {
          continue;
        }
        assetFlows.push({
          transactionId: tx.id,
          workspaceId,
          accountId: acct.id,
          accountName: acct.name,
          accountType: acct.type,
          amountCents: entry.amountCents,
          currency: tx.currency,
          effectiveDate: tx.effectiveDate,
          description: meta?.customDescription ?? tx.description,
          counterparty: meta?.counterparty ?? null,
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
    };
  }

  function listSubscriptionsSync(
    workspaceId: string,
    userId: string,
    canWrite: boolean,
    includeIgnored: boolean,
    referenceDate: string,
    confirmedTxIds: ReadonlySet<string>,
  ): ListSubscriptionsResult {
    const reversedIds = getReversedTxIdsForWorkspace(workspaceId);
    const outflows: RecurringOutflowInput[] = [];

    for (const stored of state.transactionsById.values()) {
      const tx = stored.record;
      if (!isTxVisible(tx, workspaceId, userId) || reversedIds.has(tx.id)) {
        continue;
      }
      if (confirmedTxIds.has(tx.id)) {
        continue;
      }

      const dirEntries = tx.entries
        .map((e) => {
          const acct = state.accountsById.get(e.accountId);
          return acct !== undefined ? { accountType: acct.type, amountCents: e.amountCents } : null;
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);

      if (deriveTransactionDirection(dirEntries) !== 'outflow') {
        continue;
      }

      let expenseSum = 0n;
      let negAssetSum = 0n;
      let firstAssetAccountId: string | null = null;
      let firstExpenseAccountName: string | null = null;
      for (const e of tx.entries) {
        const acct = state.accountsById.get(e.accountId);
        if (acct === undefined) {
          continue;
        }
        if (acct.type === 'EXPENSE' && e.amountCents > 0) {
          expenseSum += BigInt(e.amountCents);
          if (firstExpenseAccountName === null) {
            firstExpenseAccountName = acct.name;
          }
        } else if (acct.type === 'ASSET') {
          if (firstAssetAccountId === null) {
            firstAssetAccountId = acct.id;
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

      const meta = state.getTransactionMetadata(tx.id);
      outflows.push({
        transactionId: tx.id,
        effectiveDate: meta?.customDate ?? tx.effectiveDate,
        amountCents: parseSafeBigIntCents(amountBig, 'amount_cents'),
        currency: tx.currency,
        description: meta?.customDescription ?? tx.description,
        counterparty: meta?.counterparty ?? null,
        category: meta?.category ?? firstExpenseAccountName,
        accountId: firstAssetAccountId,
        visibility: tx.visibility,
        isInternalTransfer: false,
      });
    }

    const visiblePersisted: StoredDetectedSubscription[] = [];
    for (const sub of subscriptionsById.values()) {
      if (
        sub.workspaceId === workspaceId &&
        sub.revokedAt === null &&
        (sub.visibility === 'SHARED' || sub.ownerUserId === userId)
      ) {
        visiblePersisted.push(sub);
      }
    }

    const detected = detectRecurringSubscriptions(
      outflows,
      visiblePersisted.map((s) => ({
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

    const nowIso = new Date().toISOString();
    const persistedByMerchant = new Map<string, StoredDetectedSubscription>();
    for (const sub of visiblePersisted) {
      persistedByMerchant.set(sub.normalizedMerchant, sub);
    }

    const ephemeralForViewer: DetectedSubscriptionRecord[] = [];

    for (const cand of detected) {
      const existing = persistedByMerchant.get(cand.normalizedMerchant);
      if (existing !== undefined) {
        if (canWrite && (existing.status === 'SUGGESTED' || cand.lastSeenDate > existing.lastSeenDate)) {
          existing.cadence = cand.cadence;
          existing.expectedAmountCents = cand.expectedAmountCents;
          existing.previousAmountCents = cand.previousAmountCents;
          existing.priceDeltaCents = cand.priceDeltaCents;
          existing.expectedDayOfMonth = cand.expectedDayOfMonth;
          existing.lastSeenDate = cand.lastSeenDate;
          existing.nextExpectedDate = cand.nextExpectedDate;
          existing.updatedAt = nowIso;
        }
      } else if (canWrite) {
        const created: StoredDetectedSubscription = {
          id: crypto.randomUUID(),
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
          expectedDayOfMonth: cand.expectedDayOfMonth,
          currency: cand.currency,
          status: 'SUGGESTED',
          lastSeenDate: cand.lastSeenDate,
          nextExpectedDate: cand.nextExpectedDate,
          linkedAccountId: cand.linkedAccountId,
          createdAt: nowIso,
          updatedAt: nowIso,
          revokedAt: null,
        };
        subscriptionsById.set(created.id, created);
        persistedByMerchant.set(created.normalizedMerchant, created);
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

    const allRecords: DetectedSubscriptionRecord[] = [
      ...[...persistedByMerchant.values()].map(mapSubscriptionRecord),
      ...ephemeralForViewer,
    ];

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

  function collectMonthlyCategorySpendsSync(
    workspaceId: string,
    userId: string,
    confirmedTxIds: ReadonlySet<string>,
  ): MonthlyCategorySpendInput[] {
    const reversedIds = getReversedTxIdsForWorkspace(workspaceId);
    const spends: MonthlyCategorySpendInput[] = [];

    for (const stored of state.transactionsById.values()) {
      const tx = stored.record;
      if (
        !isTxVisible(tx, workspaceId, userId) ||
        reversedIds.has(tx.id) ||
        confirmedTxIds.has(tx.id)
      ) {
        continue;
      }

      const dirEntries = tx.entries
        .map((e) => {
          const acct = state.accountsById.get(e.accountId);
          return acct !== undefined ? { accountType: acct.type, amountCents: e.amountCents } : null;
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);

      if (deriveTransactionDirection(dirEntries) !== 'outflow') {
        continue;
      }

      let expenseSum = 0n;
      let negAssetSum = 0n;
      let fallbackExpenseName: string | null = null;
      for (const e of tx.entries) {
        const acct = state.accountsById.get(e.accountId);
        if (acct === undefined) {
          continue;
        }
        if (acct.type === 'EXPENSE' && e.amountCents > 0) {
          expenseSum += BigInt(e.amountCents);
          if (fallbackExpenseName === null) {
            fallbackExpenseName = acct.name;
          }
        } else if (acct.type === 'ASSET' && e.amountCents < 0) {
          negAssetSum += BigInt(-e.amountCents);
        }
      }

      const amountBig = expenseSum > 0n ? expenseSum : negAssetSum;
      if (amountBig <= 0n) {
        continue;
      }

      const meta = state.getTransactionMetadata(tx.id);
      const effectiveCategory =
        meta?.category !== undefined && meta.category !== null && meta.category.trim().length > 0
          ? meta.category.trim()
          : fallbackExpenseName;
      if (effectiveCategory === null) {
        continue;
      }

      const effectiveDate = meta?.customDate ?? tx.effectiveDate;
      spends.push({
        yearMonth: effectiveDate.slice(0, 7),
        category: effectiveCategory,
        currency: tx.currency,
        spentCents: parseSafeBigIntCents(amountBig, 'spent_cents'),
      });
    }

    return spends;
  }

  function listBudgetsSync(
    workspaceId: string,
    userId: string,
    month: string,
    confirmedTxIds: ReadonlySet<string>,
  ): ListCategoryBudgetsResult {
    const activeConfigs: CategoryBudgetConfigInput[] = [];
    for (const b of budgetsById.values()) {
      if (
        b.workspaceId === workspaceId &&
        b.revokedAt === null &&
        b.isActive &&
        (b.visibility === 'SHARED' || b.ownerUserId === userId)
      ) {
        activeConfigs.push({
          id: b.id,
          workspaceId: b.workspaceId,
          ownerUserId: b.ownerUserId,
          visibility: b.visibility,
          category: b.category,
          currency: b.currency,
          monthlyLimitCents: b.monthlyLimitCents,
          rolloverEnabled: b.rolloverEnabled,
          rolloverCapCents: b.rolloverCapCents,
          effectiveFromMonth: b.effectiveFromMonth,
          isActive: b.isActive,
        });
      }
    }

    const spends = collectMonthlyCategorySpendsSync(workspaceId, userId, confirmedTxIds);
    const evaluated = computeCategoryRolloverBudgets(activeConfigs, spends, month);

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
      resolveWorkspaceMember(input.workspaceId, input.userId);
      return listTransfersSync(input.workspaceId, input.userId, input.includeDismissed).result;
    },

    async confirmTransfer(input: ConfirmTransferInput): Promise<InternalTransferItemRecord> {
      const { membership } = resolveWorkspaceMember(input.workspaceId, input.userId);
      assertWriteRole(membership, 'VIEWER members cannot reconcile internal transfers');

      if (input.outflowTransactionId === input.inflowTransactionId) {
        throw new HttpError(
          422,
          RECONCILIATION_ERROR_CODES.TRANSFER_INVALID_PAIR,
          'Outflow and inflow transactions must be distinct',
        );
      }

      const outTx = state.transactionsById.get(input.outflowTransactionId)?.record;
      const inTx = state.transactionsById.get(input.inflowTransactionId)?.record;
      if (
        outTx === undefined ||
        inTx === undefined ||
        !isTxVisible(outTx, input.workspaceId, input.userId) ||
        !isTxVisible(inTx, input.workspaceId, input.userId)
      ) {
        throw new HttpError(
          404,
          RECONCILIATION_ERROR_CODES.TRANSFER_LINK_NOT_FOUND,
          'Transfer transaction pair not found',
        );
      }

      const legs = extractTransferAssetLegs(
        input.workspaceId,
        input.outflowTransactionId,
        input.inflowTransactionId,
      );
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

      const nowIso = new Date().toISOString();
      const nextStatus: InternalTransferStatus =
        input.action === 'CONFIRM' ? 'CONFIRMED' : 'DISMISSED';
      const pairKey = transferPairKey(
        input.workspaceId,
        input.outflowTransactionId,
        input.inflowTransactionId,
      );

      const existingId = transferLinkIdByPair.get(pairKey);
      let stored: StoredTransferLink;
      if (existingId !== undefined) {
        stored = transferLinksById.get(existingId)!;
        stored.amountCents = legs.amountCents;
        stored.currency = legs.currency;
        stored.transferDate = legs.transferDate;
        stored.matchConfidenceBps = confidenceBps;
        stored.status = nextStatus;
        stored.confirmedByUserId = input.userId;
        stored.confirmedAt = nextStatus === 'CONFIRMED' ? nowIso : null;
        stored.updatedAt = nowIso;
      } else {
        stored = {
          id: crypto.randomUUID(),
          workspaceId: input.workspaceId,
          outflowTransactionId: input.outflowTransactionId,
          inflowTransactionId: input.inflowTransactionId,
          amountCents: legs.amountCents,
          currency: legs.currency,
          transferDate: legs.transferDate,
          matchConfidenceBps: confidenceBps,
          status: nextStatus,
          confirmedByUserId: input.userId,
          confirmedAt: nextStatus === 'CONFIRMED' ? nowIso : null,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        transferLinksById.set(stored.id, stored);
        transferLinkIdByPair.set(pairKey, stored.id);
      }

      state.appendAuditLog(input.userId, 'RECONCILIATION_UPDATED', input.ipHash);

      return {
        id: stored.id,
        workspaceId: stored.workspaceId,
        outflowTransactionId: stored.outflowTransactionId,
        inflowTransactionId: stored.inflowTransactionId,
        outflowAccountId: legs.outflowAccountId,
        outflowAccountName: legs.outflowAccountName,
        inflowAccountId: legs.inflowAccountId,
        inflowAccountName: legs.inflowAccountName,
        outflowDescription: legs.outflowDescription,
        inflowDescription: legs.inflowDescription,
        amountCents: stored.amountCents,
        currency: stored.currency,
        transferDate: stored.transferDate,
        matchConfidenceBps: stored.matchConfidenceBps,
        status: stored.status,
        confirmedAt: stored.confirmedAt,
      };
    },

    async listRules(input: ListRulesInput): Promise<TransactionRuleRecord[]> {
      resolveWorkspaceMember(input.workspaceId, input.userId);
      const visible: StoredTransactionRule[] = [];
      for (const rule of rulesById.values()) {
        if (
          rule.workspaceId === input.workspaceId &&
          rule.revokedAt === null &&
          (rule.visibility === 'SHARED' || rule.ownerUserId === input.userId)
        ) {
          visible.push(rule);
        }
      }
      visible.sort((a, b) => {
        if (a.priority !== b.priority) {
          return a.priority - b.priority;
        }
        if (a.createdAt !== b.createdAt) {
          return a.createdAt.localeCompare(b.createdAt);
        }
        return a.id.localeCompare(b.id);
      });
      return visible.map(mapRuleRecord);
    },

    async createRule(input: CreateTransactionRuleInput): Promise<TransactionRuleRecord> {
      const { membership } = resolveWorkspaceMember(input.workspaceId, input.ownerUserId);
      assertWriteRole(membership, 'VIEWER members cannot create transaction rules');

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

      const nowIso = new Date().toISOString();
      const created: StoredTransactionRule = {
        id: crypto.randomUUID(),
        workspaceId: input.workspaceId,
        ownerUserId: input.ownerUserId,
        visibility: input.visibility,
        name,
        priority: input.priority,
        matchField: input.matchField,
        matchOperator: input.matchOperator,
        matchPattern,
        directionFilter: input.directionFilter,
        minAmountCents: input.minAmountCents,
        maxAmountCents: input.maxAmountCents,
        targetCategory,
        targetCounterparty,
        markAsInternalTransfer: input.markAsInternalTransfer,
        isActive: true,
        timesApplied: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
        revokedAt: null,
      };
      rulesById.set(created.id, created);
      state.appendAuditLog(input.ownerUserId, 'TRANSACTION_RULE_CREATED', input.ipHash);
      return mapRuleRecord(created);
    },

    async updateRule(input: UpdateTransactionRuleInput): Promise<TransactionRuleRecord> {
      const existing = rulesById.get(input.ruleId);
      if (existing === undefined || existing.revokedAt !== null) {
        throw new HttpError(
          404,
          RECONCILIATION_ERROR_CODES.TRANSACTION_RULE_NOT_FOUND,
          'Transaction rule not found',
        );
      }
      const membership = state.getActiveMembershipSync(existing.workspaceId, input.userId);
      if (
        membership === null ||
        (existing.visibility === 'PRIVATE' && existing.ownerUserId !== input.userId)
      ) {
        throw new HttpError(
          404,
          RECONCILIATION_ERROR_CODES.TRANSACTION_RULE_NOT_FOUND,
          'Transaction rule not found',
        );
      }
      assertWriteRole(membership, 'VIEWER members cannot update transaction rules');

      const nextMin =
        input.minAmountCents !== undefined ? input.minAmountCents : existing.minAmountCents;
      const nextMax =
        input.maxAmountCents !== undefined ? input.maxAmountCents : existing.maxAmountCents;
      if (nextMin !== null && nextMax !== null && nextMin > nextMax) {
        throw new HttpError(
          400,
          'VALIDATION_ERROR',
          'min_amount_cents cannot exceed max_amount_cents',
        );
      }

      if (input.name !== undefined) {
        const sanitized = sanitizeMetadataString(input.name, 100);
        if (sanitized.length === 0) {
          throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid rule name');
        }
        existing.name = sanitized;
      }
      if (input.priority !== undefined) {
        existing.priority = input.priority;
      }
      if (input.matchField !== undefined) {
        existing.matchField = input.matchField;
      }
      if (input.matchOperator !== undefined) {
        existing.matchOperator = input.matchOperator;
      }
      if (input.matchPattern !== undefined) {
        const sanitized = sanitizeMetadataString(input.matchPattern, 120);
        if (sanitized.length === 0) {
          throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid match_pattern');
        }
        existing.matchPattern = sanitized;
      }
      if (input.directionFilter !== undefined) {
        existing.directionFilter = input.directionFilter;
      }
      if (input.minAmountCents !== undefined) {
        existing.minAmountCents = input.minAmountCents;
      }
      if (input.maxAmountCents !== undefined) {
        existing.maxAmountCents = input.maxAmountCents;
      }
      if (input.targetCategory !== undefined) {
        const sanitized = sanitizeMetadataString(input.targetCategory, 64);
        if (sanitized.length === 0) {
          throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid target_category');
        }
        existing.targetCategory = sanitized;
      }
      if (input.targetCounterparty !== undefined) {
        existing.targetCounterparty =
          input.targetCounterparty !== null
            ? sanitizeMetadataString(input.targetCounterparty, 120) || null
            : null;
      }
      if (input.markAsInternalTransfer !== undefined) {
        existing.markAsInternalTransfer = input.markAsInternalTransfer;
      }
      if (input.isActive !== undefined) {
        existing.isActive = input.isActive;
      }
      existing.updatedAt = new Date().toISOString();

      state.appendAuditLog(input.userId, 'TRANSACTION_RULE_UPDATED', input.ipHash);
      return mapRuleRecord(existing);
    },

    async deleteRule(
      input: DeleteTransactionRuleInput,
    ): Promise<{ readonly deleted: true; readonly ruleId: string }> {
      const existing = rulesById.get(input.ruleId);
      if (existing === undefined || existing.revokedAt !== null) {
        throw new HttpError(
          404,
          RECONCILIATION_ERROR_CODES.TRANSACTION_RULE_NOT_FOUND,
          'Transaction rule not found',
        );
      }
      const membership = state.getActiveMembershipSync(existing.workspaceId, input.userId);
      if (
        membership === null ||
        (existing.visibility === 'PRIVATE' && existing.ownerUserId !== input.userId)
      ) {
        throw new HttpError(
          404,
          RECONCILIATION_ERROR_CODES.TRANSACTION_RULE_NOT_FOUND,
          'Transaction rule not found',
        );
      }
      assertWriteRole(membership, 'VIEWER members cannot delete transaction rules');

      const nowIso = new Date().toISOString();
      existing.isActive = false;
      existing.revokedAt = nowIso;
      existing.updatedAt = nowIso;

      state.appendAuditLog(input.userId, 'TRANSACTION_RULE_DELETED', input.ipHash);
      return { deleted: true, ruleId: existing.id };
    },

    async applyRules(input: ApplyTransactionRulesInput): Promise<ApplyTransactionRulesResult> {
      const { membership } = resolveWorkspaceMember(input.workspaceId, input.userId);
      assertWriteRole(membership, 'VIEWER members cannot apply transaction rules');

      const evaluableRules: EvaluableTransactionRule[] = [];
      for (const rule of rulesById.values()) {
        if (
          rule.workspaceId === input.workspaceId &&
          rule.revokedAt === null &&
          rule.isActive &&
          (rule.visibility === 'SHARED' || rule.ownerUserId === input.userId)
        ) {
          evaluableRules.push(rule);
        }
      }

      const reversedIds = getReversedTxIdsForWorkspace(input.workspaceId);
      const visibleTxs = [...state.transactionsById.values()]
        .map((s) => s.record)
        .filter((tx) => isTxVisible(tx, input.workspaceId, input.userId) && !reversedIds.has(tx.id))
        .sort((a, b) => {
          if (a.effectiveDate !== b.effectiveDate) {
            return b.effectiveDate.localeCompare(a.effectiveDate);
          }
          if (a.createdAt !== b.createdAt) {
            return b.createdAt.localeCompare(a.createdAt);
          }
          return b.id.localeCompare(a.id);
        });

      const matches: Array<{
        readonly transactionId: string;
        readonly ruleId: string;
        readonly ruleName: string;
        readonly description: string;
        readonly targetCategory: string;
        readonly targetCounterparty: string | null;
      }> = [];

      const ruleHitCounts = new Map<string, number>();

      for (const tx of visibleTxs) {
        const meta = state.getTransactionMetadata(tx.id);
        if (
          input.onlyUncategorized &&
          meta !== null &&
          meta.category !== null &&
          meta.category.trim().length > 0
        ) {
          continue;
        }

        const dirEntries = tx.entries
          .map((e) => {
            const acct = state.accountsById.get(e.accountId);
            return acct !== undefined ? { accountType: acct.type, amountCents: e.amountCents } : null;
          })
          .filter((x): x is NonNullable<typeof x> => x !== null);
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
          customDescription: meta?.customDescription ?? null,
          counterparty: meta?.counterparty ?? null,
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
          description: meta?.customDescription ?? tx.description,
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

      const nowIso = new Date().toISOString();
      for (const match of matches) {
        await state.ledgerMetadata.upsertMetadata({
          transactionId: match.transactionId,
          userId: input.userId,
          category: match.targetCategory,
          ...(match.targetCounterparty !== null ? { counterparty: match.targetCounterparty } : {}),
          ipHash: input.ipHash,
        });
      }

      for (const [ruleId, hitCount] of ruleHitCounts.entries()) {
        const storedRule = rulesById.get(ruleId);
        if (storedRule !== undefined) {
          storedRule.timesApplied += hitCount;
          storedRule.updatedAt = nowIso;
        }
      }

      state.appendAuditLog(input.userId, 'RECONCILIATION_UPDATED', input.ipHash);

      return {
        workspaceId: input.workspaceId,
        dryRun: false,
        matchedCount: matches.length,
        updatedCount: matches.length,
        matches,
      };
    },

    async listSubscriptions(input: ListSubscriptionsInput): Promise<ListSubscriptionsResult> {
      const { membership } = resolveWorkspaceMember(input.workspaceId, input.userId);
      const { confirmedTxIds } = listTransfersSync(input.workspaceId, input.userId, true);
      const referenceDate = input.referenceDate ?? currentUtcIsoDate();
      return listSubscriptionsSync(
        input.workspaceId,
        input.userId,
        membership.role !== 'VIEWER',
        input.includeIgnored,
        referenceDate,
        confirmedTxIds,
      );
    },

    async updateSubscription(input: UpdateSubscriptionInput): Promise<DetectedSubscriptionRecord> {
      const existing = subscriptionsById.get(input.subscriptionId);
      if (existing === undefined || existing.revokedAt !== null) {
        throw new HttpError(
          404,
          RECONCILIATION_ERROR_CODES.SUBSCRIPTION_NOT_FOUND,
          'Subscription not found',
        );
      }
      const membership = state.getActiveMembershipSync(existing.workspaceId, input.userId);
      if (
        membership === null ||
        (existing.visibility === 'PRIVATE' && existing.ownerUserId !== input.userId)
      ) {
        throw new HttpError(
          404,
          RECONCILIATION_ERROR_CODES.SUBSCRIPTION_NOT_FOUND,
          'Subscription not found',
        );
      }
      assertWriteRole(membership, 'VIEWER members cannot update subscriptions');

      if (input.status !== undefined) {
        existing.status = input.status;
      }
      if (input.displayName !== undefined) {
        const sanitized = sanitizeMetadataString(input.displayName, 120);
        if (sanitized.length === 0) {
          throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid display_name');
        }
        existing.displayName = sanitized;
      }
      if (input.category !== undefined) {
        const sanitized = sanitizeMetadataString(input.category, 64);
        if (sanitized.length === 0) {
          throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid category');
        }
        existing.category = sanitized;
      }
      if (input.expectedAmountCents !== undefined) {
        existing.expectedAmountCents = input.expectedAmountCents;
        existing.priceDeltaCents =
          existing.previousAmountCents !== null
            ? input.expectedAmountCents - existing.previousAmountCents
            : 0;
      }
      if (input.expectedDayOfMonth !== undefined) {
        existing.expectedDayOfMonth = input.expectedDayOfMonth;
      }
      existing.updatedAt = new Date().toISOString();

      state.appendAuditLog(input.userId, 'SUBSCRIPTION_UPDATED', input.ipHash);
      return mapSubscriptionRecord(existing);
    },

    async listBudgets(input: ListCategoryBudgetsInput): Promise<ListCategoryBudgetsResult> {
      resolveWorkspaceMember(input.workspaceId, input.userId);
      const { confirmedTxIds } = listTransfersSync(input.workspaceId, input.userId, true);
      return listBudgetsSync(input.workspaceId, input.userId, input.month, confirmedTxIds);
    },

    async upsertBudget(input: UpsertCategoryBudgetInput): Promise<EvaluatedCategoryBudget> {
      const { workspace, membership } = resolveWorkspaceMember(
        input.workspaceId,
        input.ownerUserId,
      );
      assertWriteRole(membership, 'VIEWER members cannot update category budgets');

      const sanitizedCategory = sanitizeMetadataString(input.category, 64);
      if (sanitizedCategory.length === 0) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid budget category');
      }

      const currency = (input.currency ?? workspace.defaultCurrency).trim().toUpperCase();
      const targetMonth = input.evaluationMonth ?? currentUtcYearMonth();
      const effectiveFromMonth = input.effectiveFromMonth ?? targetMonth;
      const isActive = input.isActive ?? true;
      const lowerCat = sanitizedCategory.toLowerCase();
      const nowIso = new Date().toISOString();

      let existing: StoredCategoryBudget | undefined;
      for (const b of budgetsById.values()) {
        if (
          b.workspaceId === input.workspaceId &&
          b.revokedAt === null &&
          b.isActive &&
          b.visibility === input.visibility &&
          b.currency === currency &&
          b.category.toLowerCase() === lowerCat &&
          (input.visibility === 'SHARED' || b.ownerUserId === input.ownerUserId)
        ) {
          existing = b;
          break;
        }
      }

      let stored: StoredCategoryBudget;
      if (existing !== undefined) {
        existing.category = sanitizedCategory;
        existing.monthlyLimitCents = input.monthlyLimitCents;
        existing.rolloverEnabled = input.rolloverEnabled;
        existing.rolloverCapCents = input.rolloverCapCents;
        if (input.effectiveFromMonth !== undefined) {
          existing.effectiveFromMonth = input.effectiveFromMonth;
        }
        existing.isActive = isActive;
        existing.revokedAt = isActive ? null : nowIso;
        existing.updatedAt = nowIso;
        stored = existing;
      } else {
        stored = {
          id: crypto.randomUUID(),
          workspaceId: input.workspaceId,
          ownerUserId: input.ownerUserId,
          visibility: input.visibility,
          category: sanitizedCategory,
          currency,
          monthlyLimitCents: input.monthlyLimitCents,
          rolloverEnabled: input.rolloverEnabled,
          rolloverCapCents: input.rolloverCapCents,
          effectiveFromMonth,
          isActive,
          createdAt: nowIso,
          updatedAt: nowIso,
          revokedAt: isActive ? null : nowIso,
        };
        budgetsById.set(stored.id, stored);
      }

      state.appendAuditLog(input.ownerUserId, 'CATEGORY_BUDGET_UPDATED', input.ipHash);

      if (!stored.isActive) {
        return {
          id: stored.id,
          workspace_id: stored.workspaceId,
          owner_user_id: stored.ownerUserId,
          visibility: stored.visibility,
          category: stored.category,
          currency: stored.currency,
          monthly_limit_cents: stored.monthlyLimitCents,
          rollover_enabled: stored.rolloverEnabled,
          rollover_cap_cents: stored.rolloverCapCents,
          effective_from_month: stored.effectiveFromMonth,
          rollover_carryover_cents: 0,
          effective_limit_cents: stored.monthlyLimitCents,
          spent_cents: 0,
          remaining_cents: stored.monthlyLimitCents,
          utilization_bps: 0,
          is_over_budget: false,
          is_active: false,
        };
      }

      const { confirmedTxIds } = listTransfersSync(input.workspaceId, input.ownerUserId, true);
      const spends = collectMonthlyCategorySpendsSync(
        input.workspaceId,
        input.ownerUserId,
        confirmedTxIds,
      );
      const [evaluated] = computeCategoryRolloverBudgets(
        [
          {
            id: stored.id,
            workspaceId: stored.workspaceId,
            ownerUserId: stored.ownerUserId,
            visibility: stored.visibility,
            category: stored.category,
            currency: stored.currency,
            monthlyLimitCents: stored.monthlyLimitCents,
            rolloverEnabled: stored.rolloverEnabled,
            rolloverCapCents: stored.rolloverCapCents,
            effectiveFromMonth: stored.effectiveFromMonth,
            isActive: stored.isActive,
          },
        ],
        spends,
        targetMonth,
      );
      return evaluated!;
    },

    async getOverview(input: GetReconciliationOverviewInput): Promise<ReconciliationOverviewResult> {
      const { workspace, membership } = resolveWorkspaceMember(input.workspaceId, input.userId);
      const currency = workspace.defaultCurrency;
      const now = input.now ?? new Date();
      const referenceDate = currentUtcIsoDate(now);

      // 1. Transfers & confirmed deduplication overlay
      const {
        result: transfersResult,
        confirmedTxIds,
        confirmedLinks,
      } = listTransfersSync(input.workspaceId, input.userId, false);

      // 2. Active categorization rules count
      let activeRulesCount = 0;
      for (const rule of rulesById.values()) {
        if (
          rule.workspaceId === input.workspaceId &&
          rule.revokedAt === null &&
          rule.isActive &&
          (rule.visibility === 'SHARED' || rule.ownerUserId === input.userId)
        ) {
          activeRulesCount += 1;
        }
      }

      // 3. Subscriptions radar
      const subscriptionsResult = listSubscriptionsSync(
        input.workspaceId,
        input.userId,
        membership.role !== 'VIEWER',
        false,
        referenceDate,
        confirmedTxIds,
      );

      // 4. Category rollover budgets
      const budgetsResult = listBudgetsSync(
        input.workspaceId,
        input.userId,
        input.month,
        confirmedTxIds,
      );
      const overBudgetCategoriesCount = budgetsResult.budgets.filter((b) => b.is_over_budget).length;

      // 5. Safe-to-Spend inputs
      const liquidAccountIds = new Set<string>();
      const portfolioAccountIds = new Set<string>();
      for (const acct of state.accountsById.values()) {
        if (
          acct.workspaceId !== input.workspaceId ||
          acct.isArchived ||
          acct.currency !== currency ||
          acct.type !== 'ASSET'
        ) {
          continue;
        }
        if (acct.visibility === 'PRIVATE' && acct.ownerUserId !== input.userId) {
          continue;
        }
        if (acct.subtype === 'CHECKING' || acct.subtype === 'CASH') {
          liquidAccountIds.add(acct.id);
        } else if (acct.subtype === 'SAVINGS' || acct.subtype === 'INVESTMENT') {
          portfolioAccountIds.add(acct.id);
        }
      }

      let liquidCashBig = 0n;
      const ledgerBalanceByAccount = new Map<string, bigint>();
      for (const stored of state.transactionsById.values()) {
        const tx = stored.record;
        if (!isTxVisible(tx, input.workspaceId, input.userId) || tx.currency !== currency) {
          continue;
        }
        for (const entry of tx.entries) {
          const prev = ledgerBalanceByAccount.get(entry.accountId) ?? 0n;
          ledgerBalanceByAccount.set(entry.accountId, prev + BigInt(entry.amountCents));
          if (liquidAccountIds.has(entry.accountId)) {
            liquidCashBig += BigInt(entry.amountCents);
          }
        }
      }

      const recurringResult = await state.forecast.listRecurringCashflows({
        workspaceId: input.workspaceId,
        userId: input.userId,
        currency,
      });
      let pendingRecurringBillsBig = 0n;
      for (const item of recurringResult.items) {
        if (item.isActive && item.direction === 'EXPENSE' && item.currency === currency) {
          pendingRecurringBillsBig += BigInt(item.amountCents);
        }
      }

      let openCardStatementsBig = 0n;
      const visibleCardIds = new Set<string>();
      for (const card of state.m2Internal.cardsById.values()) {
        if (
          card.workspaceId === input.workspaceId &&
          !card.isArchived &&
          card.currency === currency &&
          (card.visibility === 'SHARED' || card.ownerUserId === input.userId)
        ) {
          visibleCardIds.add(card.id);
        }
      }
      for (const stmt of state.m2Internal.statementsById.values()) {
        if (
          stmt.workspaceId === input.workspaceId &&
          visibleCardIds.has(stmt.creditCardId) &&
          stmt.statementMonth === input.month &&
          stmt.status !== 'PAID'
        ) {
          const remaining = stmt.totalCents - stmt.paidCents;
          if (remaining > 0) {
            openCardStatementsBig += BigInt(remaining);
          }
        }
      }

      const goalsResult = await state.goals.listGoals({
        workspaceId: input.workspaceId,
        userId: input.userId,
        currency,
        includeInactive: false,
        currentMonth: input.month,
      });
      let plannedBucketContributionsBig = 0n;
      for (const goal of goalsResult.goals) {
        if (goal.isActive && goal.status === 'ACTIVE' && goal.currency === currency) {
          plannedBucketContributionsBig += BigInt(goal.monthlyContributionCents);
        }
      }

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
        pendingRecurringBillsCents: parseSafeBigIntCents(
          pendingRecurringBillsBig,
          'pending_recurring_bills_cents',
        ),
        pendingSubscriptionsCents: parseSafeBigIntCents(
          pendingSubsCurrencyBig,
          'pending_subscriptions_cents',
        ),
        openCardStatementsCents: parseSafeBigIntCents(
          openCardStatementsBig,
          'open_card_statements_cents',
        ),
        plannedBucketContributionsCents: parseSafeBigIntCents(
          plannedBucketContributionsBig,
          'planned_bucket_contributions_cents',
        ),
      });

      // 6. Consolidated Real Profitability vs CDI & IPCA (excluding confirmed internal transfers)
      const windowMonths = buildTrailingMonths(input.month, input.months);
      const firstMonth = windowMonths[0]!;
      const startDate = `${firstMonth}-01`;
      const endDate = lastDayOfYearMonth(input.month);

      const confirmedPeerAccountByTxId = new Map<string, string>();
      for (const link of confirmedLinks) {
        confirmedPeerAccountByTxId.set(link.outflowTransactionId, link.inflowAccountId);
        confirmedPeerAccountByTxId.set(link.inflowTransactionId, link.outflowAccountId);
      }

      let openingPortfolioBig = 0n;
      let totalNetDepositsBig = 0n;
      let totalEndingDeltaBig = 0n;
      const monthOpeningAdj = new Map<string, bigint>();
      const monthDeposits = new Map<string, bigint>();
      const monthNetDelta = new Map<string, bigint>();

      for (const stored of state.transactionsById.values()) {
        const tx = stored.record;
        if (
          !isTxVisible(tx, input.workspaceId, input.userId) ||
          tx.currency !== currency ||
          tx.effectiveDate > endDate
        ) {
          continue;
        }

        let portfolioDelta = 0n;
        let hasEquity = false;
        let hasIncome = false;
        let hasExpense = false;
        for (const entry of tx.entries) {
          const acct = state.accountsById.get(entry.accountId);
          if (acct === undefined) {
            continue;
          }
          if (portfolioAccountIds.has(entry.accountId)) {
            portfolioDelta += BigInt(entry.amountCents);
          }
          if (acct.type === 'EQUITY') {
            hasEquity = true;
          } else if (acct.type === 'INCOME') {
            hasIncome = true;
          } else if (acct.type === 'EXPENSE') {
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

        if (confirmedTxIds.has(tx.id)) {
          const peerAcctId = confirmedPeerAccountByTxId.get(tx.id);
          const peerIsPortfolio = peerAcctId !== undefined && portfolioAccountIds.has(peerAcctId);
          // Confirmed transfer from non-portfolio -> portfolio is a deposit, NOT yield!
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

      // Include Open Finance reserve/investment balances (without double-counting synced ledger balances)
      const ofConnections = await state.openFinance.listConnections({
        workspaceId: input.workspaceId,
        userId: input.userId,
        includeRevoked: false,
      });
      let extraOpenFinanceReserveBig = 0n;
      for (const conn of ofConnections) {
        if (conn.revokedAt !== null) {
          continue;
        }
        for (const linked of conn.linkedAccounts) {
          if (
            linked.revokedAt !== null ||
            linked.currency !== currency ||
            (linked.externalType !== 'RESERVE_BOX' &&
              linked.externalType !== 'INVESTMENT' &&
              linked.externalType !== 'SAVINGS')
          ) {
            continue;
          }
          const linkedLedgerBal =
            linked.qgAccountId !== null ? (ledgerBalanceByAccount.get(linked.qgAccountId) ?? 0n) : 0n;
          const externalBal = BigInt(Math.max(0, linked.externalBalanceCents));
          if (externalBal > linkedLedgerBal) {
            extraOpenFinanceReserveBig += externalBal - linkedLedgerBal;
          }
        }
      }

      openingPortfolioBig += extraOpenFinanceReserveBig;
      const endingPortfolioBig = openingPortfolioBig + totalEndingDeltaBig;

      // Monthly profitability series across windowMonths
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
          cdiBps: lookupBenchmarkBps(benchmarkLookup, 'CDI', ym),
          ipcaBps: lookupBenchmarkBps(benchmarkLookup, 'IPCA', ym),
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

      // 7. Proactive Alerts
      const containmentResp = await state.phase3b.getContainmentPlan({
        workspaceId: input.workspaceId,
        userId: input.userId,
        month: input.month as BillingYearMonth,
        currency,
      });

      const ofAlertInputs = ofConnections
        .filter((c) => c.revokedAt === null)
        .map((c) => ({
          id: c.id,
          institutionName: c.institutionName,
          status: computeConsentHealth(c.status, c.consentExpiresAt, now).health,
          consentExpiresAt: c.consentExpiresAt,
        }));

      let pendingTransferSuggestionsVolumeBig = 0n;
      for (const t of transfersResult.transfers) {
        if (t.status === 'SUGGESTED') {
          pendingTransferSuggestionsVolumeBig += BigInt(t.amountCents);
        }
      }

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
        openFinanceConnections: ofAlertInputs,
        subscriptions: subscriptionsResult.subscriptions.map((s) => ({
          id: s.id,
          displayName: s.displayName,
          status: s.status,
          expectedAmountCents: s.expectedAmountCents,
          previousAmountCents: s.previousAmountCents,
          priceDeltaCents: s.priceDeltaCents,
          currency: s.currency,
        })),
        budgets: budgetsResult.budgets,
        pendingTransferSuggestionsCount: transfersResult.suggestedCount,
        pendingTransferSuggestionsVolumeCents: parseSafeBigIntCents(
          pendingTransferSuggestionsVolumeBig,
          'pending_transfer_suggestions_volume_cents',
        ),
      });

      return {
        workspaceId: input.workspaceId,
        month: input.month,
        safeToSpend,
        profitability,
        alerts,
        kpis: {
          deduplicatedTransfersCount: transfersResult.confirmedCount,
          deduplicatedVolumeCents: transfersResult.deduplicatedVolumeCents,
          pendingTransferSuggestionsCount: transfersResult.suggestedCount,
          activeRulesCount,
          activeSubscriptionsMonthlyCents: subscriptionsResult.monthlyTotalCents,
          activeSubscriptionsAnnualCents: subscriptionsResult.annualTotalCents,
          priceHikesCount: subscriptionsResult.priceHikesCount,
          overBudgetCategoriesCount,
        },
      };
    },

    // ========================================================================
    // Phase 11B (Stage 11B) — Contextual Salary Sorter & Cash-Flow Sankey
    // ========================================================================

    async listPaydaySuggestions(
      input: ListPaydaySuggestionsInput,
    ): Promise<ListPaydaySuggestionsResult> {
      const { workspace } = resolveWorkspaceMember(input.workspaceId, input.userId);

      // Prefer active PRIVATE rule for caller, else active SHARED rule in workspace
      const matchingRules: StoredPaydayRule[] = [];
      for (const rule of paydayRulesById.values()) {
        if (
          rule.workspaceId === input.workspaceId &&
          rule.revokedAt === null &&
          rule.isActive &&
          (rule.visibility === 'SHARED' ||
            (rule.visibility === 'PRIVATE' && rule.ownerUserId === input.userId))
        ) {
          matchingRules.push(rule);
        }
      }
      matchingRules.sort((a, b) => {
        const aPriv = a.ownerUserId === input.userId && a.visibility === 'PRIVATE' ? 0 : 1;
        const bPriv = b.ownerUserId === input.userId && b.visibility === 'PRIVATE' ? 0 : 1;
        if (aPriv !== bPriv) {
          return aPriv - bPriv;
        }
        if (a.updatedAt !== b.updatedAt) {
          return b.updatedAt.localeCompare(a.updatedAt);
        }
        return b.id.localeCompare(a.id);
      });
      const activeRule = matchingRules[0] !== undefined ? mapPaydayRule(matchingRules[0]) : null;

      const { confirmedTxIds } = listTransfersSync(input.workspaceId, input.userId, true);
      const reversedIds = getReversedTxIdsForWorkspace(input.workspaceId);

      const visiblePersisted: StoredPaydaySuggestion[] = [];
      const persistedByTxId = new Map<string, StoredPaydaySuggestion>();
      for (const suggestion of paydaySuggestionsByKey.values()) {
        if (
          suggestion.workspaceId === input.workspaceId &&
          (suggestion.visibility === 'SHARED' || suggestion.ownerUserId === input.userId)
        ) {
          visiblePersisted.push(suggestion);
          persistedByTxId.set(suggestion.transactionId, suggestion);
        }
      }

      const bucketsCache = new Map<string, readonly PaydaySortBucketInput[]>();
      const resolveBucketsForCurrency = async (
        currency: string,
      ): Promise<readonly PaydaySortBucketInput[]> => {
        const cached = bucketsCache.get(currency);
        if (cached !== undefined) {
          return cached;
        }
        const res = await state.buckets.getBuckets({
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
      for (const stored of state.transactionsById.values()) {
        const tx = stored.record;
        if (!isTxVisible(tx, input.workspaceId, input.userId) || reversedIds.has(tx.id)) {
          continue;
        }
        const inflow = extractPaydayInflowFromStoredTx(tx);
        if (inflow !== null) {
          inflows.push(inflow);
        }
      }

      const liveCandidates = detectPaydayCandidates(
        inflows,
        confirmedTxIds,
        visiblePersisted.map((s) => ({
          transactionId: s.transactionId,
          status: s.status,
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

      for (const row of visiblePersisted) {
        if (row.status === 'PENDING' && confirmedTxIds.has(row.transactionId)) {
          continue;
        }
        if (row.status !== 'PENDING' && !input.includeHistory) {
          continue;
        }
        const { standardAllocations, driftAllocations } = await computePreviewAllocations(
          row.currency,
          row.amountCents,
        );
        const sourceAcct = state.accountsById.get(row.sourceAccountId);
        emittedTxIds.add(row.transactionId);
        results.push({
          id: row.id,
          workspaceId: row.workspaceId,
          transactionId: row.transactionId,
          sourceAccountId: row.sourceAccountId,
          sourceAccountName: sourceAcct?.name ?? 'Conta origem',
          amountCents: row.amountCents,
          currency: row.currency,
          paydayDate: row.paydayDate,
          description: row.description,
          status: row.status,
          appliedExecutionId: row.appliedExecutionId,
          appliedAt: row.appliedAt,
          standardAllocations,
          driftAllocations,
        });
      }

      for (const cand of liveCandidates) {
        if (emittedTxIds.has(cand.transactionId) || persistedByTxId.has(cand.transactionId)) {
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
        workspaceId: workspace.id,
        rule: activeRule,
        suggestions: results,
      };
    },

    async upsertPaydayRule(input: UpsertPaydayRuleInput): Promise<PaydayRuleRecord> {
      const { membership } = resolveWorkspaceMember(input.workspaceId, input.ownerUserId);
      assertWriteRole(membership, 'VIEWER members cannot configure payday rules');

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
        const acct = state.accountsById.get(input.sourceAccountId);
        if (
          acct === undefined ||
          acct.workspaceId !== input.workspaceId ||
          (acct.visibility === 'PRIVATE' && acct.ownerUserId !== input.ownerUserId)
        ) {
          throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Source account not found');
        }
        if (acct.isArchived) {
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

      const nowIso = new Date().toISOString();
      let existing: StoredPaydayRule | undefined;
      for (const rule of paydayRulesById.values()) {
        if (
          rule.workspaceId === input.workspaceId &&
          rule.visibility === input.visibility &&
          rule.revokedAt === null &&
          rule.isActive
        ) {
          if (input.visibility === 'SHARED' || rule.ownerUserId === input.ownerUserId) {
            existing = rule;
            if (rule.ownerUserId === input.ownerUserId) {
              break;
            }
          }
        }
      }

      let saved: StoredPaydayRule;
      if (existing !== undefined) {
        existing.name = name;
        existing.matchPattern = matchPattern;
        existing.minAmountCents = input.minAmountCents;
        existing.sourceAccountId = input.sourceAccountId;
        existing.prioritizeDrift = input.prioritizeDrift;
        existing.isActive = input.isActive;
        existing.revokedAt = input.isActive ? null : nowIso;
        existing.updatedAt = nowIso;
        saved = existing;
      } else {
        saved = {
          id: crypto.randomUUID(),
          workspaceId: input.workspaceId,
          ownerUserId: input.ownerUserId,
          visibility: input.visibility,
          name,
          matchPattern,
          minAmountCents: input.minAmountCents,
          sourceAccountId: input.sourceAccountId,
          prioritizeDrift: input.prioritizeDrift,
          isActive: input.isActive,
          createdAt: nowIso,
          updatedAt: nowIso,
          revokedAt: input.isActive ? null : nowIso,
        };
        paydayRulesById.set(saved.id, saved);
      }

      state.appendAuditLog(input.ownerUserId, 'PAYDAY_RULE_SAVED', input.ipHash);
      return mapPaydayRule(saved);
    },

    async applyPaydaySuggestion(
      input: ApplyPaydaySuggestionInput,
    ): Promise<ApplyPaydaySuggestionResult> {
      const { membership } = resolveWorkspaceMember(input.workspaceId, input.userId);
      assertWriteRole(membership, 'VIEWER members cannot apply payday sort allocations');

      const key = paydaySuggestionKey(input.workspaceId, input.transactionId);
      const existing = paydaySuggestionsByKey.get(key);
      if (existing !== undefined) {
        if (existing.visibility === 'PRIVATE' && existing.ownerUserId !== input.userId) {
          throw new HttpError(
            404,
            PAYDAY_SORTER_ERROR_CODES.PAYDAY_SUGGESTION_NOT_FOUND,
            'Payday suggestion not found',
          );
        }
        if (existing.status === 'DISMISSED') {
          throw new HttpError(
            409,
            PAYDAY_SORTER_ERROR_CODES.PAYDAY_SUGGESTION_ALREADY_PROCESSED,
            'Payday suggestion has already been dismissed',
          );
        }
        if (existing.status === 'APPLIED') {
          const bucketsRes = await state.buckets.getBuckets({
            workspaceId: input.workspaceId,
            userId: input.userId,
            currency: existing.currency,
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
                  amountCents: existing.amountCents,
                  buckets: bucketInputs,
                  prioritizeDrift: false,
                })
              : [];
          const driftAllocations =
            bucketInputs.length > 0
              ? computePaydaySortAllocation({
                  amountCents: existing.amountCents,
                  buckets: bucketInputs,
                  prioritizeDrift: true,
                })
              : [];
          const appliedAllocations = input.prioritizeDrift
            ? driftAllocations
            : standardAllocations;
          const executionId =
            existing.appliedExecutionId ??
            deterministicUuidFromKey(`payday-exec:${input.workspaceId}:${input.transactionId}`);
          const sourceAcct = state.accountsById.get(existing.sourceAccountId);

          return {
            suggestion: {
              id: existing.id,
              workspaceId: existing.workspaceId,
              transactionId: existing.transactionId,
              sourceAccountId: existing.sourceAccountId,
              sourceAccountName: sourceAcct?.name ?? 'Conta origem',
              amountCents: existing.amountCents,
              currency: existing.currency,
              paydayDate: existing.paydayDate,
              description: existing.description,
              status: 'APPLIED',
              appliedExecutionId: executionId,
              appliedAt: existing.appliedAt,
              standardAllocations,
              driftAllocations,
            },
            appliedAllocations,
            executionId,
            replayed: true,
          };
        }
      }

      const { confirmedTxIds } = listTransfersSync(input.workspaceId, input.userId, true);
      const reversedIds = getReversedTxIdsForWorkspace(input.workspaceId);
      const storedTx = state.transactionsById.get(input.transactionId)?.record;
      if (
        storedTx === undefined ||
        !isTxVisible(storedTx, input.workspaceId, input.userId) ||
        reversedIds.has(storedTx.id) ||
        confirmedTxIds.has(storedTx.id)
      ) {
        throw new HttpError(
          404,
          PAYDAY_SORTER_ERROR_CODES.PAYDAY_SUGGESTION_NOT_FOUND,
          'Payday suggestion transaction not found',
        );
      }

      const inflow = extractPaydayInflowFromStoredTx(storedTx);
      if (inflow === null) {
        throw new HttpError(
          404,
          PAYDAY_SORTER_ERROR_CODES.PAYDAY_SUGGESTION_NOT_FOUND,
          'Transaction is not an eligible payday inflow',
        );
      }

      const bucketsRes = await state.buckets.getBuckets({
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
        compatibleLinkedAccounts = checkIds.every((id) => {
          const acct = state.accountsById.get(id);
          return (
            acct !== undefined &&
            acct.workspaceId === input.workspaceId &&
            !acct.isArchived &&
            acct.type === 'ASSET' &&
            acct.currency === inflow.currency &&
            (acct.visibility === 'SHARED' || acct.ownerUserId === input.userId)
          );
        });
      }

      const splitDescription =
        sanitizeMetadataString(`Distribuição Salário: ${inflow.description}`, 255) ||
        'Distribuição Salário';

      let executionId = deterministicUuidFromKey(
        `payday-exec:${input.workspaceId}:${input.transactionId}`,
      );

      if (compatibleLinkedAccounts && isExactStandardSplit) {
        const splitRequestHash = computeBucketSplitRequestHash({
          workspaceId: input.workspaceId,
          sourceAccountId: inflow.sourceAccountId,
          totalCents: inflow.amountCents,
          effectiveDate: inflow.paydayDate,
          description: splitDescription,
          currency: inflow.currency,
          visibility: bucketsRes.visibility,
        });
        const splitRes = await state.buckets.applyBucketSplit({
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
        executionId = splitRes.execution.executionId;
      } else if (compatibleLinkedAccounts && !isExactStandardSplit) {
        const externalLegs: Array<{
          readonly accountId: string;
          readonly amountCents: number;
          readonly memo: string;
        }> = [];
        let netTransferredBig = 0n;
        let anyPrivate = false;

        const sourceAcct = state.accountsById.get(inflow.sourceAccountId);
        if (sourceAcct?.visibility === 'PRIVATE') {
          anyPrivate = true;
        }
        for (const line of fundedLines) {
          if (line.linkedAccountId !== null && line.linkedAccountId !== inflow.sourceAccountId) {
            const targetAcct = state.accountsById.get(line.linkedAccountId);
            if (targetAcct?.visibility === 'PRIVATE') {
              anyPrivate = true;
            }
            netTransferredBig += BigInt(line.allocatedCents);
            externalLegs.push({
              accountId: line.linkedAccountId,
              amountCents: line.allocatedCents,
              memo: `Balde: ${line.bucketName}`,
            });
          }
        }

        if (netTransferredBig > 0n && externalLegs.length > 0) {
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
          const idemScope = `${input.workspaceId}:${input.userId}:${internalLedgerKey}`;
          const existingTxId = state.transactionIdByIdempotency.get(idemScope);
          if (existingTxId !== undefined) {
            executionId = existingTxId;
          } else {
            const txId = crypto.randomUUID();
            const nowTx = new Date().toISOString();
            const entries: LedgerEntryRecord[] = entriesInput.map((e) => ({
              id: crypto.randomUUID(),
              accountId: e.accountId,
              amountCents: e.amountCents,
              memo: e.memo,
            }));
            const record: LedgerTransactionRecord = {
              id: txId,
              workspaceId: input.workspaceId,
              ownerUserId: input.userId,
              idempotencyKey: internalLedgerKey,
              currency: inflow.currency,
              effectiveDate: inflow.paydayDate,
              description: splitDescription,
              visibility: txVis,
              reversalOfTransactionId: null,
              createdAt: nowTx,
              entries,
            };
            const reqHash = computeTransactionRequestHash({
              workspaceId: input.workspaceId,
              effectiveDate: inflow.paydayDate,
              description: splitDescription,
              visibility: txVis,
              reversalOfTransactionId: null,
              entries: entriesInput,
            });
            state.transactionsById.set(txId, { record, requestHash: reqHash });
            state.transactionIdByIdempotency.set(idemScope, txId);
            executionId = txId;
          }
        }
      }

      const nowIso = new Date().toISOString();
      const sanitizedDesc =
        sanitizeMetadataString(inflow.description, 255) || inflow.description.slice(0, 255);
      const suggestionVis: Visibility = inflow.visibility ?? 'PRIVATE';

      let savedSuggestion: StoredPaydaySuggestion;
      if (existing !== undefined) {
        existing.status = 'APPLIED';
        existing.appliedExecutionId = executionId;
        existing.appliedAt = nowIso;
        existing.updatedAt = nowIso;
        savedSuggestion = existing;
      } else {
        savedSuggestion = {
          id: deterministicUuidFromKey(`payday:${input.workspaceId}:${input.transactionId}`),
          workspaceId: input.workspaceId,
          ownerUserId: input.userId,
          visibility: suggestionVis,
          transactionId: input.transactionId,
          sourceAccountId: inflow.sourceAccountId,
          amountCents: inflow.amountCents,
          currency: inflow.currency,
          paydayDate: inflow.paydayDate,
          description: sanitizedDesc,
          status: 'APPLIED',
          appliedExecutionId: executionId,
          appliedAt: nowIso,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        paydaySuggestionsByKey.set(key, savedSuggestion);
      }

      if (input.saveAsDefaultRule) {
        let existingRule: StoredPaydayRule | undefined;
        for (const rule of paydayRulesById.values()) {
          if (
            rule.workspaceId === input.workspaceId &&
            rule.visibility === suggestionVis &&
            rule.revokedAt === null &&
            rule.isActive &&
            (suggestionVis === 'SHARED' || rule.ownerUserId === input.userId)
          ) {
            existingRule = rule;
            if (rule.ownerUserId === input.userId) {
              break;
            }
          }
        }
        if (existingRule !== undefined) {
          existingRule.sourceAccountId = inflow.sourceAccountId;
          existingRule.prioritizeDrift = input.prioritizeDrift;
          existingRule.isActive = true;
          existingRule.revokedAt = null;
          existingRule.updatedAt = nowIso;
        } else {
          const defaultRule: StoredPaydayRule = {
            id: crypto.randomUUID(),
            workspaceId: input.workspaceId,
            ownerUserId: input.userId,
            visibility: suggestionVis,
            name: 'Salário Mensal',
            matchPattern: null,
            minAmountCents: Math.max(
              1,
              Math.min(DEFAULT_PAYDAY_MIN_AMOUNT_CENTS, inflow.amountCents),
            ),
            sourceAccountId: inflow.sourceAccountId,
            prioritizeDrift: input.prioritizeDrift,
            isActive: true,
            createdAt: nowIso,
            updatedAt: nowIso,
            revokedAt: null,
          };
          paydayRulesById.set(defaultRule.id, defaultRule);
        }
        state.appendAuditLog(input.userId, 'PAYDAY_RULE_SAVED', input.ipHash);
      }

      state.appendAuditLog(input.userId, 'PAYDAY_SORT_APPLIED', input.ipHash);

      return {
        suggestion: {
          id: savedSuggestion.id,
          workspaceId: savedSuggestion.workspaceId,
          transactionId: savedSuggestion.transactionId,
          sourceAccountId: savedSuggestion.sourceAccountId,
          sourceAccountName: inflow.sourceAccountName,
          amountCents: savedSuggestion.amountCents,
          currency: savedSuggestion.currency,
          paydayDate: savedSuggestion.paydayDate,
          description: savedSuggestion.description,
          status: 'APPLIED',
          appliedExecutionId: executionId,
          appliedAt: savedSuggestion.appliedAt,
          standardAllocations,
          driftAllocations,
        },
        appliedAllocations,
        executionId,
        replayed: false,
      };
    },

    async dismissPaydaySuggestion(
      input: DismissPaydaySuggestionInput,
    ): Promise<PaydaySuggestionRecord> {
      const { membership } = resolveWorkspaceMember(input.workspaceId, input.userId);
      assertWriteRole(membership, 'VIEWER members cannot dismiss payday suggestions');

      const key = paydaySuggestionKey(input.workspaceId, input.transactionId);
      const existing = paydaySuggestionsByKey.get(key);
      let sourceAccountName = 'Conta origem';

      if (existing !== undefined) {
        if (existing.visibility === 'PRIVATE' && existing.ownerUserId !== input.userId) {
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
        sourceAccountName = state.accountsById.get(existing.sourceAccountId)?.name ?? sourceAccountName;
        if (existing.status !== 'DISMISSED') {
          existing.status = 'DISMISSED';
          existing.appliedExecutionId = null;
          existing.appliedAt = null;
          existing.updatedAt = new Date().toISOString();
          state.appendAuditLog(input.userId, 'PAYDAY_SORT_DISMISSED', input.ipHash);
        }
      }

      let saved = existing;
      if (saved === undefined) {
        const reversedIds = getReversedTxIdsForWorkspace(input.workspaceId);
        const storedTx = state.transactionsById.get(input.transactionId)?.record;
        const inflow =
          storedTx !== undefined &&
          isTxVisible(storedTx, input.workspaceId, input.userId) &&
          !reversedIds.has(storedTx.id)
            ? extractPaydayInflowFromStoredTx(storedTx)
            : null;

        if (inflow === null) {
          throw new HttpError(
            404,
            PAYDAY_SORTER_ERROR_CODES.PAYDAY_SUGGESTION_NOT_FOUND,
            'Payday suggestion transaction not found',
          );
        }

        const nowIso = new Date().toISOString();
        const sanitizedDesc =
          sanitizeMetadataString(inflow.description, 255) || inflow.description.slice(0, 255);
        sourceAccountName = inflow.sourceAccountName;
        saved = {
          id: deterministicUuidFromKey(`payday:${input.workspaceId}:${input.transactionId}`),
          workspaceId: input.workspaceId,
          ownerUserId: input.userId,
          visibility: inflow.visibility ?? 'PRIVATE',
          transactionId: input.transactionId,
          sourceAccountId: inflow.sourceAccountId,
          amountCents: inflow.amountCents,
          currency: inflow.currency,
          paydayDate: inflow.paydayDate,
          description: sanitizedDesc,
          status: 'DISMISSED',
          appliedExecutionId: null,
          appliedAt: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        paydaySuggestionsByKey.set(key, saved);
        state.appendAuditLog(input.userId, 'PAYDAY_SORT_DISMISSED', input.ipHash);
      }

      const bucketsRes = await state.buckets.getBuckets({
        workspaceId: input.workspaceId,
        userId: input.userId,
        currency: saved.currency,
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
              amountCents: saved.amountCents,
              buckets: bucketInputs,
              prioritizeDrift: false,
            })
          : [];
      const driftAllocations =
        bucketInputs.length > 0
          ? computePaydaySortAllocation({
              amountCents: saved.amountCents,
              buckets: bucketInputs,
              prioritizeDrift: true,
            })
          : [];

      return {
        id: saved.id,
        workspaceId: saved.workspaceId,
        transactionId: saved.transactionId,
        sourceAccountId: saved.sourceAccountId,
        sourceAccountName,
        amountCents: saved.amountCents,
        currency: saved.currency,
        paydayDate: saved.paydayDate,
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
      const { workspace } = resolveWorkspaceMember(input.workspaceId, input.userId);
      const { confirmedTxIds } = listTransfersSync(input.workspaceId, input.userId, true);
      const reversedIds = getReversedTxIdsForWorkspace(input.workspaceId);
      const currency = workspace.defaultCurrency;

      const flows: CashFlowSankeyFlowInput[] = [];
      for (const stored of state.transactionsById.values()) {
        const tx = stored.record;
        if (
          !isTxVisible(tx, input.workspaceId, input.userId) ||
          reversedIds.has(tx.id) ||
          tx.currency !== currency
        ) {
          continue;
        }
        const meta = state.getTransactionMetadata(tx.id);
        const effectiveDate = meta?.customDate ?? tx.effectiveDate;
        if (effectiveDate < input.fromDate || effectiveDate > input.toDate) {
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
          const acct = state.accountsById.get(e.accountId);
          if (acct === undefined) {
            continue;
          }
          switch (acct.type) {
            case 'EQUITY':
              hasEquity = true;
              break;
            case 'INCOME':
              hasIncome = true;
              if (e.amountCents < 0) {
                incomeCreditBig += BigInt(-e.amountCents);
                if (firstIncomeName === null) {
                  firstIncomeName = acct.name;
                }
              }
              break;
            case 'EXPENSE':
              hasExpense = true;
              if (e.amountCents > 0) {
                expenseDebitBig += BigInt(e.amountCents);
                if (firstExpenseName === null) {
                  firstExpenseName = acct.name;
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
                (acct.subtype === 'CHECKING' || acct.subtype === 'CASH') &&
                e.amountCents < 0
              ) {
                liquidAssetOutBig += BigInt(-e.amountCents);
              } else if (
                (acct.subtype === 'SAVINGS' || acct.subtype === 'INVESTMENT') &&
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

        const customCat =
          meta?.category !== undefined && meta.category !== null && meta.category.trim().length > 0
            ? meta.category.trim()
            : null;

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

      const sankey = buildCashFlowSankey({
        flows,
        confirmedTransferTxIds: confirmedTxIds,
        currency,
        fromDate: input.fromDate,
        toDate: input.toDate,
      });

      return {
        workspace_id: workspace.id,
        ...sankey,
      };
    },
  };
}
