import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../db/pool';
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
  type RecurringDirection,
  type StatementPaymentRecord,
  type StatementStatus,
  type WorkspaceCashflowForecastResult,
} from './m2-types';
import {
  computeTransactionRequestHash,
  parseSafeBigIntCents,
  type AccountType,
  type Visibility,
  type WorkspaceRole,
} from './types';

interface PgErrorLike {
  readonly code?: string;
  readonly constraint?: string;
  readonly message?: string;
}

function asPgError(err: unknown): PgErrorLike | null {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    return err as PgErrorLike;
  }
  return null;
}

function toIsoTimestamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapPgM2CheckViolation(pgErr: PgErrorLike): HttpError {
  const msg = (pgErr.message ?? '').toLowerCase();
  if (msg.includes('liability account') && msg.includes('must reference a liability')) {
    return new HttpError(
      422,
      'INVALID_ACCOUNT_TYPE',
      'Credit card backing account must be of type LIABILITY',
    );
  }
  if (msg.includes('must be of type asset')) {
    return new HttpError(
      422,
      'INVALID_ACCOUNT_TYPE',
      'Statement payment source account must be of type ASSET',
    );
  }
  if (msg.includes('archived')) {
    return new HttpError(422, 'ARCHIVED_ACCOUNT', 'Referenced account is archived');
  }
  if (msg.includes('visibility') || msg.includes('private')) {
    return new HttpError(
      422,
      'VISIBILITY_MISMATCH',
      'Visibility conflicts with referenced account or credit card',
    );
  }
  if (msg.includes('currency')) {
    return new HttpError(422, 'CURRENCY_MISMATCH', 'Currency mismatch across referenced records');
  }
  if (msg.includes('paid_cents')) {
    return new HttpError(
      422,
      'PAYMENT_EXCEEDS_STATEMENT_DUE',
      'Payment amount exceeds statement remaining balance due',
    );
  }
  return new HttpError(422, 'UNPROCESSABLE_ENTITY', 'Database constraint validation failed');
}

async function queryActiveMembership(
  queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'>,
  workspaceId: string,
  userId: string,
): Promise<{ readonly workspaceId: string; readonly userId: string; readonly role: WorkspaceRole } | null> {
  const res = await queryable.query<{
    workspace_id: string;
    user_id: string;
    role: WorkspaceRole;
  }>(
    `SELECT workspace_id, user_id, role
       FROM public.workspace_members
      WHERE workspace_id = $1
        AND user_id = $2
        AND status = 'ACTIVE'`,
    [workspaceId, userId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    return null;
  }
  return { workspaceId: row.workspace_id, userId: row.user_id, role: row.role };
}

interface RawCardRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly owner_user_id: string;
  readonly liability_account_id: string;
  readonly name: string;
  readonly last_four: string | null;
  readonly skin: CardSkin;
  readonly monthly_ceiling_cents: string | number | null;
  readonly currency: string;
  readonly credit_limit_cents: string | number;
  readonly closing_day: number;
  readonly due_day: number;
  readonly visibility: Visibility;
  readonly is_archived: boolean;
  readonly created_at: Date | string;
}

async function findVisibleCard(
  queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'>,
  cardId: string,
  userId: string,
): Promise<{ readonly card: RawCardRow; readonly role: WorkspaceRole } | null> {
  const res = await queryable.query<RawCardRow & { readonly role: WorkspaceRole }>(
    `SELECT cc.id, cc.workspace_id, cc.owner_user_id, cc.liability_account_id,
            cc.name, cc.last_four, cc.currency, cc.credit_limit_cents,
            cc.closing_day, cc.due_day, cc.visibility, cc.is_archived, cc.created_at,
            wm.role
       FROM public.credit_cards cc
       JOIN public.workspace_members wm
         ON wm.workspace_id = cc.workspace_id
        AND wm.user_id = $2
        AND wm.status = 'ACTIVE'
      WHERE cc.id = $1
        AND (cc.visibility = 'SHARED' OR (cc.visibility = 'PRIVATE' AND cc.owner_user_id = $2))`,
    [cardId, userId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    return null;
  }
  return { card: row, role: row.role };
}

async function querySignedAccountBalance(
  queryable: Pick<Pool, 'query'> | Pick<PoolClient, 'query'>,
  workspaceId: string,
  accountId: string,
): Promise<number> {
  const res = await queryable.query<{ signed_balance_cents: string }>(
    `SELECT COALESCE(SUM(amount_cents), 0)::bigint AS signed_balance_cents
       FROM public.ledger_entries
      WHERE workspace_id = $1
        AND account_id = $2`,
    [workspaceId, accountId],
  );
  return parseSafeBigIntCents(res.rows[0]?.signed_balance_cents ?? '0', 'signed_balance_cents');
}

interface RawPurchasePlanRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly owner_user_id: string;
  readonly credit_card_id: string;
  readonly expense_account_id: string | null;
  readonly ledger_transaction_id: string | null;
  readonly idempotency_key: string;
  readonly request_hash: string;
  readonly description: string;
  readonly purchase_date: string;
  readonly total_cents: string | number;
  readonly installment_count: number;
  readonly remainder_strategy: RemainderStrategy;
  readonly visibility: Visibility;
  readonly status: InstallmentPlanStatus;
  readonly created_at: Date | string;
}

async function hydratePurchasePlan(
  client: PoolClient,
  planRow: RawPurchasePlanRow,
): Promise<CreatedCardPurchaseRecord> {
  const itemsRes = await client.query<{
    id: string;
    card_statement_id: string;
    installment_number: number;
    amount_cents: string | number;
    statement_month: string;
    closing_date: string;
    due_date: string;
    status: InstallmentItemStatus;
  }>(
    `SELECT id, card_statement_id, installment_number, amount_cents,
            statement_month,
            to_char(closing_date, 'YYYY-MM-DD') AS closing_date,
            to_char(due_date, 'YYYY-MM-DD') AS due_date,
            status
       FROM public.installment_items
      WHERE workspace_id = $1
        AND installment_plan_id = $2
      ORDER BY installment_number ASC`,
    [planRow.workspace_id, planRow.id],
  );

  const items: CreatedInstallmentItemRecord[] = itemsRes.rows.map((row) => ({
    id: row.id,
    cardStatementId: row.card_statement_id,
    installmentNumber: Number(row.installment_number),
    totalInstallments: Number(planRow.installment_count),
    amountCents: parseSafeBigIntCents(row.amount_cents, 'amount_cents'),
    statementMonth: row.statement_month.trim(),
    closingDate: row.closing_date,
    dueDate: row.due_date,
    status: row.status,
  }));

  return {
    id: planRow.id,
    workspaceId: planRow.workspace_id,
    ownerUserId: planRow.owner_user_id,
    creditCardId: planRow.credit_card_id,
    expenseAccountId: planRow.expense_account_id ?? '',
    ledgerTransactionId: planRow.ledger_transaction_id ?? '',
    idempotencyKey: planRow.idempotency_key,
    description: planRow.description,
    purchaseDate: planRow.purchase_date,
    totalCents: parseSafeBigIntCents(planRow.total_cents, 'total_cents'),
    installmentCount: Number(planRow.installment_count),
    remainderStrategy: planRow.remainder_strategy,
    visibility: planRow.visibility,
    status: planRow.status,
    createdAt: toIsoTimestamp(planRow.created_at),
    items,
  };
}

async function findExistingPurchaseByIdempotencyKey(
  client: PoolClient,
  workspaceId: string,
  ownerUserId: string,
  idempotencyKey: string,
  expectedRequestHash: string,
): Promise<CreatedCardPurchaseRecord | null> {
  const res = await client.query<RawPurchasePlanRow>(
    `SELECT id, workspace_id, owner_user_id, credit_card_id,
            expense_account_id, ledger_transaction_id, idempotency_key, request_hash,
            description, to_char(purchase_date, 'YYYY-MM-DD') AS purchase_date,
            total_cents, installment_count, remainder_strategy, visibility, status, created_at
       FROM public.installment_plans
      WHERE workspace_id = $1
        AND owner_user_id = $2
        AND idempotency_key = $3`,
    [workspaceId, ownerUserId, idempotencyKey],
  );
  const row = res.rows[0];
  if (row === undefined) {
    return null;
  }
  if (row.request_hash !== expectedRequestHash) {
    throw new HttpError(
      409,
      'IDEMPOTENCY_KEY_CONFLICT',
      'Idempotency-Key was already used with a different purchase payload',
    );
  }
  return hydratePurchasePlan(client, row);
}

interface RawStatementPaymentRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly credit_card_id: string;
  readonly card_statement_id: string;
  readonly source_account_id: string;
  readonly ledger_transaction_id: string;
  readonly idempotency_key: string;
  readonly request_hash: string;
  readonly amount_cents: string | number;
  readonly effective_date: string;
  readonly created_at: Date | string;
}

async function hydrateStatementPayment(
  client: PoolClient,
  payRow: RawStatementPaymentRow,
): Promise<StatementPaymentRecord> {
  const stmtRes = await client.query<{
    id: string;
    statement_month: string;
    status: StatementStatus;
    total_cents: string | number;
    paid_cents: string | number;
  }>(
    `SELECT id, statement_month, status, total_cents, paid_cents
       FROM public.card_statements
      WHERE id = $1
        AND workspace_id = $2`,
    [payRow.card_statement_id, payRow.workspace_id],
  );
  const stmt = stmtRes.rows[0];
  if (stmt === undefined) {
    throw new HttpError(404, 'STATEMENT_NOT_FOUND', 'Card statement not found');
  }

  const totalCents = parseSafeBigIntCents(stmt.total_cents, 'total_cents');
  const paidCents = parseSafeBigIntCents(stmt.paid_cents, 'paid_cents');
  const remainingCents = totalCents - paidCents;

  return {
    paymentId: payRow.id,
    workspaceId: payRow.workspace_id,
    creditCardId: payRow.credit_card_id,
    cardStatementId: payRow.card_statement_id,
    sourceAccountId: payRow.source_account_id,
    ledgerTransactionId: payRow.ledger_transaction_id,
    idempotencyKey: payRow.idempotency_key,
    amountCents: parseSafeBigIntCents(payRow.amount_cents, 'amount_cents'),
    effectiveDate: payRow.effective_date,
    statement: {
      id: stmt.id,
      statementMonth: stmt.statement_month.trim(),
      status: stmt.status,
      totalCents,
      paidCents,
      remainingCents: remainingCents === 0 ? 0 : remainingCents,
    },
    createdAt: toIsoTimestamp(payRow.created_at),
  };
}

async function findExistingStatementPayment(
  client: PoolClient,
  workspaceId: string,
  ownerUserId: string,
  idempotencyKey: string,
  expectedRequestHash: string,
): Promise<StatementPaymentRecord | null> {
  const res = await client.query<RawStatementPaymentRow>(
    `SELECT id, workspace_id, credit_card_id, card_statement_id,
            source_account_id, ledger_transaction_id, idempotency_key, request_hash,
            amount_cents, to_char(effective_date, 'YYYY-MM-DD') AS effective_date, created_at
       FROM public.statement_payments
      WHERE workspace_id = $1
        AND owner_user_id = $2
        AND idempotency_key = $3`,
    [workspaceId, ownerUserId, idempotencyKey],
  );
  const row = res.rows[0];
  if (row === undefined) {
    return null;
  }
  if (row.request_hash !== expectedRequestHash) {
    throw new HttpError(
      409,
      'IDEMPOTENCY_KEY_CONFLICT',
      'Idempotency-Key was already used with a different payment payload',
    );
  }
  return hydrateStatementPayment(client, row);
}

/**
 * Creates the Stage M2 PostgreSQL 16 repositories (`cards` + `forecast`)
 * sharing the exact same `Pool` and global lock hierarchy as M1.
 */
export function createPgM2Repositories(resolvePool: () => Pool): {
  readonly cards: CardRepository;
  readonly forecast: ForecastRepository;
} {
  return {
    cards: {
      async createCard(input: CreateCardInput): Promise<CreditCardRecord> {
        try {
          return await withTransaction(async (client) => {
            const membership = await queryActiveMembership(
              client,
              input.workspaceId,
              input.ownerUserId,
            );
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
              const acctRes = await client.query<{ id: string }>(
                `INSERT INTO public.accounts (
                   workspace_id, owner_user_id, name, type, subtype, currency, visibility
                 )
                 VALUES ($1, $2, $3, 'LIABILITY', 'CREDIT_CARD', $4, $5)
                 RETURNING id`,
                [
                  input.workspaceId,
                  input.ownerUserId,
                  input.name,
                  input.currency,
                  input.visibility,
                ],
              );
              const createdAcct = acctRes.rows[0];
              if (createdAcct === undefined) {
                throw new HttpError(
                  500,
                  'INTERNAL_SERVER_ERROR',
                  'Failed to auto-provision liability account',
                );
              }
              liabilityAccountId = createdAcct.id;
            } else {
              if (input.liabilityAccountId === undefined) {
                throw new HttpError(
                  400,
                  'VALIDATION_ERROR',
                  'liability_account_id is required when auto_create_account is false',
                );
              }

              const acctRes = await client.query<{
                id: string;
                owner_user_id: string;
                type: AccountType;
                currency: string;
                visibility: Visibility;
                is_archived: boolean;
              }>(
                `SELECT id, owner_user_id, type, currency, visibility, is_archived
                   FROM public.accounts
                  WHERE id = $1
                    AND workspace_id = $2
                    FOR UPDATE`,
                [input.liabilityAccountId, input.workspaceId],
              );

              const acct = acctRes.rows[0];
              if (
                acct === undefined ||
                (acct.visibility === 'PRIVATE' && acct.owner_user_id !== input.ownerUserId)
              ) {
                throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Liability account not found');
              }
              if (acct.is_archived) {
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
              if (acct.currency.trim() !== input.currency) {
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

              liabilityAccountId = acct.id;
            }

            const cardRes = await client.query<RawCardRow>(
              `INSERT INTO public.credit_cards (
                 workspace_id, owner_user_id, liability_account_id, name, last_four,
                 skin, monthly_ceiling_cents,
                 currency, credit_limit_cents, closing_day, due_day, visibility
               )
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
               RETURNING id, workspace_id, owner_user_id, liability_account_id, name, last_four,
                         skin, monthly_ceiling_cents,
                         currency, credit_limit_cents, closing_day, due_day, visibility,
                         is_archived, created_at`,
              [
                input.workspaceId,
                input.ownerUserId,
                liabilityAccountId,
                input.name,
                input.lastFour,
                input.skin ?? 'black',
                input.monthlyCeilingCents ?? null,
                input.currency,
                input.creditLimitCents,
                input.closingDay,
                input.dueDay,
                input.visibility,
              ],
            );

            const row = cardRes.rows[0];
            if (row === undefined) {
              throw new HttpError(500, 'INTERNAL_SERVER_ERROR', 'Failed to create credit card');
            }

            const signedBal = await querySignedAccountBalance(
              client,
              input.workspaceId,
              liabilityAccountId,
            );
            const creditLimitCents = parseSafeBigIntCents(
              row.credit_limit_cents,
              'credit_limit_cents',
            );
            const { usedLimitCents, availableLimitCents } = computeCardLimitMetrics(
              creditLimitCents,
              signedBal,
            );

            return {
              id: row.id,
              workspaceId: row.workspace_id,
              ownerUserId: row.owner_user_id,
              liabilityAccountId: row.liability_account_id,
              name: row.name,
              lastFour: row.last_four === null ? null : row.last_four.trim(),
              skin: row.skin,
              monthlyCeilingCents:
                row.monthly_ceiling_cents === null
                  ? null
                  : parseSafeBigIntCents(row.monthly_ceiling_cents, 'monthly_ceiling_cents'),
              currency: row.currency.trim(),
              creditLimitCents,
              closingDay: Number(row.closing_day),
              dueDay: Number(row.due_day),
              visibility: row.visibility,
              isArchived: row.is_archived,
              usedLimitCents,
              availableLimitCents,
              createdAt: toIsoTimestamp(row.created_at),
            };
          }, resolvePool());
        } catch (err) {
          if (err instanceof HttpError) {
            throw err;
          }
          const pgErr = asPgError(err);
          if (pgErr?.code === '23505') {
            if (pgErr.constraint === 'uq_credit_cards_liability_account') {
              throw new HttpError(
                409,
                'LIABILITY_ACCOUNT_ALREADY_LINKED',
                'This liability account is already linked to another credit card',
              );
            }
            if (
              pgErr.constraint === 'uq_accounts_workspace_owner_name_active' ||
              pgErr.constraint === 'uq_accounts_workspace_shared_name_active'
            ) {
              throw new HttpError(
                409,
                'ACCOUNT_NAME_CONFLICT',
                'An active account with this name already exists in the selected visibility scope',
              );
            }
          }
          if (pgErr?.code === '23514') {
            throw mapPgM2CheckViolation(pgErr);
          }
          throw err;
        }
      },

      async listVisibleCards(input: ListCardsInput): Promise<CreditCardListItem[]> {
        const pool = resolvePool();
        const membership = await queryActiveMembership(pool, input.workspaceId, input.userId);
        if (membership === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }

        const res = await pool.query<
          RawCardRow & {
            readonly signed_balance_cents: string;
            readonly next_statement_month: string | null;
            readonly next_statement_due_date: string | null;
            readonly next_statement_total_cents: string | null;
            readonly next_statement_paid_cents: string | null;
            readonly active_installment_plans_count: string;
          }
        >(
          `SELECT cc.id, cc.workspace_id, cc.owner_user_id, cc.liability_account_id,
                  cc.name, cc.last_four, cc.skin, cc.monthly_ceiling_cents,
                  cc.currency, cc.credit_limit_cents,
                  cc.closing_day, cc.due_day, cc.visibility, cc.is_archived, cc.created_at,
                  COALESCE(bal.signed_balance_cents, 0)::bigint AS signed_balance_cents,
                  nxt.statement_month AS next_statement_month,
                  nxt.due_date_str AS next_statement_due_date,
                  nxt.total_cents AS next_statement_total_cents,
                  nxt.paid_cents AS next_statement_paid_cents,
                  COALESCE(plans.active_count, 0)::int AS active_installment_plans_count
             FROM public.credit_cards cc
             LEFT JOIN LATERAL (
               SELECT COALESCE(SUM(le.amount_cents), 0)::bigint AS signed_balance_cents
                 FROM public.ledger_entries le
                WHERE le.workspace_id = cc.workspace_id
                  AND le.account_id = cc.liability_account_id
             ) bal ON true
             LEFT JOIN LATERAL (
               SELECT cs.statement_month,
                      to_char(cs.due_date, 'YYYY-MM-DD') AS due_date_str,
                      cs.total_cents,
                      cs.paid_cents
                 FROM public.card_statements cs
                WHERE cs.credit_card_id = cc.id
                  AND cs.workspace_id = cc.workspace_id
                  AND cs.total_cents > cs.paid_cents
                  AND cs.status IN ('OPEN', 'CLOSED', 'PARTIAL', 'OVERDUE')
                ORDER BY cs.due_date ASC, cs.statement_month ASC
                LIMIT 1
             ) nxt ON true
             LEFT JOIN LATERAL (
               SELECT COUNT(*)::int AS active_count
                 FROM public.installment_plans ip
                WHERE ip.credit_card_id = cc.id
                  AND ip.workspace_id = cc.workspace_id
                  AND ip.status = 'ACTIVE'
             ) plans ON true
            WHERE cc.workspace_id = $1
              AND (cc.visibility = 'SHARED' OR (cc.visibility = 'PRIVATE' AND cc.owner_user_id = $2))
              AND ($3::boolean OR cc.is_archived = false)
            ORDER BY cc.name ASC, cc.id ASC`,
          [input.workspaceId, input.userId, input.includeArchived],
        );

        return res.rows.map((row) => {
          const creditLimitCents = parseSafeBigIntCents(
            row.credit_limit_cents,
            'credit_limit_cents',
          );
          const signedBal = parseSafeBigIntCents(
            row.signed_balance_cents,
            'signed_balance_cents',
          );
          const { usedLimitCents, availableLimitCents } = computeCardLimitMetrics(
            creditLimitCents,
            signedBal,
          );

          const nextTotal =
            row.next_statement_total_cents === null
              ? 0
              : parseSafeBigIntCents(row.next_statement_total_cents, 'next_statement_total_cents');
          const nextPaid =
            row.next_statement_paid_cents === null
              ? 0
              : parseSafeBigIntCents(row.next_statement_paid_cents, 'next_statement_paid_cents');
          const nextRemaining = nextTotal - nextPaid;

          return {
            id: row.id,
            workspaceId: row.workspace_id,
            ownerUserId: row.owner_user_id,
            liabilityAccountId: row.liability_account_id,
            name: row.name,
            lastFour: row.last_four === null ? null : row.last_four.trim(),
            skin: row.skin,
            monthlyCeilingCents:
              row.monthly_ceiling_cents === null
                ? null
                : parseSafeBigIntCents(row.monthly_ceiling_cents, 'monthly_ceiling_cents'),
            currency: row.currency.trim(),
            creditLimitCents,
            closingDay: Number(row.closing_day),
            dueDay: Number(row.due_day),
            visibility: row.visibility,
            isArchived: row.is_archived,
            usedLimitCents,
            availableLimitCents,
            nextStatementMonth:
              row.next_statement_month === null ? null : row.next_statement_month.trim(),
            nextStatementDueDate: row.next_statement_due_date,
            nextStatementTotalCents: nextTotal,
            nextStatementRemainingCents: nextRemaining === 0 ? 0 : nextRemaining,
            activeInstallmentPlansCount: Number(row.active_installment_plans_count),
            createdAt: toIsoTimestamp(row.created_at),
          };
        });
      },

      async createCardPurchase(input: CreateCardPurchaseInput): Promise<CreateCardPurchaseResult> {
        try {
          return await withTransaction(async (client) => {
            // 1. Visibility & live RBAC lookup (plain SELECT, no lock yet)
            const visible = await findVisibleCard(client, input.cardId, input.ownerUserId);
            if (visible === null) {
              throw new HttpError(404, 'CARD_NOT_FOUND', 'Credit card not found');
            }
            if (visible.role === 'VIEWER') {
              throw new HttpError(
                403,
                'INSUFFICIENT_ROLE',
                'VIEWER members cannot log credit card purchases',
              );
            }

            const workspaceId = visible.card.workspace_id;

            // 2. Fast-path user-scoped idempotency check
            const fastReplay = await findExistingPurchaseByIdempotencyKey(
              client,
              workspaceId,
              input.ownerUserId,
              input.idempotencyKey,
              input.requestHash,
            );
            if (fastReplay !== null) {
              return { purchase: fastReplay, replayed: true };
            }

            // 3. Global lock Level 1: accounts in deterministic ORDER BY id ASC FOR UPDATE (QG-SEC-007)
            const lockAccountIds = [
              ...new Set([visible.card.liability_account_id, input.expenseAccountId]),
            ].sort();

            const acctsRes = await client.query<{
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
                  AND id = ANY($2::uuid[])
                ORDER BY id ASC
                  FOR UPDATE`,
              [workspaceId, lockAccountIds],
            );

            // 4. Global lock Level 2: credit_cards FOR UPDATE (serializes concurrent limit & statement writes)
            const lockedCardRes = await client.query<RawCardRow>(
              `SELECT id, workspace_id, owner_user_id, liability_account_id,
                      name, last_four, currency, credit_limit_cents,
                      closing_day, due_day, visibility, is_archived, created_at
                 FROM public.credit_cards
                WHERE id = $1
                  AND workspace_id = $2
                  FOR UPDATE`,
              [input.cardId, workspaceId],
            );
            const card = lockedCardRes.rows[0];
            if (
              card === undefined ||
              (card.visibility === 'PRIVATE' && card.owner_user_id !== input.ownerUserId)
            ) {
              throw new HttpError(404, 'CARD_NOT_FOUND', 'Credit card not found');
            }

            // 5. Post-lock idempotency re-check BEFORE credit-limit/archived checks (QG-SEC-024 pattern)
            const postLockReplay = await findExistingPurchaseByIdempotencyKey(
              client,
              workspaceId,
              input.ownerUserId,
              input.idempotencyKey,
              input.requestHash,
            );
            if (postLockReplay !== null) {
              return { purchase: postLockReplay, replayed: true };
            }

            if (card.is_archived) {
              throw new HttpError(
                422,
                'ARCHIVED_CARD',
                'Cannot post a purchase to an archived credit card',
              );
            }

            const accountMap = new Map(acctsRes.rows.map((r) => [r.id, r]));
            const liabilityAcct = accountMap.get(card.liability_account_id);
            const expenseAcct = accountMap.get(input.expenseAccountId);

            if (
              expenseAcct === undefined ||
              (expenseAcct.visibility === 'PRIVATE' &&
                expenseAcct.owner_user_id !== input.ownerUserId)
            ) {
              throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Expense account not found');
            }
            if (expenseAcct.is_archived || liabilityAcct?.is_archived) {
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

            const cardCurrency = card.currency.trim();
            if (expenseAcct.currency.trim() !== cardCurrency) {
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

            // 6. Live serialized credit limit check (BR-207)
            const creditLimitCents = parseSafeBigIntCents(
              card.credit_limit_cents,
              'credit_limit_cents',
            );
            const signedBal = await querySignedAccountBalance(
              client,
              workspaceId,
              card.liability_account_id,
            );
            const { availableLimitCents } = computeCardLimitMetrics(creditLimitCents, signedBal);

            if (!input.allowOverLimit && availableLimitCents < input.totalCents) {
              throw new HttpError(
                422,
                'CREDIT_LIMIT_EXCEEDED',
                'Purchase total exceeds available credit card limit',
              );
            }

            // 7. Compute exact billing cycles & penny-spread installment schedule
            const billingCycle = {
              closingDay: Number(card.closing_day),
              dueDay: Number(card.due_day),
            };
            const firstCycle = resolveBillingCycle(input.purchaseDate, billingCycle);
            const schedule = generateInstallmentSchedule({
              purchaseDate: input.purchaseDate,
              totalCents: input.totalCents,
              installmentCount: input.installmentCount,
              billingCycle,
              remainderStrategy: input.remainderStrategy,
            });

            // 8. Post balanced double-entry ledger transaction (Debit EXPENSE +, Credit LIABILITY -)
            const internalTxIdemKey = deriveInternalLedgerIdempotencyKey(
              'cp',
              card.id,
              input.idempotencyKey,
            );
            const ledgerEntriesInput = [
              {
                accountId: expenseAcct.id,
                amountCents: input.totalCents,
                memo: input.description,
              },
              {
                accountId: card.liability_account_id,
                amountCents: -input.totalCents,
                memo: input.description,
              },
            ];
            const ledgerRequestHash = computeTransactionRequestHash({
              workspaceId,
              effectiveDate: input.purchaseDate,
              description: input.description,
              visibility: card.visibility,
              reversalOfTransactionId: null,
              entries: ledgerEntriesInput,
            });

            const txRes = await client.query<{ id: string }>(
              `INSERT INTO public.ledger_transactions (
                 workspace_id, owner_user_id, idempotency_key, request_hash,
                 currency, effective_date, description, visibility, reversal_of_transaction_id
               )
               VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8, NULL)
               RETURNING id`,
              [
                workspaceId,
                input.ownerUserId,
                internalTxIdemKey,
                ledgerRequestHash,
                cardCurrency,
                input.purchaseDate,
                input.description,
                card.visibility,
              ],
            );
            const ledgerTransactionId = txRes.rows[0]?.id;
            if (ledgerTransactionId === undefined) {
              throw new HttpError(
                500,
                'INTERNAL_SERVER_ERROR',
                'Failed to create purchase ledger transaction',
              );
            }

            for (const entry of ledgerEntriesInput) {
              await client.query(
                `INSERT INTO public.ledger_entries (
                   workspace_id, transaction_id, account_id, currency, amount_cents, memo
                 )
                 VALUES ($1, $2, $3, $4, $5, $6)`,
                [
                  workspaceId,
                  ledgerTransactionId,
                  entry.accountId,
                  cardCurrency,
                  entry.amountCents,
                  entry.memo,
                ],
              );
            }

            // 9. 25P02-safe installment_plans insert with ON CONFLICT DO NOTHING
            const planRes = await client.query<RawPurchasePlanRow>(
              `INSERT INTO public.installment_plans (
                 workspace_id, owner_user_id, credit_card_id, expense_account_id,
                 ledger_transaction_id, idempotency_key, request_hash, description,
                 purchase_date, total_cents, installment_count, remainder_strategy,
                 visibility, status
               )
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::date, $10, $11, $12, $13, 'ACTIVE')
               ON CONFLICT (workspace_id, owner_user_id, idempotency_key) DO NOTHING
               RETURNING id, workspace_id, owner_user_id, credit_card_id,
                         expense_account_id, ledger_transaction_id, idempotency_key, request_hash,
                         description, to_char(purchase_date, 'YYYY-MM-DD') AS purchase_date,
                         total_cents, installment_count, remainder_strategy, visibility, status, created_at`,
              [
                workspaceId,
                input.ownerUserId,
                card.id,
                expenseAcct.id,
                ledgerTransactionId,
                input.idempotencyKey,
                input.requestHash,
                input.description,
                input.purchaseDate,
                input.totalCents,
                input.installmentCount,
                input.remainderStrategy,
                card.visibility,
              ],
            );

            const insertedPlan = planRes.rows[0];
            if (insertedPlan === undefined) {
              // Concurrent duplicate Idempotency-Key across cards or requests:
              // throw conflict to roll back the uncommitted ledger_transactions row cleanly,
              // OR if identical hash on same card was already committed, fail safely.
              const winner = await findExistingPurchaseByIdempotencyKey(
                client,
                workspaceId,
                input.ownerUserId,
                input.idempotencyKey,
                input.requestHash,
              );
              if (winner === null) {
                throw new HttpError(
                  409,
                  'IDEMPOTENCY_KEY_CONFLICT',
                  'Concurrent purchase idempotency conflict detected',
                );
              }
              // Force rollback of our redundant uncommitted ledger tx before returning replay
              throw new HttpError(
                409,
                'IDEMPOTENCY_KEY_CONFLICT',
                'Idempotency-Key was already used with another purchase',
              );
            }

            // 10. Chronologically upsert card_statements & insert installment_items
            const createdItems: CreatedInstallmentItemRecord[] = [];
            for (let i = 0; i < schedule.length; i += 1) {
              const item = schedule[i];
              if (item === undefined) {
                continue;
              }
              const periodStartDate =
                i === 0 ? firstCycle.periodStartDate : (schedule[i - 1]?.closingDate ?? firstCycle.periodStartDate);

              const stmtRes = await client.query<{ id: string }>(
                `INSERT INTO public.card_statements (
                   workspace_id, credit_card_id, statement_month,
                   period_start_date, closing_date, due_date,
                   status, total_cents, paid_cents
                 )
                 VALUES ($1, $2, $3, $4::date, $5::date, $6::date, 'OPEN', $7, 0)
                 ON CONFLICT (credit_card_id, statement_month) DO UPDATE
                   SET total_cents = public.card_statements.total_cents + EXCLUDED.total_cents,
                       status = CASE
                         WHEN public.card_statements.status = 'PAID'
                          AND public.card_statements.paid_cents < (public.card_statements.total_cents + EXCLUDED.total_cents)
                         THEN CASE
                           WHEN public.card_statements.paid_cents > 0 THEN 'PARTIAL'
                           ELSE 'OPEN'
                         END
                         ELSE public.card_statements.status
                       END,
                       updated_at = now()
                 RETURNING id`,
                [
                  workspaceId,
                  card.id,
                  item.statementMonth,
                  periodStartDate,
                  item.closingDate,
                  item.dueDate,
                  item.amountCents,
                ],
              );

              const statementId = stmtRes.rows[0]?.id;
              if (statementId === undefined) {
                throw new HttpError(
                  500,
                  'INTERNAL_SERVER_ERROR',
                  'Failed to upsert card statement',
                );
              }

              const itemRes = await client.query<{ id: string }>(
                `INSERT INTO public.installment_items (
                   workspace_id, installment_plan_id, card_statement_id, ledger_transaction_id,
                   installment_number, amount_cents, statement_month, closing_date, due_date, status
                 )
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, $9::date, 'SCHEDULED')
                 RETURNING id`,
                [
                  workspaceId,
                  insertedPlan.id,
                  statementId,
                  ledgerTransactionId,
                  item.installmentNumber,
                  item.amountCents,
                  item.statementMonth,
                  item.closingDate,
                  item.dueDate,
                ],
              );

              const itemId = itemRes.rows[0]?.id;
              if (itemId === undefined) {
                throw new HttpError(
                  500,
                  'INTERNAL_SERVER_ERROR',
                  'Failed to create installment item',
                );
              }

              createdItems.push({
                id: itemId,
                cardStatementId: statementId,
                installmentNumber: item.installmentNumber,
                totalInstallments: item.installmentCount,
                amountCents: item.amountCents,
                statementMonth: item.statementMonth,
                closingDate: item.closingDate,
                dueDate: item.dueDate,
                status: 'SCHEDULED',
              });
            }

            return {
              purchase: {
                id: insertedPlan.id,
                workspaceId: insertedPlan.workspace_id,
                ownerUserId: insertedPlan.owner_user_id,
                creditCardId: insertedPlan.credit_card_id,
                expenseAccountId: expenseAcct.id,
                ledgerTransactionId,
                idempotencyKey: insertedPlan.idempotency_key,
                description: insertedPlan.description,
                purchaseDate: insertedPlan.purchase_date,
                totalCents: parseSafeBigIntCents(insertedPlan.total_cents, 'total_cents'),
                installmentCount: Number(insertedPlan.installment_count),
                remainderStrategy: insertedPlan.remainder_strategy,
                visibility: insertedPlan.visibility,
                status: insertedPlan.status,
                createdAt: toIsoTimestamp(insertedPlan.created_at),
                items: createdItems,
              },
              replayed: false,
            };
          }, resolvePool());
        } catch (err) {
          if (err instanceof HttpError) {
            throw err;
          }
          if (err instanceof DomainMathError) {
            throw new HttpError(400, 'VALIDATION_ERROR', err.message);
          }
          const pgErr = asPgError(err);
          if (
            pgErr?.code === '23505' &&
            (pgErr.constraint === 'uq_ledger_transactions_idempotency' ||
              pgErr.constraint === 'uq_installment_plans_idempotency')
          ) {
            throw new HttpError(
              409,
              'IDEMPOTENCY_KEY_CONFLICT',
              'Idempotency-Key was already used with another transaction or purchase',
            );
          }
          if (pgErr?.code === '23514') {
            throw mapPgM2CheckViolation(pgErr);
          }
          throw err;
        }
      },

      async listCardStatements(
        input: ListCardStatementsInput,
      ): Promise<ListCardStatementsResult> {
        const pool = resolvePool();
        const visible = await findVisibleCard(pool, input.cardId, input.userId);
        if (visible === null) {
          throw new HttpError(404, 'CARD_NOT_FOUND', 'Credit card not found');
        }

        const params: unknown[] = [visible.card.id, visible.card.workspace_id];
        const clauses: string[] = ['cs.credit_card_id = $1', 'cs.workspace_id = $2'];

        if (input.status !== undefined) {
          params.push(input.status);
          clauses.push(`cs.status = $${params.length}`);
        }
        if (input.fromMonth !== undefined) {
          params.push(input.fromMonth);
          clauses.push(`cs.statement_month >= $${params.length}`);
        }
        if (input.toMonth !== undefined) {
          params.push(input.toMonth);
          clauses.push(`cs.statement_month <= $${params.length}`);
        }

        const res = await pool.query<{
          id: string;
          statement_month: string;
          period_start_date: string;
          closing_date: string;
          due_date: string;
          status: StatementStatus;
          total_cents: string | number;
          paid_cents: string | number;
          installment_count: string;
        }>(
          `SELECT cs.id,
                  cs.statement_month,
                  to_char(cs.period_start_date, 'YYYY-MM-DD') AS period_start_date,
                  to_char(cs.closing_date, 'YYYY-MM-DD') AS closing_date,
                  to_char(cs.due_date, 'YYYY-MM-DD') AS due_date,
                  cs.status,
                  cs.total_cents,
                  cs.paid_cents,
                  COUNT(ii.id) FILTER (WHERE ii.status <> 'CANCELLED')::int AS installment_count
             FROM public.card_statements cs
             LEFT JOIN public.installment_items ii
               ON ii.card_statement_id = cs.id
              AND ii.workspace_id = cs.workspace_id
            WHERE ${clauses.join(' AND ')}
            GROUP BY cs.id
            ORDER BY cs.statement_month ASC`,
          params,
        );

        const statements: CardStatementSummary[] = res.rows.map((row) => {
          const totalCents = parseSafeBigIntCents(row.total_cents, 'total_cents');
          const paidCents = parseSafeBigIntCents(row.paid_cents, 'paid_cents');
          const remainingCents = totalCents - paidCents;

          return {
            id: row.id,
            statementMonth: row.statement_month.trim(),
            periodStartDate: row.period_start_date,
            closingDate: row.closing_date,
            dueDate: row.due_date,
            status: row.status,
            totalCents,
            paidCents,
            remainingCents: remainingCents === 0 ? 0 : remainingCents,
            installmentCount: Number(row.installment_count),
          };
        });

        return {
          creditCardId: visible.card.id,
          workspaceId: visible.card.workspace_id,
          currency: visible.card.currency.trim(),
          statements,
        };
      },

      async payCardStatement(input: PayCardStatementInput): Promise<PayCardStatementResult> {
        try {
          return await withTransaction(async (client) => {
            // 1. Visibility & live RBAC check (plain SELECT)
            const visible = await findVisibleCard(client, input.cardId, input.ownerUserId);
            if (visible === null) {
              throw new HttpError(404, 'CARD_NOT_FOUND', 'Credit card not found');
            }
            if (visible.role === 'VIEWER') {
              throw new HttpError(
                403,
                'INSUFFICIENT_ROLE',
                'VIEWER members cannot pay credit card statements',
              );
            }

            const workspaceId = visible.card.workspace_id;

            // 2. Fast-path user-scoped idempotency lookup
            const fastReplay = await findExistingStatementPayment(
              client,
              workspaceId,
              input.ownerUserId,
              input.idempotencyKey,
              input.requestHash,
            );
            if (fastReplay !== null) {
              return { payment: fastReplay, replayed: true };
            }

            // 3. Global lock Level 1: accounts ORDER BY id ASC FOR UPDATE (QG-SEC-007)
            const lockAccountIds = [
              ...new Set([visible.card.liability_account_id, input.sourceAccountId]),
            ].sort();

            const acctsRes = await client.query<{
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
                  AND id = ANY($2::uuid[])
                ORDER BY id ASC
                  FOR UPDATE`,
              [workspaceId, lockAccountIds],
            );

            // 4. Global lock Level 2: credit_cards FOR UPDATE
            const lockedCardRes = await client.query<RawCardRow>(
              `SELECT id, workspace_id, owner_user_id, liability_account_id,
                      name, last_four, currency, credit_limit_cents,
                      closing_day, due_day, visibility, is_archived, created_at
                 FROM public.credit_cards
                WHERE id = $1
                  AND workspace_id = $2
                  FOR UPDATE`,
              [input.cardId, workspaceId],
            );
            const card = lockedCardRes.rows[0];
            if (
              card === undefined ||
              (card.visibility === 'PRIVATE' && card.owner_user_id !== input.ownerUserId)
            ) {
              throw new HttpError(404, 'CARD_NOT_FOUND', 'Credit card not found');
            }

            // 5. Global lock Level 3: card_statements FOR UPDATE (also blocks cross-card hijack)
            const stmtRes = await client.query<{
              id: string;
              statement_month: string;
              status: StatementStatus;
              total_cents: string | number;
              paid_cents: string | number;
            }>(
              `SELECT id, statement_month, status, total_cents, paid_cents
                 FROM public.card_statements
                WHERE id = $1
                  AND credit_card_id = $2
                  AND workspace_id = $3
                  FOR UPDATE`,
              [input.statementId, card.id, workspaceId],
            );

            // 6. Post-lock idempotency re-check BEFORE STATEMENT_ALREADY_PAID (QG-SEC-024 pattern)
            const postLockReplay = await findExistingStatementPayment(
              client,
              workspaceId,
              input.ownerUserId,
              input.idempotencyKey,
              input.requestHash,
            );
            if (postLockReplay !== null) {
              return { payment: postLockReplay, replayed: true };
            }

            const stmt = stmtRes.rows[0];
            if (stmt === undefined) {
              throw new HttpError(404, 'STATEMENT_NOT_FOUND', 'Card statement not found');
            }

            const accountMap = new Map(acctsRes.rows.map((r) => [r.id, r]));
            const liabilityAcct = accountMap.get(card.liability_account_id);
            const sourceAcct = accountMap.get(input.sourceAccountId);

            if (
              sourceAcct === undefined ||
              (sourceAcct.visibility === 'PRIVATE' &&
                sourceAcct.owner_user_id !== input.ownerUserId)
            ) {
              throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Source account not found');
            }
            if (sourceAcct.is_archived || liabilityAcct?.is_archived) {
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

            const cardCurrency = card.currency.trim();
            if (sourceAcct.currency.trim() !== cardCurrency) {
              throw new HttpError(
                422,
                'CURRENCY_MISMATCH',
                'Source account currency must match credit card currency',
              );
            }

            const totalCents = parseSafeBigIntCents(stmt.total_cents, 'total_cents');
            const paidCents = parseSafeBigIntCents(stmt.paid_cents, 'paid_cents');
            if (totalCents === 0) {
              throw new HttpError(
                422,
                'STATEMENT_NOTHING_DUE',
                'This statement has no balance due',
              );
            }

            const remainingDueCents = totalCents - paidCents;
            if (remainingDueCents === 0 || stmt.status === 'PAID') {
              throw new HttpError(
                409,
                'STATEMENT_ALREADY_PAID',
                'This statement has already been paid in full',
              );
            }

            const payAmount = input.amountCents ?? remainingDueCents;
            if (payAmount <= 0) {
              throw new HttpError(400, 'VALIDATION_ERROR', 'Payment amount must be positive');
            }
            if (payAmount > remainingDueCents) {
              throw new HttpError(
                422,
                'PAYMENT_EXCEEDS_STATEMENT_DUE',
                'Payment amount exceeds statement remaining balance due',
              );
            }

            // 7. Compute visibility (BR-212) and post balanced ledger settlement
            const paymentTxVisibility: Visibility =
              card.visibility === 'PRIVATE' || sourceAcct.visibility === 'PRIVATE'
                ? 'PRIVATE'
                : 'SHARED';

            const statementMonth = stmt.statement_month.trim();
            const txDescription = `Pagamento fatura ${card.name} (${statementMonth})`;
            const internalTxIdemKey = deriveInternalLedgerIdempotencyKey(
              'sp',
              stmt.id,
              input.idempotencyKey,
            );
            const ledgerEntriesInput = [
              {
                accountId: card.liability_account_id,
                amountCents: payAmount,
                memo: input.memo,
              },
              {
                accountId: sourceAcct.id,
                amountCents: -payAmount,
                memo: input.memo,
              },
            ];
            const ledgerRequestHash = computeTransactionRequestHash({
              workspaceId,
              effectiveDate: input.effectiveDate,
              description: txDescription,
              visibility: paymentTxVisibility,
              reversalOfTransactionId: null,
              entries: ledgerEntriesInput,
            });

            const txRes = await client.query<{ id: string }>(
              `INSERT INTO public.ledger_transactions (
                 workspace_id, owner_user_id, idempotency_key, request_hash,
                 currency, effective_date, description, visibility, reversal_of_transaction_id
               )
               VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8, NULL)
               RETURNING id`,
              [
                workspaceId,
                input.ownerUserId,
                internalTxIdemKey,
                ledgerRequestHash,
                cardCurrency,
                input.effectiveDate,
                txDescription,
                paymentTxVisibility,
              ],
            );
            const ledgerTransactionId = txRes.rows[0]?.id;
            if (ledgerTransactionId === undefined) {
              throw new HttpError(
                500,
                'INTERNAL_SERVER_ERROR',
                'Failed to create payment ledger transaction',
              );
            }

            for (const entry of ledgerEntriesInput) {
              await client.query(
                `INSERT INTO public.ledger_entries (
                   workspace_id, transaction_id, account_id, currency, amount_cents, memo
                 )
                 VALUES ($1, $2, $3, $4, $5, $6)`,
                [
                  workspaceId,
                  ledgerTransactionId,
                  entry.accountId,
                  cardCurrency,
                  entry.amountCents,
                  entry.memo,
                ],
              );
            }

            // 8. 25P02-safe append-only statement_payments insert
            const payRes = await client.query<RawStatementPaymentRow>(
              `INSERT INTO public.statement_payments (
                 workspace_id, owner_user_id, credit_card_id, card_statement_id,
                 source_account_id, ledger_transaction_id, idempotency_key,
                 request_hash, amount_cents, effective_date
               )
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::date)
               ON CONFLICT (workspace_id, owner_user_id, idempotency_key) DO NOTHING
               RETURNING id, workspace_id, credit_card_id, card_statement_id,
                         source_account_id, ledger_transaction_id, idempotency_key, request_hash,
                         amount_cents, to_char(effective_date, 'YYYY-MM-DD') AS effective_date, created_at`,
              [
                workspaceId,
                input.ownerUserId,
                card.id,
                stmt.id,
                sourceAcct.id,
                ledgerTransactionId,
                input.idempotencyKey,
                input.requestHash,
                payAmount,
                input.effectiveDate,
              ],
            );

            const insertedPay = payRes.rows[0];
            if (insertedPay === undefined) {
              throw new HttpError(
                409,
                'IDEMPOTENCY_KEY_CONFLICT',
                'Idempotency-Key was already used with another payment',
              );
            }

            // 9. Update card_statements paid_cents & status
            const newPaidCents = paidCents + payAmount;
            const newStatus: StatementStatus = newPaidCents === totalCents ? 'PAID' : 'PARTIAL';
            const newRemainingCents = totalCents - newPaidCents;

            await client.query(
              `UPDATE public.card_statements
                  SET paid_cents = $1,
                      status = $2,
                      updated_at = now()
                WHERE id = $3
                  AND workspace_id = $4`,
              [newPaidCents, newStatus, stmt.id, workspaceId],
            );

            // 10. On full settlement, mark statement's installment_items PAID and complete exhausted plans
            if (newStatus === 'PAID') {
              const updatedItemsRes = await client.query<{ installment_plan_id: string }>(
                `UPDATE public.installment_items
                    SET status = 'PAID'
                  WHERE card_statement_id = $1
                    AND workspace_id = $2
                    AND status IN ('SCHEDULED', 'BILLED')
                  RETURNING installment_plan_id`,
                [stmt.id, workspaceId],
              );

              const affectedPlanIds = [
                ...new Set(updatedItemsRes.rows.map((r) => r.installment_plan_id)),
              ];

              if (affectedPlanIds.length > 0) {
                await client.query(
                  `UPDATE public.installment_plans ip
                      SET status = 'COMPLETED'
                    WHERE ip.id = ANY($1::uuid[])
                      AND ip.workspace_id = $2
                      AND ip.status = 'ACTIVE'
                      AND NOT EXISTS (
                        SELECT 1
                          FROM public.installment_items ii
                         WHERE ii.installment_plan_id = ip.id
                           AND ii.workspace_id = ip.workspace_id
                           AND ii.status IN ('SCHEDULED', 'BILLED')
                      )`,
                  [affectedPlanIds, workspaceId],
                );
              }
            }

            return {
              payment: {
                paymentId: insertedPay.id,
                workspaceId,
                creditCardId: card.id,
                cardStatementId: stmt.id,
                sourceAccountId: sourceAcct.id,
                ledgerTransactionId,
                idempotencyKey: insertedPay.idempotency_key,
                amountCents: payAmount,
                effectiveDate: insertedPay.effective_date,
                statement: {
                  id: stmt.id,
                  statementMonth,
                  status: newStatus,
                  totalCents,
                  paidCents: newPaidCents,
                  remainingCents: newRemainingCents === 0 ? 0 : newRemainingCents,
                },
                createdAt: toIsoTimestamp(insertedPay.created_at),
              },
              replayed: false,
            };
          }, resolvePool());
        } catch (err) {
          if (err instanceof HttpError) {
            throw err;
          }
          const pgErr = asPgError(err);
          if (
            pgErr?.code === '23505' &&
            (pgErr.constraint === 'uq_ledger_transactions_idempotency' ||
              pgErr.constraint === 'uq_statement_payments_idempotency')
          ) {
            throw new HttpError(
              409,
              'IDEMPOTENCY_KEY_CONFLICT',
              'Idempotency-Key was already used with another transaction or payment',
            );
          }
          if (pgErr?.code === '23514') {
            throw mapPgM2CheckViolation(pgErr);
          }
          throw err;
        }
      },

      async listCardInstallments(
        input: ListCardInstallmentsInput,
      ): Promise<ListCardInstallmentsResult> {
        const pool = resolvePool();
        const visible = await findVisibleCard(pool, input.cardId, input.userId);
        if (visible === null) {
          throw new HttpError(404, 'CARD_NOT_FOUND', 'Credit card not found');
        }

        const params: unknown[] = [visible.card.id, visible.card.workspace_id];
        const clauses: string[] = ['credit_card_id = $1', 'workspace_id = $2'];
        if (input.status !== 'ALL') {
          params.push(input.status);
          clauses.push(`status = $${params.length}`);
        }

        const plansRes = await pool.query<{
          id: string;
          description: string;
          purchase_date: string;
          total_cents: string | number;
          installment_count: number;
          remainder_strategy: RemainderStrategy;
          expense_account_id: string | null;
          ledger_transaction_id: string | null;
          status: InstallmentPlanStatus;
        }>(
          `SELECT id, description,
                  to_char(purchase_date, 'YYYY-MM-DD') AS purchase_date,
                  total_cents, installment_count, remainder_strategy,
                  expense_account_id, ledger_transaction_id, status
             FROM public.installment_plans
            WHERE ${clauses.join(' AND ')}
            ORDER BY purchase_date DESC, created_at DESC, id DESC`,
          params,
        );

        const planIds = plansRes.rows.map((p) => p.id);
        const itemsByPlanId = new Map<string, CardInstallmentPlanItemView[]>();

        if (planIds.length > 0) {
          const itemsRes = await pool.query<{
            id: string;
            installment_plan_id: string;
            installment_number: number;
            statement_month: string;
            due_date: string;
            amount_cents: string | number;
            status: InstallmentItemStatus;
          }>(
            `SELECT id, installment_plan_id, installment_number,
                    statement_month,
                    to_char(due_date, 'YYYY-MM-DD') AS due_date,
                    amount_cents, status
               FROM public.installment_items
              WHERE workspace_id = $1
                AND installment_plan_id = ANY($2::uuid[])
              ORDER BY installment_number ASC`,
            [visible.card.workspace_id, planIds],
          );

          const countByPlanId = new Map(
            plansRes.rows.map((p) => [p.id, Number(p.installment_count)]),
          );

          for (const row of itemsRes.rows) {
            const list = itemsByPlanId.get(row.installment_plan_id) ?? [];
            list.push({
              id: row.id,
              installmentNumber: Number(row.installment_number),
              totalInstallments: countByPlanId.get(row.installment_plan_id) ?? 1,
              statementMonth: row.statement_month.trim(),
              dueDate: row.due_date,
              amountCents: parseSafeBigIntCents(row.amount_cents, 'amount_cents'),
              status: row.status,
            });
            itemsByPlanId.set(row.installment_plan_id, list);
          }
        }

        const installmentPlans: CardInstallmentPlanView[] = plansRes.rows.map((plan) => {
          const items = itemsByPlanId.get(plan.id) ?? [];
          let paidCount = 0;
          let remainingBig = 0n;
          for (const item of items) {
            if (item.status === 'PAID') {
              paidCount += 1;
            } else if (item.status !== 'CANCELLED') {
              remainingBig += BigInt(item.amountCents);
            }
          }

          return {
            id: plan.id,
            description: plan.description,
            purchaseDate: plan.purchase_date,
            totalCents: parseSafeBigIntCents(plan.total_cents, 'total_cents'),
            installmentCount: Number(plan.installment_count),
            remainderStrategy: plan.remainder_strategy,
            expenseAccountId: plan.expense_account_id,
            ledgerTransactionId: plan.ledger_transaction_id,
            status: plan.status,
            paidInstallmentsCount: paidCount,
            remainingCents: parseSafeBigIntCents(remainingBig, 'remaining_cents'),
            items,
          };
        });

        return {
          creditCardId: visible.card.id,
          workspaceId: visible.card.workspace_id,
          currency: visible.card.currency.trim(),
          installmentPlans,
        };
      },
    },

    forecast: {
      async getCashflowForecast(
        input: GetCashflowForecastInput,
      ): Promise<WorkspaceCashflowForecastResult> {
        const pool = resolvePool();

        const wsRes = await pool.query<{ default_currency: string }>(
          `SELECT w.default_currency
             FROM public.workspaces w
             JOIN public.workspace_members wm
               ON wm.workspace_id = w.id
              AND wm.user_id = $2
              AND wm.status = 'ACTIVE'
            WHERE w.id = $1`,
          [input.workspaceId, input.userId],
        );
        const ws = wsRes.rows[0];
        if (ws === undefined) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }

        const targetCurrency = input.currency ?? ws.default_currency.trim();

        // 1. Live liquid starting balance across visible non-archived ASSET accounts
        const liquidRes = await pool.query<{ liquid_balance_cents: string }>(
          `SELECT COALESCE(SUM(le.amount_cents), 0)::bigint AS liquid_balance_cents
             FROM public.accounts a
             LEFT JOIN public.ledger_entries le
               ON le.account_id = a.id
              AND le.workspace_id = a.workspace_id
            WHERE a.workspace_id = $1
              AND a.type = 'ASSET'
              AND a.currency = $2
              AND a.is_archived = false
              AND (a.visibility = 'SHARED' OR (a.visibility = 'PRIVATE' AND a.owner_user_id = $3))`,
          [input.workspaceId, targetCurrency, input.userId],
        );
        const startingLiquidBalanceCents = parseSafeBigIntCents(
          liquidRes.rows[0]?.liquid_balance_cents ?? '0',
          'starting_liquid_balance_cents',
        );

        // 2. Persisted active visible recurring monthly cash-flows
        const recRes = await pool.query<{
          income_cents: string;
          expense_cents: string;
        }>(
          `SELECT COALESCE(SUM(amount_cents) FILTER (WHERE direction = 'INCOME'), 0)::bigint AS income_cents,
                  COALESCE(SUM(amount_cents) FILTER (WHERE direction = 'EXPENSE'), 0)::bigint AS expense_cents
             FROM public.recurring_cashflows
            WHERE workspace_id = $1
              AND currency = $2
              AND is_active = true
              AND (visibility = 'SHARED' OR (visibility = 'PRIVATE' AND owner_user_id = $3))`,
          [input.workspaceId, targetCurrency, input.userId],
        );

        const persistedIncomeCents = parseSafeBigIntCents(
          recRes.rows[0]?.income_cents ?? '0',
          'expected_monthly_income_cents',
        );
        const persistedFixedExpensesCents = parseSafeBigIntCents(
          recRes.rows[0]?.expense_cents ?? '0',
          'expected_monthly_fixed_expenses_cents',
        );

        const incomeOverrideApplied = input.expectedMonthlyIncomeCents !== undefined;
        const fixedExpensesOverrideApplied = input.expectedMonthlyFixedExpensesCents !== undefined;
        const expectedMonthlyIncomeCents =
          input.expectedMonthlyIncomeCents ?? persistedIncomeCents;
        const expectedMonthlyFixedExpensesCents =
          input.expectedMonthlyFixedExpensesCents ?? persistedFixedExpensesCents;

        // 3. Unpaid card statements across visible, non-archived credit cards in target currency
        const stmtRes = await pool.query<{
          card_id: string;
          card_name: string;
          statement_id: string;
          statement_month: string;
          due_date: string;
          total_cents: string | number;
          paid_cents: string | number;
          unpaid_installment_count: string;
        }>(
          `SELECT cc.id AS card_id,
                  cc.name AS card_name,
                  cs.id AS statement_id,
                  cs.statement_month,
                  to_char(cs.due_date, 'YYYY-MM-DD') AS due_date,
                  cs.total_cents,
                  cs.paid_cents,
                  COUNT(ii.id) FILTER (WHERE ii.status IN ('SCHEDULED', 'BILLED'))::int AS unpaid_installment_count
             FROM public.card_statements cs
             JOIN public.credit_cards cc
               ON cc.id = cs.credit_card_id
              AND cc.workspace_id = cs.workspace_id
             LEFT JOIN public.installment_items ii
               ON ii.card_statement_id = cs.id
              AND ii.workspace_id = cs.workspace_id
            WHERE cs.workspace_id = $1
              AND cc.currency = $2
              AND cc.is_archived = false
              AND (cc.visibility = 'SHARED' OR (cc.visibility = 'PRIVATE' AND cc.owner_user_id = $3))
              AND cs.total_cents > cs.paid_cents
            GROUP BY cc.id, cc.name, cs.id`,
          [input.workspaceId, targetCurrency, input.userId],
        );

        const cardCommitments: ForecastCardCommitmentInput[] = stmtRes.rows.map((row) => {
          const total = parseSafeBigIntCents(row.total_cents, 'total_cents');
          const paid = parseSafeBigIntCents(row.paid_cents, 'paid_cents');
          return {
            cardId: row.card_id,
            cardName: row.card_name,
            statementId: row.statement_id,
            statementMonth: row.statement_month.trim(),
            dueDate: row.due_date,
            remainingDueCents: total - paid,
            installmentCount: Number(row.unpaid_installment_count),
          };
        });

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
        const pool = resolvePool();
        const membership = await queryActiveMembership(pool, input.workspaceId, input.userId);
        if (membership === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }

        const params: unknown[] = [input.workspaceId, input.userId];
        const clauses: string[] = [
          'workspace_id = $1',
          'is_active = true',
          "(visibility = 'SHARED' OR (visibility = 'PRIVATE' AND owner_user_id = $2))",
        ];

        if (input.currency !== undefined) {
          params.push(input.currency);
          clauses.push(`currency = $${params.length}`);
        }

        const res = await pool.query<{
          id: string;
          workspace_id: string;
          owner_user_id: string;
          visibility: Visibility;
          name: string;
          direction: RecurringDirection;
          amount_cents: string | number;
          currency: string;
          day_of_month: number;
          is_active: boolean;
          created_at: Date | string;
        }>(
          `SELECT id, workspace_id, owner_user_id, visibility, name, direction,
                  amount_cents, currency, day_of_month, is_active, created_at
             FROM public.recurring_cashflows
            WHERE ${clauses.join(' AND ')}
            ORDER BY direction ASC, day_of_month ASC, name ASC, id ASC`,
          params,
        );

        let incomeBig = 0n;
        let expenseBig = 0n;

        const items: RecurringCashflowRecord[] = res.rows.map((row) => {
          const amountCents = parseSafeBigIntCents(row.amount_cents, 'amount_cents');
          if (row.direction === 'INCOME') {
            incomeBig += BigInt(amountCents);
          } else {
            expenseBig += BigInt(amountCents);
          }
          return {
            id: row.id,
            workspaceId: row.workspace_id,
            ownerUserId: row.owner_user_id,
            visibility: row.visibility,
            name: row.name,
            direction: row.direction,
            amountCents,
            currency: row.currency.trim(),
            dayOfMonth: Number(row.day_of_month),
            isActive: row.is_active,
            createdAt: toIsoTimestamp(row.created_at),
          };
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
        return withTransaction(async (client) => {
          const membership = await queryActiveMembership(
            client,
            input.workspaceId,
            input.ownerUserId,
          );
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

          const res = await client.query<{
            id: string;
            workspace_id: string;
            owner_user_id: string;
            visibility: Visibility;
            name: string;
            direction: RecurringDirection;
            amount_cents: string | number;
            currency: string;
            day_of_month: number;
            is_active: boolean;
            created_at: Date | string;
          }>(
            `INSERT INTO public.recurring_cashflows (
               workspace_id, owner_user_id, visibility, name, direction,
               amount_cents, currency, day_of_month, is_active
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true)
             RETURNING id, workspace_id, owner_user_id, visibility, name, direction,
                       amount_cents, currency, day_of_month, is_active, created_at`,
            [
              input.workspaceId,
              input.ownerUserId,
              input.visibility,
              input.name,
              input.direction,
              input.amountCents,
              input.currency,
              input.dayOfMonth,
            ],
          );

          const row = res.rows[0];
          if (row === undefined) {
            throw new HttpError(
              500,
              'INTERNAL_SERVER_ERROR',
              'Failed to create recurring cash-flow',
            );
          }

          return {
            id: row.id,
            workspaceId: row.workspace_id,
            ownerUserId: row.owner_user_id,
            visibility: row.visibility,
            name: row.name,
            direction: row.direction,
            amountCents: parseSafeBigIntCents(row.amount_cents, 'amount_cents'),
            currency: row.currency.trim(),
            dayOfMonth: Number(row.day_of_month),
            isActive: row.is_active,
            createdAt: toIsoTimestamp(row.created_at),
          };
        }, resolvePool());
      },

      async deactivateRecurringCashflow(input: {
        readonly recurringId: string;
        readonly userId: string;
      }): Promise<{ readonly id: string; readonly isActive: false }> {
        return withTransaction(async (client) => {
          const res = await client.query<{
            id: string;
            role: WorkspaceRole;
          }>(
            `SELECT rc.id, wm.role
               FROM public.recurring_cashflows rc
               JOIN public.workspace_members wm
                 ON wm.workspace_id = rc.workspace_id
                AND wm.user_id = $2
                AND wm.status = 'ACTIVE'
              WHERE rc.id = $1
                AND rc.is_active = true
                AND (rc.visibility = 'SHARED' OR (rc.visibility = 'PRIVATE' AND rc.owner_user_id = $2))
                FOR UPDATE OF rc`,
            [input.recurringId, input.userId],
          );

          const row = res.rows[0];
          if (row === undefined) {
            throw new HttpError(
              404,
              'RECURRING_CASHFLOW_NOT_FOUND',
              'Recurring cash-flow not found',
            );
          }
          if (row.role === 'VIEWER') {
            throw new HttpError(
              403,
              'INSUFFICIENT_ROLE',
              'VIEWER members cannot delete recurring cash-flows',
            );
          }

          // Soft-delete via UPDATE (compatible with qg_app's no-DELETE privilege; BR-215)
          await client.query(
            `UPDATE public.recurring_cashflows
                SET is_active = false,
                    updated_at = now()
              WHERE id = $1`,
            [row.id],
          );

          return { id: row.id, isActive: false };
        }, resolvePool());
      },
    },
  };
}
