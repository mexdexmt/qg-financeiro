import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../db/pool';
import type { BillingYearMonth } from '../domain/billing-cycle';
import {
  evaluateContainmentStatus,
  evaluateCreditExitPlan,
  type CardContainmentInput,
  type CardSkin,
} from '../domain/credit-plans';
import { HttpError } from '../http/errors';
import type { InstallmentItemStatus, StatementStatus } from './m2-types';
import {
  buildMonthWindow,
  currentUtcYearMonth,
  deriveAggregateInvoiceStatus,
  type CardAppearanceResult,
  type CardInvoicesWindowResult,
  type ContainmentPlanRecord,
  type ContainmentPlanResponse,
  type CreditExitPlanRecord,
  type CreditExitPlanResponse,
  type GetContainmentPlanInput,
  type GetCreditExitPlanInput,
  type InvoiceInstallmentItemView,
  type ListCardInvoicesInput,
  type MonthlyInvoiceWindowItem,
  type PerCardInvoiceSummary,
  type Phase3bRepositories,
  type UpdateCardAppearanceInput,
  type UpsertContainmentPlanInput,
  type UpsertCreditExitPlanInput,
} from './m7-types';
import {
  parseSafeBigIntCents,
  type Visibility,
  type WorkspaceRole,
  type WorkspaceType,
} from './types';

function toIsoTimestamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

interface WorkspaceContext {
  readonly id: string;
  readonly type: WorkspaceType;
  readonly defaultCurrency: string;
  readonly role: WorkspaceRole;
}

async function queryWorkspaceContext(
  client: Pool | PoolClient,
  workspaceId: string,
  userId: string,
): Promise<WorkspaceContext | null> {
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
    return null;
  }
  return {
    id: row.id,
    type: row.type,
    defaultCurrency: row.default_currency.trim(),
    role: row.role,
  };
}

async function queryContainmentEvaluation(
  client: Pool | PoolClient,
  workspaceId: string,
  userId: string,
  currency: string,
  planVisibility: Visibility,
  month: BillingYearMonth,
  globalMonthlyCeilingCents: number,
) {
  const visClause =
    planVisibility === 'SHARED'
      ? `cc.visibility = 'SHARED'`
      : `(cc.visibility = 'SHARED' OR (cc.visibility = 'PRIVATE' AND cc.owner_user_id = $4))`;
  const params: unknown[] =
    planVisibility === 'SHARED'
      ? [workspaceId, currency, month]
      : [workspaceId, currency, month, userId];

  const cardsRes = await client.query<{
    id: string;
    name: string;
    monthly_ceiling_cents: string | number | null;
    month_total_cents: string | number;
  }>(
    `SELECT cc.id,
            cc.name,
            cc.monthly_ceiling_cents,
            COALESCE(cs.total_cents, 0)::bigint AS month_total_cents
       FROM public.credit_cards cc
       LEFT JOIN public.card_statements cs
         ON cs.credit_card_id = cc.id
        AND cs.workspace_id = cc.workspace_id
        AND cs.statement_month = $3
      WHERE cc.workspace_id = $1
        AND cc.currency = $2
        AND cc.is_archived = false
        AND ${visClause}
      ORDER BY cc.name ASC, cc.id ASC`,
    params,
  );

  const cards: CardContainmentInput[] = cardsRes.rows.map((r) => ({
    cardId: r.id,
    cardName: r.name,
    monthlyCeilingCents:
      r.monthly_ceiling_cents === null
        ? null
        : parseSafeBigIntCents(r.monthly_ceiling_cents, 'monthly_ceiling_cents'),
    monthTotalCents: parseSafeBigIntCents(r.month_total_cents, 'month_total_cents'),
  }));

  return evaluateContainmentStatus({
    month,
    globalMonthlyCeilingCents,
    cards,
  });
}

async function queryExitPlanEvaluation(
  client: Pool | PoolClient,
  workspaceId: string,
  userId: string,
  currency: string,
  planVisibility: Visibility,
  plan: CreditExitPlanRecord,
) {
  const visClause =
    planVisibility === 'SHARED'
      ? `cc.visibility = 'SHARED'`
      : `(cc.visibility = 'SHARED' OR (cc.visibility = 'PRIVATE' AND cc.owner_user_id = $4))`;
  const params: unknown[] =
    planVisibility === 'SHARED'
      ? [workspaceId, currency, plan.startMonth]
      : [workspaceId, currency, plan.startMonth, userId];

  const committedRes = await client.query<{
    statement_month: string;
    remaining_cents: string | number;
  }>(
    `SELECT cs.statement_month,
            COALESCE(SUM(GREATEST(cs.total_cents - cs.paid_cents, 0)), 0)::bigint AS remaining_cents
       FROM public.card_statements cs
       JOIN public.credit_cards cc
         ON cc.id = cs.credit_card_id
        AND cc.workspace_id = cs.workspace_id
      WHERE cs.workspace_id = $1
        AND cc.currency = $2
        AND cc.is_archived = false
        AND cs.statement_month >= $3
        AND cs.total_cents > cs.paid_cents
        AND ${visClause}
      GROUP BY cs.statement_month
      ORDER BY cs.statement_month ASC`,
    params,
  );

  const committedByMonth: Record<BillingYearMonth, number> = {};
  for (const row of committedRes.rows) {
    const ym = row.statement_month.trim();
    const cents = parseSafeBigIntCents(row.remaining_cents, 'remaining_cents');
    if (cents > 0) {
      committedByMonth[ym] = cents;
    }
  }

  return evaluateCreditExitPlan({
    monthlyCreditCapCents: plan.monthlyCreditCapCents,
    targetMonths: plan.targetMonths,
    startMonth: plan.startMonth,
    committedByMonth,
  });
}

export function createPgM7Repositories(resolvePool: () => Pool): Phase3bRepositories {
  return {
    async updateCardAppearance(input: UpdateCardAppearanceInput): Promise<CardAppearanceResult> {
      return withTransaction(async (client) => {
        const cardRes = await client.query<{
          id: string;
          workspace_id: string;
          owner_user_id: string;
          visibility: Visibility;
          role: WorkspaceRole;
        }>(
          `SELECT cc.id, cc.workspace_id, cc.owner_user_id, cc.visibility, wm.role
             FROM public.credit_cards cc
             JOIN public.workspace_members wm
               ON wm.workspace_id = cc.workspace_id
              AND wm.user_id = $2
              AND wm.status = 'ACTIVE'
            WHERE cc.id = $1
              FOR UPDATE OF cc`,
          [input.cardId, input.userId],
        );

        const card = cardRes.rows[0];
        if (
          card === undefined ||
          (card.visibility === 'PRIVATE' && card.owner_user_id !== input.userId)
        ) {
          throw new HttpError(404, 'CARD_NOT_FOUND', 'Credit card not found');
        }
        if (card.role === 'VIEWER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'VIEWER members cannot update credit card appearance',
          );
        }

        const sets: string[] = [];
        const params: unknown[] = [];

        if (input.skin !== undefined) {
          params.push(input.skin);
          sets.push(`skin = $${params.length}`);
        }
        if (input.lastFour !== undefined) {
          params.push(input.lastFour);
          sets.push(`last_four = $${params.length}`);
        }
        sets.push('updated_at = now()');
        params.push(card.id);
        const idIdx = params.length;

        const updateRes = await client.query<{
          id: string;
          workspace_id: string;
          skin: CardSkin;
          last_four: string | null;
          monthly_ceiling_cents: string | number | null;
          updated_at: Date | string;
        }>(
          `UPDATE public.credit_cards
              SET ${sets.join(', ')}
            WHERE id = $${idIdx}
           RETURNING id, workspace_id, skin, last_four, monthly_ceiling_cents, updated_at`,
          params,
        );

        const updated = updateRes.rows[0];
        if (updated === undefined) {
          throw new HttpError(500, 'INTERNAL_SERVER_ERROR', 'Failed to update card appearance');
        }

        await client.query(
          `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
           VALUES ($1, 'CARD_APPEARANCE_UPDATED', $2)`,
          [input.userId, input.ipHash],
        );

        return {
          id: updated.id,
          workspaceId: updated.workspace_id,
          skin: updated.skin,
          lastFour: updated.last_four === null ? null : updated.last_four.trim(),
          monthlyCeilingCents:
            updated.monthly_ceiling_cents === null
              ? null
              : parseSafeBigIntCents(updated.monthly_ceiling_cents, 'monthly_ceiling_cents'),
          updatedAt: toIsoTimestamp(updated.updated_at),
        };
      }, resolvePool());
    },

    async listCardInvoices(input: ListCardInvoicesInput): Promise<CardInvoicesWindowResult> {
      const pool = resolvePool();
      const ws = await queryWorkspaceContext(pool, input.workspaceId, input.userId);
      if (ws === null) {
        throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
      }

      const currency = input.currency ?? ws.defaultCurrency;

      if (input.cardId !== undefined) {
        const cardCheck = await pool.query<{
          id: string;
          owner_user_id: string;
          visibility: Visibility;
        }>(
          `SELECT id, owner_user_id, visibility
             FROM public.credit_cards
            WHERE id = $1
              AND workspace_id = $2`,
          [input.cardId, input.workspaceId],
        );
        const card = cardCheck.rows[0];
        if (
          card === undefined ||
          (card.visibility === 'PRIVATE' && card.owner_user_id !== input.userId)
        ) {
          throw new HttpError(404, 'CARD_NOT_FOUND', 'Credit card not found');
        }
      }

      const currentMonth = currentUtcYearMonth();
      const fromMonth = input.month ?? input.fromMonth ?? currentMonth;
      const monthsCount = input.month !== undefined ? 1 : (input.months ?? 6);
      const monthWindow = buildMonthWindow(fromMonth, monthsCount);

      const cardParams: unknown[] = [input.workspaceId, input.userId, currency];
      let cardFilterClause = '';
      if (input.cardId !== undefined) {
        cardParams.push(input.cardId);
        cardFilterClause = `AND cc.id = $${cardParams.length}`;
      }

      const cardsRes = await pool.query<{
        id: string;
        name: string;
        skin: CardSkin;
        last_four: string | null;
      }>(
        `SELECT cc.id, cc.name, cc.skin, cc.last_four
           FROM public.credit_cards cc
          WHERE cc.workspace_id = $1
            AND cc.is_archived = false
            AND cc.currency = $3
            AND (cc.visibility = 'SHARED' OR (cc.visibility = 'PRIVATE' AND cc.owner_user_id = $2))
            ${cardFilterClause}
          ORDER BY cc.name ASC, cc.id ASC`,
        cardParams,
      );

      const cardMap = new Map(
        cardsRes.rows.map((c) => [
          c.id,
          {
            id: c.id,
            name: c.name,
            skin: c.skin,
            lastFour: c.last_four === null ? null : c.last_four.trim(),
          },
        ]),
      );
      const visibleCardIds = [...cardMap.keys()];

      const perCardByMonth = new Map<BillingYearMonth, PerCardInvoiceSummary[]>();
      const itemsByMonth = new Map<BillingYearMonth, InvoiceInstallmentItemView[]>();
      for (const ym of monthWindow) {
        perCardByMonth.set(ym, []);
        itemsByMonth.set(ym, []);
      }

      if (visibleCardIds.length > 0) {
        const stmtRes = await pool.query<{
          id: string;
          credit_card_id: string;
          statement_month: string;
          closing_date: string;
          due_date: string;
          status: StatementStatus;
          total_cents: string | number;
          paid_cents: string | number;
        }>(
          `SELECT id, credit_card_id, statement_month,
                  to_char(closing_date, 'YYYY-MM-DD') AS closing_date,
                  to_char(due_date, 'YYYY-MM-DD') AS due_date,
                  status, total_cents, paid_cents
             FROM public.card_statements
            WHERE workspace_id = $1
              AND credit_card_id = ANY($2::uuid[])
              AND statement_month = ANY($3::char(7)[])
            ORDER BY due_date ASC, credit_card_id ASC`,
          [input.workspaceId, visibleCardIds, monthWindow],
        );

        for (const row of stmtRes.rows) {
          const ym = row.statement_month.trim();
          const card = cardMap.get(row.credit_card_id);
          const bucket = perCardByMonth.get(ym);
          if (card === undefined || bucket === undefined) {
            continue;
          }
          const totalCents = parseSafeBigIntCents(row.total_cents, 'total_cents');
          const paidCents = parseSafeBigIntCents(row.paid_cents, 'paid_cents');
          const remainingCents = totalCents - paidCents;
          bucket.push({
            cardId: card.id,
            cardName: card.name,
            skin: card.skin,
            lastFour: card.lastFour,
            statementId: row.id,
            closingDate: row.closing_date,
            dueDate: row.due_date,
            status: row.status,
            totalCents,
            paidCents,
            remainingCents: remainingCents === 0 ? 0 : remainingCents,
          });
        }

        const itemRes = await pool.query<{
          id: string;
          credit_card_id: string;
          installment_plan_id: string;
          description: string;
          purchase_date: string;
          installment_number: number;
          total_installments: number;
          amount_cents: string | number;
          statement_month: string;
          due_date: string;
          status: InstallmentItemStatus;
        }>(
          `SELECT ii.id,
                  ip.credit_card_id,
                  ii.installment_plan_id,
                  ip.description,
                  to_char(ip.purchase_date, 'YYYY-MM-DD') AS purchase_date,
                  ii.installment_number,
                  ip.installment_count AS total_installments,
                  ii.amount_cents,
                  ii.statement_month,
                  to_char(ii.due_date, 'YYYY-MM-DD') AS due_date,
                  ii.status
             FROM public.installment_items ii
             JOIN public.installment_plans ip
               ON ip.id = ii.installment_plan_id
              AND ip.workspace_id = ii.workspace_id
            WHERE ii.workspace_id = $1
              AND ip.credit_card_id = ANY($2::uuid[])
              AND ii.statement_month = ANY($3::char(7)[])
              AND ii.status <> 'CANCELLED'
              AND ip.status <> 'CANCELLED'
            ORDER BY ii.due_date ASC, ip.purchase_date ASC, ii.installment_number ASC, ii.id ASC`,
          [input.workspaceId, visibleCardIds, monthWindow],
        );

        for (const row of itemRes.rows) {
          const ym = row.statement_month.trim();
          const card = cardMap.get(row.credit_card_id);
          const list = itemsByMonth.get(ym);
          if (card === undefined || list === undefined) {
            continue;
          }
          list.push({
            id: row.id,
            cardId: card.id,
            cardName: card.name,
            installmentPlanId: row.installment_plan_id,
            description: row.description,
            purchaseDate: row.purchase_date,
            installmentNumber: Number(row.installment_number),
            totalInstallments: Number(row.total_installments),
            amountCents: parseSafeBigIntCents(row.amount_cents, 'amount_cents'),
            dueDate: row.due_date,
            status: row.status,
          });
        }
      }

      const invoices: MonthlyInvoiceWindowItem[] = monthWindow.map((ym) => {
        const perCard = (perCardByMonth.get(ym) ?? []).sort((a, b) =>
          a.dueDate !== b.dueDate
            ? a.dueDate.localeCompare(b.dueDate)
            : a.cardName !== b.cardName
              ? a.cardName.localeCompare(b.cardName)
              : a.cardId.localeCompare(b.cardId),
        );
        const installmentItems = itemsByMonth.get(ym) ?? [];

        let totalBig = 0n;
        let paidBig = 0n;
        let earliestDueDate: string | null = null;
        for (const c of perCard) {
          totalBig += BigInt(c.totalCents);
          paidBig += BigInt(c.paidCents);
          if (earliestDueDate === null || c.dueDate < earliestDueDate) {
            earliestDueDate = c.dueDate;
          }
        }

        const totalCents = parseSafeBigIntCents(totalBig, 'total_cents');
        const paidCents = parseSafeBigIntCents(paidBig, 'paid_cents');
        const remainingCents = totalCents - paidCents;
        const status = deriveAggregateInvoiceStatus(
          ym,
          currentMonth,
          perCard,
          totalCents,
          paidCents,
        );

        return {
          month: ym,
          status,
          totalCents,
          paidCents,
          remainingCents: remainingCents === 0 ? 0 : remainingCents,
          earliestDueDate,
          perCard,
          installmentItems,
        };
      });

      return {
        workspaceId: input.workspaceId,
        currency,
        cardId: input.cardId ?? null,
        fromMonth,
        monthsCount,
        invoices,
      };
    },

    async getContainmentPlan(input: GetContainmentPlanInput): Promise<ContainmentPlanResponse> {
      const pool = resolvePool();
      const ws = await queryWorkspaceContext(pool, input.workspaceId, input.userId);
      if (ws === null) {
        throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
      }

      const currency = input.currency ?? ws.defaultCurrency;

      const lookupScope = async (vis: Visibility): Promise<ContainmentPlanRecord | null> => {
        const res =
          vis === 'SHARED'
            ? await pool.query<{
                id: string;
                visibility: Visibility;
                global_monthly_ceiling_cents: string | number;
                updated_at: Date | string;
              }>(
                `SELECT id, visibility, global_monthly_ceiling_cents, updated_at
                   FROM public.credit_containment_plans
                  WHERE workspace_id = $1
                    AND currency = $2
                    AND visibility = 'SHARED'`,
                [input.workspaceId, currency],
              )
            : await pool.query<{
                id: string;
                visibility: Visibility;
                global_monthly_ceiling_cents: string | number;
                updated_at: Date | string;
              }>(
                `SELECT id, visibility, global_monthly_ceiling_cents, updated_at
                   FROM public.credit_containment_plans
                  WHERE workspace_id = $1
                    AND owner_user_id = $2
                    AND currency = $3
                    AND visibility = 'PRIVATE'`,
                [input.workspaceId, input.userId, currency],
              );

        const row = res.rows[0];
        if (row === undefined) {
          return null;
        }
        return {
          id: row.id,
          visibility: row.visibility,
          globalMonthlyCeilingCents: parseSafeBigIntCents(
            row.global_monthly_ceiling_cents,
            'global_monthly_ceiling_cents',
          ),
          updatedAt: toIsoTimestamp(row.updated_at),
        };
      };

      let plan: ContainmentPlanRecord | null = null;
      if (input.visibility !== undefined) {
        plan = await lookupScope(input.visibility);
      } else {
        plan = (await lookupScope('PRIVATE')) ?? (await lookupScope('SHARED'));
      }

      if (plan === null) {
        return {
          workspaceId: input.workspaceId,
          currency,
          isConfigured: false,
          plan: null,
          evaluation: null,
        };
      }

      const evaluation = await queryContainmentEvaluation(
        pool,
        input.workspaceId,
        input.userId,
        currency,
        plan.visibility,
        input.month,
        plan.globalMonthlyCeilingCents,
      );

      return {
        workspaceId: input.workspaceId,
        currency,
        isConfigured: true,
        plan,
        evaluation,
      };
    },

    async upsertContainmentPlan(
      input: UpsertContainmentPlanInput,
    ): Promise<ContainmentPlanResponse> {
      return withTransaction(async (client) => {
        const ws = await queryWorkspaceContext(client, input.workspaceId, input.userId);
        if (ws === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }
        if (ws.role === 'VIEWER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'VIEWER members cannot update credit containment plans',
          );
        }

        const currency = input.currency ?? ws.defaultCurrency;
        const visibility: Visibility =
          input.visibility ?? (ws.type === 'FAMILY' ? 'SHARED' : 'PRIVATE');

        if (input.cardCeilings.length > 0) {
          const seenIds = new Set<string>();
          for (const item of input.cardCeilings) {
            if (seenIds.has(item.cardId)) {
              throw new HttpError(
                400,
                'VALIDATION_ERROR',
                `Duplicate card_id "${item.cardId}" in card_ceilings`,
              );
            }
            seenIds.add(item.cardId);
          }

          const sortedCardIds = [...seenIds].sort();
          const lockedCardsRes = await client.query<{
            id: string;
            owner_user_id: string;
            currency: string;
            visibility: Visibility;
            is_archived: boolean;
          }>(
            `SELECT id, owner_user_id, currency, visibility, is_archived
               FROM public.credit_cards
              WHERE workspace_id = $1
                AND id = ANY($2::uuid[])
              ORDER BY id ASC
                FOR UPDATE`,
            [input.workspaceId, sortedCardIds],
          );

          const lockedMap = new Map(lockedCardsRes.rows.map((r) => [r.id, r]));

          for (const item of input.cardCeilings) {
            const card = lockedMap.get(item.cardId);
            if (
              card === undefined ||
              (card.visibility === 'PRIVATE' && card.owner_user_id !== input.userId)
            ) {
              throw new HttpError(404, 'CARD_NOT_FOUND', 'Credit card not found');
            }
            if (card.is_archived) {
              throw new HttpError(
                422,
                'ARCHIVED_ACCOUNT',
                'Cannot set containment ceiling on an archived credit card',
              );
            }
            if (card.currency.trim() !== currency) {
              throw new HttpError(
                422,
                'CURRENCY_MISMATCH',
                'Credit card currency must match containment plan currency',
              );
            }
            if (visibility === 'SHARED' && card.visibility === 'PRIVATE') {
              throw new HttpError(
                422,
                'VISIBILITY_MISMATCH',
                'SHARED containment plan cannot configure a PRIVATE credit card',
              );
            }
          }

          for (const item of input.cardCeilings) {
            await client.query(
              `UPDATE public.credit_cards
                  SET monthly_ceiling_cents = $1,
                      updated_at = now()
                WHERE id = $2
                  AND workspace_id = $3`,
              [item.monthlyCeilingCents, item.cardId, input.workspaceId],
            );
          }
        }

        const planRes =
          visibility === 'SHARED'
            ? await client.query<{
                id: string;
                visibility: Visibility;
                global_monthly_ceiling_cents: string | number;
                updated_at: Date | string;
              }>(
                `INSERT INTO public.credit_containment_plans (
                   workspace_id, owner_user_id, visibility,
                   global_monthly_ceiling_cents, currency, updated_at
                 )
                 VALUES ($1, $2, 'SHARED', $3, $4, now())
                 ON CONFLICT (workspace_id, currency) WHERE visibility = 'SHARED' DO UPDATE
                   SET global_monthly_ceiling_cents = EXCLUDED.global_monthly_ceiling_cents,
                       owner_user_id = EXCLUDED.owner_user_id,
                       updated_at = now()
                 RETURNING id, visibility, global_monthly_ceiling_cents, updated_at`,
                [input.workspaceId, input.userId, input.globalMonthlyCeilingCents, currency],
              )
            : await client.query<{
                id: string;
                visibility: Visibility;
                global_monthly_ceiling_cents: string | number;
                updated_at: Date | string;
              }>(
                `INSERT INTO public.credit_containment_plans (
                   workspace_id, owner_user_id, visibility,
                   global_monthly_ceiling_cents, currency, updated_at
                 )
                 VALUES ($1, $2, 'PRIVATE', $3, $4, now())
                 ON CONFLICT (workspace_id, owner_user_id, currency) WHERE visibility = 'PRIVATE' DO UPDATE
                   SET global_monthly_ceiling_cents = EXCLUDED.global_monthly_ceiling_cents,
                       updated_at = now()
                 RETURNING id, visibility, global_monthly_ceiling_cents, updated_at`,
                [input.workspaceId, input.userId, input.globalMonthlyCeilingCents, currency],
              );

        const row = planRes.rows[0];
        if (row === undefined) {
          throw new HttpError(500, 'INTERNAL_SERVER_ERROR', 'Failed to save containment plan');
        }

        await client.query(
          `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
           VALUES ($1, 'CONTAINMENT_PLAN_UPDATED', $2)`,
          [input.userId, input.ipHash],
        );

        const plan: ContainmentPlanRecord = {
          id: row.id,
          visibility: row.visibility,
          globalMonthlyCeilingCents: parseSafeBigIntCents(
            row.global_monthly_ceiling_cents,
            'global_monthly_ceiling_cents',
          ),
          updatedAt: toIsoTimestamp(row.updated_at),
        };

        const evaluation = await queryContainmentEvaluation(
          client,
          input.workspaceId,
          input.userId,
          currency,
          plan.visibility,
          input.month,
          plan.globalMonthlyCeilingCents,
        );

        return {
          workspaceId: input.workspaceId,
          currency,
          isConfigured: true,
          plan,
          evaluation,
        };
      }, resolvePool());
    },

    async getCreditExitPlan(input: GetCreditExitPlanInput): Promise<CreditExitPlanResponse> {
      const pool = resolvePool();
      const ws = await queryWorkspaceContext(pool, input.workspaceId, input.userId);
      if (ws === null) {
        throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
      }

      const currency = input.currency ?? ws.defaultCurrency;

      const lookupScope = async (vis: Visibility): Promise<CreditExitPlanRecord | null> => {
        const res =
          vis === 'SHARED'
            ? await pool.query<{
                id: string;
                visibility: Visibility;
                monthly_credit_cap_cents: string | number;
                target_months: number;
                start_month: string;
                updated_at: Date | string;
              }>(
                `SELECT id, visibility, monthly_credit_cap_cents, target_months, start_month, updated_at
                   FROM public.credit_exit_plans
                  WHERE workspace_id = $1
                    AND currency = $2
                    AND visibility = 'SHARED'`,
                [input.workspaceId, currency],
              )
            : await pool.query<{
                id: string;
                visibility: Visibility;
                monthly_credit_cap_cents: string | number;
                target_months: number;
                start_month: string;
                updated_at: Date | string;
              }>(
                `SELECT id, visibility, monthly_credit_cap_cents, target_months, start_month, updated_at
                   FROM public.credit_exit_plans
                  WHERE workspace_id = $1
                    AND owner_user_id = $2
                    AND currency = $3
                    AND visibility = 'PRIVATE'`,
                [input.workspaceId, input.userId, currency],
              );

        const row = res.rows[0];
        if (row === undefined) {
          return null;
        }
        return {
          id: row.id,
          visibility: row.visibility,
          monthlyCreditCapCents: parseSafeBigIntCents(
            row.monthly_credit_cap_cents,
            'monthly_credit_cap_cents',
          ),
          targetMonths: Number(row.target_months),
          startMonth: row.start_month.trim(),
          updatedAt: toIsoTimestamp(row.updated_at),
        };
      };

      let plan: CreditExitPlanRecord | null = null;
      if (input.visibility !== undefined) {
        plan = await lookupScope(input.visibility);
      } else {
        plan = (await lookupScope('PRIVATE')) ?? (await lookupScope('SHARED'));
      }

      if (plan === null) {
        return {
          workspaceId: input.workspaceId,
          currency,
          isConfigured: false,
          plan: null,
          evaluation: null,
        };
      }

      const evaluation = await queryExitPlanEvaluation(
        pool,
        input.workspaceId,
        input.userId,
        currency,
        plan.visibility,
        plan,
      );

      return {
        workspaceId: input.workspaceId,
        currency,
        isConfigured: true,
        plan,
        evaluation,
      };
    },

    async upsertCreditExitPlan(
      input: UpsertCreditExitPlanInput,
    ): Promise<CreditExitPlanResponse> {
      return withTransaction(async (client) => {
        const ws = await queryWorkspaceContext(client, input.workspaceId, input.userId);
        if (ws === null) {
          throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
        }
        if (ws.role === 'VIEWER') {
          throw new HttpError(
            403,
            'INSUFFICIENT_ROLE',
            'VIEWER members cannot update credit exit plans',
          );
        }

        const currency = input.currency ?? ws.defaultCurrency;
        const visibility: Visibility =
          input.visibility ?? (ws.type === 'FAMILY' ? 'SHARED' : 'PRIVATE');

        const planRes =
          visibility === 'SHARED'
            ? await client.query<{
                id: string;
                visibility: Visibility;
                monthly_credit_cap_cents: string | number;
                target_months: number;
                start_month: string;
                updated_at: Date | string;
              }>(
                `INSERT INTO public.credit_exit_plans (
                   workspace_id, owner_user_id, visibility,
                   monthly_credit_cap_cents, target_months, start_month, currency, updated_at
                 )
                 VALUES ($1, $2, 'SHARED', $3, $4, $5, $6, now())
                 ON CONFLICT (workspace_id, currency) WHERE visibility = 'SHARED' DO UPDATE
                   SET monthly_credit_cap_cents = EXCLUDED.monthly_credit_cap_cents,
                       target_months = EXCLUDED.target_months,
                       start_month = EXCLUDED.start_month,
                       owner_user_id = EXCLUDED.owner_user_id,
                       updated_at = now()
                 RETURNING id, visibility, monthly_credit_cap_cents, target_months, start_month, updated_at`,
                [
                  input.workspaceId,
                  input.userId,
                  input.monthlyCreditCapCents,
                  input.targetMonths,
                  input.startMonth,
                  currency,
                ],
              )
            : await client.query<{
                id: string;
                visibility: Visibility;
                monthly_credit_cap_cents: string | number;
                target_months: number;
                start_month: string;
                updated_at: Date | string;
              }>(
                `INSERT INTO public.credit_exit_plans (
                   workspace_id, owner_user_id, visibility,
                   monthly_credit_cap_cents, target_months, start_month, currency, updated_at
                 )
                 VALUES ($1, $2, 'PRIVATE', $3, $4, $5, $6, now())
                 ON CONFLICT (workspace_id, owner_user_id, currency) WHERE visibility = 'PRIVATE' DO UPDATE
                   SET monthly_credit_cap_cents = EXCLUDED.monthly_credit_cap_cents,
                       target_months = EXCLUDED.target_months,
                       start_month = EXCLUDED.start_month,
                       updated_at = now()
                 RETURNING id, visibility, monthly_credit_cap_cents, target_months, start_month, updated_at`,
                [
                  input.workspaceId,
                  input.userId,
                  input.monthlyCreditCapCents,
                  input.targetMonths,
                  input.startMonth,
                  currency,
                ],
              );

        const row = planRes.rows[0];
        if (row === undefined) {
          throw new HttpError(500, 'INTERNAL_SERVER_ERROR', 'Failed to save credit exit plan');
        }

        await client.query(
          `INSERT INTO public.security_audit_logs (user_id, action, ip_hash)
           VALUES ($1, 'CREDIT_EXIT_PLAN_UPDATED', $2)`,
          [input.userId, input.ipHash],
        );

        const plan: CreditExitPlanRecord = {
          id: row.id,
          visibility: row.visibility,
          monthlyCreditCapCents: parseSafeBigIntCents(
            row.monthly_credit_cap_cents,
            'monthly_credit_cap_cents',
          ),
          targetMonths: Number(row.target_months),
          startMonth: row.start_month.trim(),
          updatedAt: toIsoTimestamp(row.updated_at),
        };

        const evaluation = await queryExitPlanEvaluation(
          client,
          input.workspaceId,
          input.userId,
          currency,
          plan.visibility,
          plan,
        );

        return {
          workspaceId: input.workspaceId,
          currency,
          isConfigured: true,
          plan,
          evaluation,
        };
      }, resolvePool());
    },
  };
}
