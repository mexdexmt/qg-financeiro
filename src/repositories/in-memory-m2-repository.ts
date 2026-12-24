import crypto from 'node:crypto';
import { generateInstallmentSchedule, resolveBillingCycle } from '../domain/billing-cycle';
import type { CardSkin } from '../domain/credit-plans';
import {
  computeCashflowForecast,
  ForecastError,
  type ForecastCardCommitmentInput,
} from '../domain/forecast';
import { DomainMathError, type RemainderStrategy } from '../domain/money';
import { HttpError } from '../http/errors';
import {
  computeCardLimitMetrics,
  deriveInternalLedgerIdempotencyKey,
  type CardInstallmentPlanItemView,
  type CardInstallmentPlanView,
  type CardRepository,
  type CardStatementSummary,
  type CreateCardInput,
  type CreateCardPurchaseInput,
  type CreateCardPurchaseResult,
  type CreatedCardPurchaseRecord,
  type CreatedInstallmentItemRecord,
  type CreateRecurringCashflowInput,
  type CreditCardListItem,
  type CreditCardRecord,
  type ForecastRepository,
  type GetCashflowForecastInput,
  type InstallmentItemStatus,
  type InstallmentPlanStatus,
  type ListCardInstallmentsInput,
  type ListCardInstallmentsResult,
  type ListCardStatementsInput,
  type ListCardStatementsResult,
  type ListCardsInput,
  type ListRecurringCashflowsInput,
  type ListRecurringCashflowsResult,
  type PayCardStatementInput,
  type PayCardStatementResult,
  type RecurringCashflowRecord,
  type StatementPaymentRecord,
  type StatementStatus,
  type WorkspaceCashflowForecastResult,
} from './m2-types';
import {
  computeTransactionRequestHash,
  parseSafeBigIntCents,
  type AccountRecord,
  type LedgerEntryRecord,
  type LedgerTransactionRecord,
  type Visibility,
  type WorkspaceMembership,
  type WorkspaceType,
} from './types';

export interface InMemoryWorkspaceState {
  readonly id: string;
  readonly name: string;
  readonly type: WorkspaceType;
  readonly defaultCurrency: string;
  readonly createdByUserId: string;
  readonly createdAt: string;
}

export interface InMemoryMutableAccount extends AccountRecord {
  isArchived: boolean;
}

export interface InMemoryStoredTransaction {
  readonly record: LedgerTransactionRecord;
  readonly requestHash: string;
}

export interface InMemorySharedState {
  readonly workspacesById: Map<string, InMemoryWorkspaceState>;
  readonly accountsById: Map<string, InMemoryMutableAccount>;
  readonly transactionsById: Map<string, InMemoryStoredTransaction>;
  readonly transactionIdByIdempotency: Map<string, string>;
  readonly getActiveMembershipSync: (
    workspaceId: string,
    userId: string,
  ) => WorkspaceMembership | null;
}

export interface InMemoryMutableCreditCard {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly liabilityAccountId: string;
  readonly name: string;
  lastFour: string | null;
  skin: CardSkin;
  monthlyCeilingCents: number | null;
  readonly currency: string;
  readonly creditLimitCents: number;
  readonly closingDay: number;
  readonly dueDay: number;
  readonly visibility: Visibility;
  isArchived: boolean;
  readonly createdAt: string;
  updatedAt: string;
}

export interface InMemoryMutableCardStatement {
  readonly id: string;
  readonly workspaceId: string;
  readonly creditCardId: string;
  readonly statementMonth: string;
  readonly periodStartDate: string;
  readonly closingDate: string;
  readonly dueDate: string;
  status: StatementStatus;
  totalCents: number;
  paidCents: number;
}

export interface InMemoryMutableInstallmentPlan {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly creditCardId: string;
  readonly expenseAccountId: string;
  readonly ledgerTransactionId: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly description: string;
  readonly purchaseDate: string;
  readonly totalCents: number;
  readonly installmentCount: number;
  readonly remainderStrategy: RemainderStrategy;
  readonly visibility: Visibility;
  status: InstallmentPlanStatus;
  readonly createdAt: string;
}

export interface InMemoryMutableInstallmentItem {
  readonly id: string;
  readonly workspaceId: string;
  readonly installmentPlanId: string;
  readonly cardStatementId: string;
  readonly ledgerTransactionId: string;
  readonly installmentNumber: number;
  readonly amountCents: number;
  readonly statementMonth: string;
  readonly closingDate: string;
  readonly dueDate: string;
  status: InstallmentItemStatus;
}

type MutableCreditCard = InMemoryMutableCreditCard;
type MutableCardStatement = InMemoryMutableCardStatement;
type MutableInstallmentPlan = InMemoryMutableInstallmentPlan;
type MutableInstallmentItem = InMemoryMutableInstallmentItem;

interface StoredStatementPayment {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly creditCardId: string;
  readonly cardStatementId: string;
  readonly sourceAccountId: string;
  readonly ledgerTransactionId: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly amountCents: number;
  readonly effectiveDate: string;
  readonly createdAt: string;
}

interface MutableRecurringCashflow extends RecurringCashflowRecord {
  isActive: boolean;
}

export interface InMemoryM2InternalState {
  readonly cardsById: Map<string, InMemoryMutableCreditCard>;
  readonly statementsById: Map<string, InMemoryMutableCardStatement>;
  readonly plansById: Map<string, InMemoryMutableInstallmentPlan>;
  readonly itemsById: Map<string, InMemoryMutableInstallmentItem>;
}

export interface InMemoryM2Bundle {
  readonly cards: CardRepository;
  readonly forecast: ForecastRepository;
  readonly setCardArchived: (cardId: string, isArchived: boolean) => void;
  readonly getCardVisibility: (
    cardId: string,
    workspaceId: string,
  ) => { readonly visibility: Visibility; readonly ownerUserId: string } | null;
  readonly internalState: InMemoryM2InternalState;
}

export function createInMemoryM2Repositories(shared: InMemorySharedState): InMemoryM2Bundle {
  const cardsById = new Map<string, MutableCreditCard>();
  const cardIdByLiabilityAccountId = new Map<string, string>();
  const statementsById = new Map<string, MutableCardStatement>();
  const statementIdByCardMonth = new Map<string, string>();
  const plansById = new Map<string, MutableInstallmentPlan>();
  const planIdByIdempotency = new Map<string, string>();
  const itemsById = new Map<string, MutableInstallmentItem>();
  const paymentsById = new Map<string, StoredStatementPayment>();
  const paymentIdByIdempotency = new Map<string, string>();
  const recurringById = new Map<string, MutableRecurringCashflow>();

  const cardMonthKey = (cardId: string, statementMonth: string): string =>
    `${cardId}:${statementMonth}`;

  const idemScopeKey = (workspaceId: string, userId: string, key: string): string =>
    `${workspaceId}:${userId}:${key}`;

  function computeSignedAccountBalance(workspaceId: string, accountId: string): number {
    let sum = 0n;
    for (const stored of shared.transactionsById.values()) {
      if (stored.record.workspaceId !== workspaceId) {
        continue;
      }
      for (const entry of stored.record.entries) {
        if (entry.accountId === accountId) {
          sum += BigInt(entry.amountCents);
        }
      }
    }
    return parseSafeBigIntCents(sum, 'signed_balance_cents');
  }

  function findVisibleCardSync(
    cardId: string,
    userId: string,
  ): { readonly card: MutableCreditCard; readonly membership: WorkspaceMembership } | null {
    const card = cardsById.get(cardId);
    if (card === undefined) {
      return null;
    }
    const membership = shared.getActiveMembershipSync(card.workspaceId, userId);
    if (membership === null) {
      return null;
    }
    if (card.visibility === 'PRIVATE' && card.ownerUserId !== userId) {
      return null;
    }
    return { card, membership };
  }

  function hydratePurchaseRecord(plan: MutableInstallmentPlan): CreatedCardPurchaseRecord {
    const items: CreatedInstallmentItemRecord[] = [];
    for (const item of itemsById.values()) {
      if (item.installmentPlanId === plan.id) {
        items.push({
          id: item.id,
          cardStatementId: item.cardStatementId,
          installmentNumber: item.installmentNumber,
          totalInstallments: plan.installmentCount,
          amountCents: item.amountCents,
          statementMonth: item.statementMonth,
          closingDate: item.closingDate,
          dueDate: item.dueDate,
          status: item.status,
        });
      }
    }
    items.sort((a, b) => a.installmentNumber - b.installmentNumber);

    return {
      id: plan.id,
      workspaceId: plan.workspaceId,
      ownerUserId: plan.ownerUserId,
      creditCardId: plan.creditCardId,
      expenseAccountId: plan.expenseAccountId,
      ledgerTransactionId: plan.ledgerTransactionId,
      idempotencyKey: plan.idempotencyKey,
      description: plan.description,
      purchaseDate: plan.purchaseDate,
      totalCents: plan.totalCents,
      installmentCount: plan.installmentCount,
      remainderStrategy: plan.remainderStrategy,
      visibility: plan.visibility,
      status: plan.status,
      createdAt: plan.createdAt,
      items,
    };
  }

  function hydratePaymentRecord(payment: StoredStatementPayment): StatementPaymentRecord {
    const stmt = statementsById.get(payment.cardStatementId);
    if (stmt === undefined) {
      throw new HttpError(404, 'STATEMENT_NOT_FOUND', 'Card statement not found');
    }
    const remaining = stmt.totalCents - stmt.paidCents;
    return {
      paymentId: payment.id,
      workspaceId: payment.workspaceId,
      creditCardId: payment.creditCardId,
      cardStatementId: payment.cardStatementId,
      sourceAccountId: payment.sourceAccountId,
      ledgerTransactionId: payment.ledgerTransactionId,
      idempotencyKey: payment.idempotencyKey,
      amountCents: payment.amountCents,
      effectiveDate: payment.effectiveDate,
      statement: {
        id: stmt.id,
        statementMonth: stmt.statementMonth,
        status: stmt.status,
        totalCents: stmt.totalCents,
        paidCents: stmt.paidCents,
        remainingCents: remaining === 0 ? 0 : remaining,
      },
      createdAt: payment.createdAt,
    };
  }

  function appendBalancedLedgerTx(params: {
    readonly workspaceId: string;
    readonly ownerUserId: string;
    readonly idempotencyKey: string;
    readonly currency: string;
    readonly effectiveDate: string;
    readonly description: string;
    readonly visibility: Visibility;
    readonly entries: ReadonlyArray<{
      readonly accountId: string;
      readonly amountCents: number;
      readonly memo: string | null;
    }>;
  }): LedgerTransactionRecord {
    const txId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const entries: LedgerEntryRecord[] = params.entries.map((e) => ({
      id: crypto.randomUUID(),
      accountId: e.accountId,
      amountCents: e.amountCents,
      memo: e.memo,
    }));
    const record: LedgerTransactionRecord = {
      id: txId,
      workspaceId: params.workspaceId,
      ownerUserId: params.ownerUserId,
      idempotencyKey: params.idempotencyKey,
      currency: params.currency,
      effectiveDate: params.effectiveDate,
      description: params.description,
      visibility: params.visibility,
      reversalOfTransactionId: null,
      createdAt,
      entries,
    };
    const requestHash = computeTransactionRequestHash({
      workspaceId: params.workspaceId,
      effectiveDate: params.effectiveDate,
      description: params.description,
      visibility: params.visibility,
      reversalOfTransactionId: null,
      entries: params.entries,
    });
    shared.transactionsById.set(txId, { record, requestHash });
    shared.transactionIdByIdempotency.set(
      idemScopeKey(params.workspaceId, params.ownerUserId, params.idempotencyKey),
      txId,
    );
    return record;
  }

  return {
    setCardArchived(cardId: string, isArchived: boolean): void {
      const card = cardsById.get(cardId);
      if (card === undefined) {
        throw new Error(`Card ${cardId} not found in memory repository`);
      }
      card.isArchived = isArchived;
    },

    getCardVisibility(
      cardId: string,
      workspaceId: string,
    ): { readonly visibility: Visibility; readonly ownerUserId: string } | null {
      const card = cardsById.get(cardId);
      if (card === undefined || card.workspaceId !== workspaceId) {
        return null;
      }
      return { visibility: card.visibility, ownerUserId: card.ownerUserId };
    },

    internalState: {
      cardsById,
      statementsById,
      plansById,
      itemsById,
    },

    cards: {
      async createCard(input: CreateCardInput): Promise<CreditCardRecord> {
        const membership = shared.getActiveMembershipSync(input.workspaceId, input.ownerUserId);
        if (membership === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }
        if (membership.role === 'VIEWER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'VIEWER members cannot register credit cards',
          );
        }

        let liabilityAccountId: string;

        if (input.autoCreateAccount) {
          const normalizedName = input.name.trim().toLowerCase();
          for (const existing of shared.accountsById.values()) {
            if (existing.workspaceId !== input.workspaceId || existing.isArchived) {
              continue;
            }
            if (existing.visibility !== input.visibility) {
              continue;
            }
            if (
              input.visibility === 'PRIVATE' &&
              existing.ownerUserId !== input.ownerUserId
            ) {
              continue;
            }
            if (existing.name.trim().toLowerCase() === normalizedName) {
              throw new HttpError(
                409,
                'ACCOUNT_NAME_CONFLICT',
                'An active account with this name already exists in the selected visibility scope',
              );
            }
          }

          const newAcct: InMemoryMutableAccount = {
            id: crypto.randomUUID(),
            workspaceId: input.workspaceId,
            ownerUserId: input.ownerUserId,
            name: input.name,
            type: 'LIABILITY',
            subtype: 'CREDIT_CARD',
            currency: input.currency,
            visibility: input.visibility,
            isArchived: false,
            createdAt: new Date().toISOString(),
            pockets: [],
          };
          shared.accountsById.set(newAcct.id, newAcct);
          liabilityAccountId = newAcct.id;
        } else {
          if (input.liabilityAccountId === undefined) {
            throw new HttpError(
              400,
              'VALIDATION_ERROR',
              'liability_account_id is required when auto_create_account is false',
            );
          }

          const acct = shared.accountsById.get(input.liabilityAccountId);
          if (
            acct === undefined ||
            acct.workspaceId !== input.workspaceId ||
            (acct.visibility === 'PRIVATE' && acct.ownerUserId !== input.ownerUserId)
          ) {
            throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Liability account not found');
          }
          if (acct.isArchived) {
            throw new HttpError(
              422,
              'ARCHIVED_ACCOUNT',
              'Cannot link a credit card to an archived account',
            );
          }
          if (acct.type !== 'LIABILITY') {
            throw new HttpError(
              422,
              'INVALID_ACCOUNT_TYPE',
              'Credit card backing account must be of type LIABILITY',
            );
          }
          if (acct.currency !== input.currency) {
            throw new HttpError(
              422,
              'CURRENCY_MISMATCH',
              'Credit card currency must match the linked liability account currency',
            );
          }
          if (acct.visibility === 'PRIVATE' && input.visibility !== 'PRIVATE') {
            throw new HttpError(
              422,
              'VISIBILITY_MISMATCH',
              'SHARED credit card cannot link to a PRIVATE liability account',
            );
          }
          if (cardIdByLiabilityAccountId.has(acct.id)) {
            throw new HttpError(
              409,
              'LIABILITY_ACCOUNT_ALREADY_LINKED',
              'This liability account is already linked to another credit card',
            );
          }

          liabilityAccountId = acct.id;
        }

        const now = new Date().toISOString();
        const card: MutableCreditCard = {
          id: crypto.randomUUID(),
          workspaceId: input.workspaceId,
          ownerUserId: input.ownerUserId,
          liabilityAccountId,
          name: input.name,
          lastFour: input.lastFour,
          skin: input.skin ?? 'black',
          monthlyCeilingCents: input.monthlyCeilingCents ?? null,
          currency: input.currency,
          creditLimitCents: input.creditLimitCents,
          closingDay: input.closingDay,
          dueDay: input.dueDay,
          visibility: input.visibility,
          isArchived: false,
          createdAt: now,
          updatedAt: now,
        };

        cardsById.set(card.id, card);
        cardIdByLiabilityAccountId.set(liabilityAccountId, card.id);

        const signedBal = computeSignedAccountBalance(card.workspaceId, liabilityAccountId);
        const { usedLimitCents, availableLimitCents } = computeCardLimitMetrics(
          card.creditLimitCents,
          signedBal,
        );

        return {
          ...card,
          usedLimitCents,
          availableLimitCents,
        };
      },

      async listVisibleCards(input: ListCardsInput): Promise<CreditCardListItem[]> {
        const membership = shared.getActiveMembershipSync(input.workspaceId, input.userId);
        if (membership === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }

        const matched: MutableCreditCard[] = [];
        for (const card of cardsById.values()) {
          if (card.workspaceId !== input.workspaceId) {
            continue;
          }
          if (!input.includeArchived && card.isArchived) {
            continue;
          }
          if (card.visibility === 'PRIVATE' && card.ownerUserId !== input.userId) {
            continue;
          }
          matched.push(card);
        }

        matched.sort((a, b) => {
          if (a.name !== b.name) return a.name.localeCompare(b.name);
          return a.id.localeCompare(b.id);
        });

        return matched.map((card) => {
          const signedBal = computeSignedAccountBalance(card.workspaceId, card.liabilityAccountId);
          const { usedLimitCents, availableLimitCents } = computeCardLimitMetrics(
            card.creditLimitCents,
            signedBal,
          );

          const unpaidStatements: MutableCardStatement[] = [];
          for (const stmt of statementsById.values()) {
            if (
              stmt.creditCardId === card.id &&
              stmt.totalCents > stmt.paidCents &&
              (stmt.status === 'OPEN' ||
                stmt.status === 'CLOSED' ||
                stmt.status === 'PARTIAL' ||
                stmt.status === 'OVERDUE')
            ) {
              unpaidStatements.push(stmt);
            }
          }
          unpaidStatements.sort((a, b) => {
            if (a.dueDate !== b.dueDate) return a.dueDate.localeCompare(b.dueDate);
            return a.statementMonth.localeCompare(b.statementMonth);
          });

          const nextStmt = unpaidStatements[0];
          const nextRemaining =
            nextStmt === undefined ? 0 : nextStmt.totalCents - nextStmt.paidCents;

          let activePlansCount = 0;
          for (const plan of plansById.values()) {
            if (plan.creditCardId === card.id && plan.status === 'ACTIVE') {
              activePlansCount += 1;
            }
          }

          return {
            ...card,
            usedLimitCents,
            availableLimitCents,
            nextStatementMonth: nextStmt?.statementMonth ?? null,
            nextStatementDueDate: nextStmt?.dueDate ?? null,
            nextStatementTotalCents: nextStmt?.totalCents ?? 0,
            nextStatementRemainingCents: nextRemaining === 0 ? 0 : nextRemaining,
            activeInstallmentPlansCount: activePlansCount,
          };
        });
      },

      async createCardPurchase(input: CreateCardPurchaseInput): Promise<CreateCardPurchaseResult> {
        const visible = findVisibleCardSync(input.cardId, input.ownerUserId);
        if (visible === null) {
          throw new HttpError(404, 'CARD_NOT_FOUND', 'Credit card not found');
        }
        if (visible.membership.role === 'VIEWER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'VIEWER members cannot log credit card purchases',
          );
        }

        const { card } = visible;
        const idemKey = idemScopeKey(card.workspaceId, input.ownerUserId, input.idempotencyKey);
        const existingPlanId = planIdByIdempotency.get(idemKey);
        if (existingPlanId !== undefined) {
          const existingPlan = plansById.get(existingPlanId);
          if (existingPlan !== undefined) {
            if (existingPlan.requestHash !== input.requestHash) {
              throw new HttpError(
                409,
                'IDEMPOTENCY_KEY_CONFLICT',
                'Idempotency-Key was already used with a different purchase payload',
              );
            }
            return { purchase: hydratePurchaseRecord(existingPlan), replayed: true };
          }
        }

        if (card.isArchived) {
          throw new HttpError(
            422,
            'ARCHIVED_CARD',
            'Cannot post a purchase to an archived credit card',
          );
        }

        const liabilityAcct = shared.accountsById.get(card.liabilityAccountId);
        const expenseAcct = shared.accountsById.get(input.expenseAccountId);

        if (
          expenseAcct === undefined ||
          expenseAcct.workspaceId !== card.workspaceId ||
          (expenseAcct.visibility === 'PRIVATE' && expenseAcct.ownerUserId !== input.ownerUserId)
        ) {
          throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Expense account not found');
        }
        if (expenseAcct.isArchived || liabilityAcct?.isArchived) {
          throw new HttpError(
            422,
            'ARCHIVED_ACCOUNT',
            'Cannot post a purchase against an archived account',
          );
        }
        if (expenseAcct.type !== 'EXPENSE') {
          throw new HttpError(
            422,
            'INVALID_ACCOUNT_TYPE',
            'Purchase expense_account_id must reference an EXPENSE account',
          );
        }
        if (expenseAcct.currency !== card.currency) {
          throw new HttpError(
            422,
            'CURRENCY_MISMATCH',
            'Expense account currency must match credit card currency',
          );
        }
        if (card.visibility === 'SHARED' && expenseAcct.visibility === 'PRIVATE') {
          throw new HttpError(
            422,
            'VISIBILITY_MISMATCH',
            'SHARED credit card purchase cannot reference a PRIVATE expense account',
          );
        }

        const signedBal = computeSignedAccountBalance(card.workspaceId, card.liabilityAccountId);
        const { availableLimitCents } = computeCardLimitMetrics(card.creditLimitCents, signedBal);
        if (!input.allowOverLimit && availableLimitCents < input.totalCents) {
          throw new HttpError(
            422,
            'CREDIT_LIMIT_EXCEEDED',
            'Purchase total exceeds available credit card limit',
          );
        }

        let firstCycle;
        let schedule;
        try {
          const billingCycle = { closingDay: card.closingDay, dueDay: card.dueDay };
          firstCycle = resolveBillingCycle(input.purchaseDate, billingCycle);
          schedule = generateInstallmentSchedule({
            purchaseDate: input.purchaseDate,
            totalCents: input.totalCents,
            installmentCount: input.installmentCount,
            billingCycle,
            remainderStrategy: input.remainderStrategy,
          });
        } catch (err) {
          if (err instanceof DomainMathError) {
            throw new HttpError(400, 'VALIDATION_ERROR', err.message);
          }
          throw err;
        }

        const internalTxIdemKey = deriveInternalLedgerIdempotencyKey(
          'cp',
          card.id,
          input.idempotencyKey,
        );
        const ledgerTx = appendBalancedLedgerTx({
          workspaceId: card.workspaceId,
          ownerUserId: input.ownerUserId,
          idempotencyKey: internalTxIdemKey,
          currency: card.currency,
          effectiveDate: input.purchaseDate,
          description: input.description,
          visibility: card.visibility,
          entries: [
            { accountId: expenseAcct.id, amountCents: input.totalCents, memo: input.description },
            {
              accountId: card.liabilityAccountId,
              amountCents: -input.totalCents,
              memo: input.description,
            },
          ],
        });

        const planId = crypto.randomUUID();
        const plan: MutableInstallmentPlan = {
          id: planId,
          workspaceId: card.workspaceId,
          ownerUserId: input.ownerUserId,
          creditCardId: card.id,
          expenseAccountId: expenseAcct.id,
          ledgerTransactionId: ledgerTx.id,
          idempotencyKey: input.idempotencyKey,
          requestHash: input.requestHash,
          description: input.description,
          purchaseDate: input.purchaseDate,
          totalCents: input.totalCents,
          installmentCount: input.installmentCount,
          remainderStrategy: input.remainderStrategy,
          visibility: card.visibility,
          status: 'ACTIVE',
          createdAt: new Date().toISOString(),
        };

        plansById.set(planId, plan);
        planIdByIdempotency.set(idemKey, planId);

        for (let i = 0; i < schedule.length; i += 1) {
          const item = schedule[i];
          if (item === undefined) {
            continue;
          }
          const periodStartDate =
            i === 0 ? firstCycle.periodStartDate : (schedule[i - 1]?.closingDate ?? firstCycle.periodStartDate);
          const cmKey = cardMonthKey(card.id, item.statementMonth);
          const existingStmtId = statementIdByCardMonth.get(cmKey);

          let stmt: MutableCardStatement;
          if (existingStmtId !== undefined) {
            const existingStmt = statementsById.get(existingStmtId)!;
            existingStmt.totalCents += item.amountCents;
            if (existingStmt.status === 'PAID' && existingStmt.paidCents < existingStmt.totalCents) {
              existingStmt.status = existingStmt.paidCents > 0 ? 'PARTIAL' : 'OPEN';
            }
            stmt = existingStmt;
          } else {
            stmt = {
              id: crypto.randomUUID(),
              workspaceId: card.workspaceId,
              creditCardId: card.id,
              statementMonth: item.statementMonth,
              periodStartDate,
              closingDate: item.closingDate,
              dueDate: item.dueDate,
              status: 'OPEN',
              totalCents: item.amountCents,
              paidCents: 0,
            };
            statementsById.set(stmt.id, stmt);
            statementIdByCardMonth.set(cmKey, stmt.id);
          }

          const itemRecord: MutableInstallmentItem = {
            id: crypto.randomUUID(),
            workspaceId: card.workspaceId,
            installmentPlanId: plan.id,
            cardStatementId: stmt.id,
            ledgerTransactionId: ledgerTx.id,
            installmentNumber: item.installmentNumber,
            amountCents: item.amountCents,
            statementMonth: item.statementMonth,
            closingDate: item.closingDate,
            dueDate: item.dueDate,
            status: 'SCHEDULED',
          };
          itemsById.set(itemRecord.id, itemRecord);
        }

        return { purchase: hydratePurchaseRecord(plan), replayed: false };
      },

      async listCardStatements(
        input: ListCardStatementsInput,
      ): Promise<ListCardStatementsResult> {
        const visible = findVisibleCardSync(input.cardId, input.userId);
        if (visible === null) {
          throw new HttpError(404, 'CARD_NOT_FOUND', 'Credit card not found');
        }

        const statements: CardStatementSummary[] = [];
        for (const stmt of statementsById.values()) {
          if (stmt.creditCardId !== visible.card.id) {
            continue;
          }
          if (input.status !== undefined && stmt.status !== input.status) {
            continue;
          }
          if (input.fromMonth !== undefined && stmt.statementMonth < input.fromMonth) {
            continue;
          }
          if (input.toMonth !== undefined && stmt.statementMonth > input.toMonth) {
            continue;
          }

          let installmentCount = 0;
          for (const item of itemsById.values()) {
            if (item.cardStatementId === stmt.id && item.status !== 'CANCELLED') {
              installmentCount += 1;
            }
          }

          const remaining = stmt.totalCents - stmt.paidCents;
          statements.push({
            id: stmt.id,
            statementMonth: stmt.statementMonth,
            periodStartDate: stmt.periodStartDate,
            closingDate: stmt.closingDate,
            dueDate: stmt.dueDate,
            status: stmt.status,
            totalCents: stmt.totalCents,
            paidCents: stmt.paidCents,
            remainingCents: remaining === 0 ? 0 : remaining,
            installmentCount,
          });
        }

        statements.sort((a, b) => a.statementMonth.localeCompare(b.statementMonth));

        return {
          creditCardId: visible.card.id,
          workspaceId: visible.card.workspaceId,
          currency: visible.card.currency,
          statements,
        };
      },

      async payCardStatement(input: PayCardStatementInput): Promise<PayCardStatementResult> {
        const visible = findVisibleCardSync(input.cardId, input.ownerUserId);
        if (visible === null) {
          throw new HttpError(404, 'CARD_NOT_FOUND', 'Credit card not found');
        }
        if (visible.membership.role === 'VIEWER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'VIEWER members cannot pay credit card statements',
          );
        }

        const { card } = visible;
        const idemKey = idemScopeKey(card.workspaceId, input.ownerUserId, input.idempotencyKey);
        const existingPayId = paymentIdByIdempotency.get(idemKey);
        if (existingPayId !== undefined) {
          const existingPay = paymentsById.get(existingPayId);
          if (existingPay !== undefined) {
            if (existingPay.requestHash !== input.requestHash) {
              throw new HttpError(
                409,
                'IDEMPOTENCY_KEY_CONFLICT',
                'Idempotency-Key was already used with a different payment payload',
              );
            }
            return { payment: hydratePaymentRecord(existingPay), replayed: true };
          }
        }

        const stmt = statementsById.get(input.statementId);
        if (
          stmt === undefined ||
          stmt.creditCardId !== card.id ||
          stmt.workspaceId !== card.workspaceId
        ) {
          throw new HttpError(404, 'STATEMENT_NOT_FOUND', 'Card statement not found');
        }

        const liabilityAcct = shared.accountsById.get(card.liabilityAccountId);
        const sourceAcct = shared.accountsById.get(input.sourceAccountId);

        if (
          sourceAcct === undefined ||
          sourceAcct.workspaceId !== card.workspaceId ||
          (sourceAcct.visibility === 'PRIVATE' && sourceAcct.ownerUserId !== input.ownerUserId)
        ) {
          throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Source account not found');
        }
        if (sourceAcct.isArchived || liabilityAcct?.isArchived) {
          throw new HttpError(
            422,
            'ARCHIVED_ACCOUNT',
            'Cannot settle statement using an archived account',
          );
        }
        if (sourceAcct.type !== 'ASSET') {
          throw new HttpError(
            422,
            'INVALID_ACCOUNT_TYPE',
            'Statement payment source_account_id must reference an ASSET account',
          );
        }
        if (sourceAcct.currency !== card.currency) {
          throw new HttpError(
            422,
            'CURRENCY_MISMATCH',
            'Source account currency must match credit card currency',
          );
        }

        if (stmt.totalCents === 0) {
          throw new HttpError(422, 'STATEMENT_NOTHING_DUE', 'This statement has no balance due');
        }

        const remainingDue = stmt.totalCents - stmt.paidCents;
        if (remainingDue === 0 || stmt.status === 'PAID') {
          throw new HttpError(
            409,
            'STATEMENT_ALREADY_PAID',
            'This statement has already been paid in full',
          );
        }

        const payAmount = input.amountCents ?? remainingDue;
        if (payAmount <= 0) {
          throw new HttpError(400, 'VALIDATION_ERROR', 'Payment amount must be positive');
        }
        if (payAmount > remainingDue) {
          throw new HttpError(
            422,
            'PAYMENT_EXCEEDS_STATEMENT_DUE',
            'Payment amount exceeds statement remaining balance due',
          );
        }

        const paymentTxVisibility: Visibility =
          card.visibility === 'PRIVATE' || sourceAcct.visibility === 'PRIVATE'
            ? 'PRIVATE'
            : 'SHARED';

        const internalTxIdemKey = deriveInternalLedgerIdempotencyKey(
          'sp',
          stmt.id,
          input.idempotencyKey,
        );
        const ledgerTx = appendBalancedLedgerTx({
          workspaceId: card.workspaceId,
          ownerUserId: input.ownerUserId,
          idempotencyKey: internalTxIdemKey,
          currency: card.currency,
          effectiveDate: input.effectiveDate,
          description: `Pagamento fatura ${card.name} (${stmt.statementMonth})`,
          visibility: paymentTxVisibility,
          entries: [
            { accountId: card.liabilityAccountId, amountCents: payAmount, memo: input.memo },
            { accountId: sourceAcct.id, amountCents: -payAmount, memo: input.memo },
          ],
        });

        stmt.paidCents += payAmount;
        stmt.status = stmt.paidCents === stmt.totalCents ? 'PAID' : 'PARTIAL';

        if (stmt.status === 'PAID') {
          const affectedPlanIds = new Set<string>();
          for (const item of itemsById.values()) {
            if (
              item.cardStatementId === stmt.id &&
              (item.status === 'SCHEDULED' || item.status === 'BILLED')
            ) {
              item.status = 'PAID';
              affectedPlanIds.add(item.installmentPlanId);
            }
          }

          for (const planId of affectedPlanIds) {
            const plan = plansById.get(planId);
            if (plan === undefined || plan.status !== 'ACTIVE') {
              continue;
            }
            let hasUnpaid = false;
            for (const item of itemsById.values()) {
              if (
                item.installmentPlanId === planId &&
                (item.status === 'SCHEDULED' || item.status === 'BILLED')
              ) {
                hasUnpaid = true;
                break;
              }
            }
            if (!hasUnpaid) {
              plan.status = 'COMPLETED';
            }
          }
        }

        const payment: StoredStatementPayment = {
          id: crypto.randomUUID(),
          workspaceId: card.workspaceId,
          ownerUserId: input.ownerUserId,
          creditCardId: card.id,
          cardStatementId: stmt.id,
          sourceAccountId: sourceAcct.id,
          ledgerTransactionId: ledgerTx.id,
          idempotencyKey: input.idempotencyKey,
          requestHash: input.requestHash,
          amountCents: payAmount,
          effectiveDate: input.effectiveDate,
          createdAt: new Date().toISOString(),
        };

        paymentsById.set(payment.id, payment);
        paymentIdByIdempotency.set(idemKey, payment.id);

        return { payment: hydratePaymentRecord(payment), replayed: false };
      },

      async listCardInstallments(
        input: ListCardInstallmentsInput,
      ): Promise<ListCardInstallmentsResult> {
        const visible = findVisibleCardSync(input.cardId, input.userId);
        if (visible === null) {
          throw new HttpError(404, 'CARD_NOT_FOUND', 'Credit card not found');
        }

        const matchedPlans: MutableInstallmentPlan[] = [];
        for (const plan of plansById.values()) {
          if (plan.creditCardId !== visible.card.id) {
            continue;
          }
          if (input.status !== 'ALL' && plan.status !== input.status) {
            continue;
          }
          matchedPlans.push(plan);
        }

        matchedPlans.sort((a, b) => {
          if (a.purchaseDate !== b.purchaseDate) {
            return b.purchaseDate.localeCompare(a.purchaseDate);
          }
          if (a.createdAt !== b.createdAt) {
            return b.createdAt.localeCompare(a.createdAt);
          }
          return b.id.localeCompare(a.id);
        });

        const installmentPlans: CardInstallmentPlanView[] = matchedPlans.map((plan) => {
          const items: CardInstallmentPlanItemView[] = [];
          let paidCount = 0;
          let remainingBig = 0n;

          for (const item of itemsById.values()) {
            if (item.installmentPlanId !== plan.id) {
              continue;
            }
            if (item.status === 'PAID') {
              paidCount += 1;
            } else if (item.status !== 'CANCELLED') {
              remainingBig += BigInt(item.amountCents);
            }
            items.push({
              id: item.id,
              installmentNumber: item.installmentNumber,
              totalInstallments: plan.installmentCount,
              statementMonth: item.statementMonth,
              dueDate: item.dueDate,
              amountCents: item.amountCents,
              status: item.status,
            });
          }

          items.sort((a, b) => a.installmentNumber - b.installmentNumber);

          return {
            id: plan.id,
            description: plan.description,
            purchaseDate: plan.purchaseDate,
            totalCents: plan.totalCents,
            installmentCount: plan.installmentCount,
            remainderStrategy: plan.remainderStrategy,
            expenseAccountId: plan.expenseAccountId,
            ledgerTransactionId: plan.ledgerTransactionId,
            status: plan.status,
            paidInstallmentsCount: paidCount,
            remainingCents: parseSafeBigIntCents(remainingBig, 'remaining_cents'),
            items,
          };
        });

        return {
          creditCardId: visible.card.id,
          workspaceId: visible.card.workspaceId,
          currency: visible.card.currency,
          installmentPlans,
        };
      },
    },

    forecast: {
      async getCashflowForecast(
        input: GetCashflowForecastInput,
      ): Promise<WorkspaceCashflowForecastResult> {
        const membership = shared.getActiveMembershipSync(input.workspaceId, input.userId);
        const ws = shared.workspacesById.get(input.workspaceId);
        if (membership === null || ws === undefined) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }

        const targetCurrency = input.currency ?? ws.defaultCurrency;

        // 1. Live starting liquid balance across visible non-archived ASSET accounts
        const visibleLiquidAssetIds = new Set<string>();
        for (const acct of shared.accountsById.values()) {
          if (
            acct.workspaceId === input.workspaceId &&
            acct.type === 'ASSET' &&
            acct.currency === targetCurrency &&
            !acct.isArchived &&
            (acct.visibility === 'SHARED' || acct.ownerUserId === input.userId)
          ) {
            visibleLiquidAssetIds.add(acct.id);
          }
        }

        let liquidSum = 0n;
        for (const stored of shared.transactionsById.values()) {
          if (stored.record.workspaceId !== input.workspaceId) {
            continue;
          }
          for (const entry of stored.record.entries) {
            if (visibleLiquidAssetIds.has(entry.accountId)) {
              liquidSum += BigInt(entry.amountCents);
            }
          }
        }
        const startingLiquidBalanceCents = parseSafeBigIntCents(
          liquidSum,
          'starting_liquid_balance_cents',
        );

        // 2. Persisted recurring monthly cash-flows
        let persistedIncomeBig = 0n;
        let persistedExpenseBig = 0n;
        for (const item of recurringById.values()) {
          if (
            item.workspaceId === input.workspaceId &&
            item.currency === targetCurrency &&
            item.isActive &&
            (item.visibility === 'SHARED' || item.ownerUserId === input.userId)
          ) {
            if (item.direction === 'INCOME') {
              persistedIncomeBig += BigInt(item.amountCents);
            } else {
              persistedExpenseBig += BigInt(item.amountCents);
            }
          }
        }

        const incomeOverrideApplied = input.expectedMonthlyIncomeCents !== undefined;
        const fixedExpensesOverrideApplied = input.expectedMonthlyFixedExpensesCents !== undefined;
        const expectedMonthlyIncomeCents =
          input.expectedMonthlyIncomeCents ??
          parseSafeBigIntCents(persistedIncomeBig, 'expected_monthly_income_cents');
        const expectedMonthlyFixedExpensesCents =
          input.expectedMonthlyFixedExpensesCents ??
          parseSafeBigIntCents(persistedExpenseBig, 'expected_monthly_fixed_expenses_cents');

        // 3. Unpaid card statement commitments for visible non-archived cards
        const cardCommitments: ForecastCardCommitmentInput[] = [];
        for (const stmt of statementsById.values()) {
          if (stmt.workspaceId !== input.workspaceId || stmt.totalCents <= stmt.paidCents) {
            continue;
          }
          const card = cardsById.get(stmt.creditCardId);
          if (
            card === undefined ||
            card.isArchived ||
            card.currency !== targetCurrency ||
            (card.visibility === 'PRIVATE' && card.ownerUserId !== input.userId)
          ) {
            continue;
          }

          let unpaidInstallments = 0;
          for (const item of itemsById.values()) {
            if (
              item.cardStatementId === stmt.id &&
              (item.status === 'SCHEDULED' || item.status === 'BILLED')
            ) {
              unpaidInstallments += 1;
            }
          }

          cardCommitments.push({
            cardId: card.id,
            cardName: card.name,
            statementId: stmt.id,
            statementMonth: stmt.statementMonth,
            dueDate: stmt.dueDate,
            remainingDueCents: stmt.totalCents - stmt.paidCents,
            installmentCount: unpaidInstallments,
          });
        }

        try {
          const forecast = computeCashflowForecast({
            fromMonth: input.fromMonth,
            months: input.months,
            startingLiquidBalanceCents,
            expectedMonthlyIncomeCents,
            expectedMonthlyFixedExpensesCents,
            cardCommitments,
          });

          return {
            workspaceId: input.workspaceId,
            currency: targetCurrency,
            baselineSource: {
              incomeOverrideApplied,
              fixedExpensesOverrideApplied,
              expectedMonthlyIncomeCents,
              expectedMonthlyFixedExpensesCents,
            },
            forecast,
          };
        } catch (err) {
          if (err instanceof ForecastError) {
            throw new HttpError(400, 'VALIDATION_ERROR', err.message);
          }
          throw err;
        }
      },

      async listRecurringCashflows(
        input: ListRecurringCashflowsInput,
      ): Promise<ListRecurringCashflowsResult> {
        const membership = shared.getActiveMembershipSync(input.workspaceId, input.userId);
        if (membership === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }

        const items: RecurringCashflowRecord[] = [];
        let incomeBig = 0n;
        let expenseBig = 0n;

        for (const item of recurringById.values()) {
          if (item.workspaceId !== input.workspaceId || !item.isActive) {
            continue;
          }
          if (item.visibility === 'PRIVATE' && item.ownerUserId !== input.userId) {
            continue;
          }
          if (input.currency !== undefined && item.currency !== input.currency) {
            continue;
          }
          if (item.direction === 'INCOME') {
            incomeBig += BigInt(item.amountCents);
          } else {
            expenseBig += BigInt(item.amountCents);
          }
          items.push({ ...item });
        }

        items.sort((a, b) => {
          if (a.direction !== b.direction) return a.direction.localeCompare(b.direction);
          if (a.dayOfMonth !== b.dayOfMonth) return a.dayOfMonth - b.dayOfMonth;
          if (a.name !== b.name) return a.name.localeCompare(b.name);
          return a.id.localeCompare(b.id);
        });

        return {
          workspaceId: input.workspaceId,
          items,
          totals: {
            monthlyIncomeCents: parseSafeBigIntCents(incomeBig, 'monthly_income_cents'),
            monthlyFixedExpensesCents: parseSafeBigIntCents(
              expenseBig,
              'monthly_fixed_expenses_cents',
            ),
          },
        };
      },

      async createRecurringCashflow(
        input: CreateRecurringCashflowInput,
      ): Promise<RecurringCashflowRecord> {
        const membership = shared.getActiveMembershipSync(input.workspaceId, input.ownerUserId);
        if (membership === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }
        if (membership.role === 'VIEWER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'VIEWER members cannot create recurring cash-flows',
          );
        }

        const record: MutableRecurringCashflow = {
          id: crypto.randomUUID(),
          workspaceId: input.workspaceId,
          ownerUserId: input.ownerUserId,
          visibility: input.visibility,
          name: input.name,
          direction: input.direction,
          amountCents: input.amountCents,
          currency: input.currency,
          dayOfMonth: input.dayOfMonth,
          isActive: true,
          createdAt: new Date().toISOString(),
        };
        recurringById.set(record.id, record);
        return { ...record };
      },

      async deactivateRecurringCashflow(input: {
        readonly recurringId: string;
        readonly userId: string;
      }): Promise<{ readonly id: string; readonly isActive: false }> {
        const item = recurringById.get(input.recurringId);
        if (item === undefined || !item.isActive) {
          throw new HttpError(
            404,
            'RECURRING_CASHFLOW_NOT_FOUND',
            'Recurring cash-flow not found',
          );
        }

        const membership = shared.getActiveMembershipSync(item.workspaceId, input.userId);
        if (
          membership === null ||
          (item.visibility === 'PRIVATE' && item.ownerUserId !== input.userId)
        ) {
          throw new HttpError(
            404,
            'RECURRING_CASHFLOW_NOT_FOUND',
            'Recurring cash-flow not found',
          );
        }
        if (membership.role === 'VIEWER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'VIEWER members cannot delete recurring cash-flows',
          );
        }

        item.isActive = false;
        return { id: item.id, isActive: false };
      },
    },
  };
}
