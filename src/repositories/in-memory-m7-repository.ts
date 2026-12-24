import crypto from 'node:crypto';
import type { BillingYearMonth } from '../domain/billing-cycle';
import {
  evaluateContainmentStatus,
  evaluateCreditExitPlan,
  type CardContainmentInput,
} from '../domain/credit-plans';
import { HttpError } from '../http/errors';
import type {
  InMemoryM2InternalState,
  InMemoryWorkspaceState,
} from './in-memory-m2-repository';
import type { SecurityAuditAction } from './m4-types';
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
  type WorkspaceMembership,
} from './types';

export interface InMemoryM7SharedState {
  readonly workspacesById: Map<string, InMemoryWorkspaceState>;
  readonly getActiveMembershipSync: (
    workspaceId: string,
    userId: string,
  ) => WorkspaceMembership | null;
  readonly m2: InMemoryM2InternalState;
  readonly appendAuditLog: (
    userId: string,
    action: SecurityAuditAction,
    ipHash: string | null,
  ) => void;
}

export function createInMemoryM7Repositories(state: InMemoryM7SharedState): Phase3bRepositories {
  // Keyed by `${workspaceId}:${currency}:SHARED` or `${workspaceId}:${ownerUserId}:${currency}:PRIVATE`
  const containmentPlans = new Map<string, ContainmentPlanRecord>();
  const exitPlans = new Map<string, CreditExitPlanRecord>();

  const planScopeKey = (
    workspaceId: string,
    currency: string,
    visibility: Visibility,
    ownerUserId: string,
  ): string =>
    visibility === 'SHARED'
      ? `${workspaceId}:${currency}:SHARED`
      : `${workspaceId}:${ownerUserId}:${currency}:PRIVATE`;

  function resolveWorkspaceOrThrow(workspaceId: string, userId: string) {
    const ws = state.workspacesById.get(workspaceId);
    const membership = state.getActiveMembershipSync(workspaceId, userId);
    if (ws === undefined || membership === null) {
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
    }
    return { ws, membership };
  }

  function evaluateContainmentSync(
    workspaceId: string,
    userId: string,
    currency: string,
    planVisibility: Visibility,
    month: BillingYearMonth,
    globalMonthlyCeilingCents: number,
  ) {
    const eligibleCards = [...state.m2.cardsById.values()]
      .filter((c) => {
        if (c.workspaceId !== workspaceId || c.currency !== currency || c.isArchived) {
          return false;
        }
        if (planVisibility === 'SHARED') {
          return c.visibility === 'SHARED';
        }
        return c.visibility === 'SHARED' || (c.visibility === 'PRIVATE' && c.ownerUserId === userId);
      })
      .sort((a, b) =>
        a.name !== b.name ? a.name.localeCompare(b.name) : a.id.localeCompare(b.id),
      );

    const cardInputs: CardContainmentInput[] = eligibleCards.map((card) => {
      let monthTotalCents = 0;
      for (const stmt of state.m2.statementsById.values()) {
        if (
          stmt.workspaceId === workspaceId &&
          stmt.creditCardId === card.id &&
          stmt.statementMonth === month
        ) {
          monthTotalCents = stmt.totalCents;
          break;
        }
      }
      return {
        cardId: card.id,
        cardName: card.name,
        monthlyCeilingCents: card.monthlyCeilingCents,
        monthTotalCents,
      };
    });

    return evaluateContainmentStatus({
      month,
      globalMonthlyCeilingCents,
      cards: cardInputs,
    });
  }

  function evaluateExitPlanSync(
    workspaceId: string,
    userId: string,
    currency: string,
    planVisibility: Visibility,
    plan: CreditExitPlanRecord,
  ) {
    const eligibleCardIds = new Set<string>();
    for (const c of state.m2.cardsById.values()) {
      if (c.workspaceId !== workspaceId || c.currency !== currency || c.isArchived) {
        continue;
      }
      if (planVisibility === 'SHARED') {
        if (c.visibility === 'SHARED') {
          eligibleCardIds.add(c.id);
        }
      } else if (c.visibility === 'SHARED' || c.ownerUserId === userId) {
        eligibleCardIds.add(c.id);
      }
    }

    const committedBigByMonth = new Map<BillingYearMonth, bigint>();
    for (const stmt of state.m2.statementsById.values()) {
      if (
        stmt.workspaceId !== workspaceId ||
        !eligibleCardIds.has(stmt.creditCardId) ||
        stmt.statementMonth < plan.startMonth
      ) {
        continue;
      }
      const remaining = stmt.totalCents - stmt.paidCents;
      if (remaining > 0) {
        committedBigByMonth.set(
          stmt.statementMonth,
          (committedBigByMonth.get(stmt.statementMonth) ?? 0n) + BigInt(remaining),
        );
      }
    }

    const committedByMonth: Record<BillingYearMonth, number> = {};
    for (const [ym, sumBig] of committedBigByMonth.entries()) {
      committedByMonth[ym] = parseSafeBigIntCents(sumBig, 'remaining_cents');
    }

    return evaluateCreditExitPlan({
      monthlyCreditCapCents: plan.monthlyCreditCapCents,
      targetMonths: plan.targetMonths,
      startMonth: plan.startMonth,
      committedByMonth,
    });
  }

  return {
    async updateCardAppearance(input: UpdateCardAppearanceInput): Promise<CardAppearanceResult> {
      const card = state.m2.cardsById.get(input.cardId);
      if (card === undefined) {
        throw new HttpError(404, 'CARD_NOT_FOUND', 'Credit card not found');
      }
      const membership = state.getActiveMembershipSync(card.workspaceId, input.userId);
      if (
        membership === null ||
        (card.visibility === 'PRIVATE' && card.ownerUserId !== input.userId)
      ) {
        throw new HttpError(404, 'CARD_NOT_FOUND', 'Credit card not found');
      }
      if (membership.role === 'VIEWER') {
        throw new HttpError(
          403,
          'INSUFFICIENT_ROLE',
          'VIEWER members cannot update credit card appearance',
        );
      }

      if (input.skin !== undefined) {
        card.skin = input.skin;
      }
      if (input.lastFour !== undefined) {
        card.lastFour = input.lastFour;
      }
      card.updatedAt = new Date().toISOString();

      state.appendAuditLog(input.userId, 'CARD_APPEARANCE_UPDATED', input.ipHash);

      return {
        id: card.id,
        workspaceId: card.workspaceId,
        skin: card.skin,
        lastFour: card.lastFour,
        monthlyCeilingCents: card.monthlyCeilingCents,
        updatedAt: card.updatedAt,
      };
    },

    async listCardInvoices(input: ListCardInvoicesInput): Promise<CardInvoicesWindowResult> {
      const { ws } = resolveWorkspaceOrThrow(input.workspaceId, input.userId);
      const currency = input.currency ?? ws.defaultCurrency;

      if (input.cardId !== undefined) {
        const card = state.m2.cardsById.get(input.cardId);
        if (
          card === undefined ||
          card.workspaceId !== input.workspaceId ||
          (card.visibility === 'PRIVATE' && card.ownerUserId !== input.userId)
        ) {
          throw new HttpError(404, 'CARD_NOT_FOUND', 'Credit card not found');
        }
      }

      const currentMonth = currentUtcYearMonth();
      const fromMonth = input.month ?? input.fromMonth ?? currentMonth;
      const monthsCount = input.month !== undefined ? 1 : (input.months ?? 6);
      const monthWindow = buildMonthWindow(fromMonth, monthsCount);
      const monthSet = new Set(monthWindow);

      const visibleCards = new Map(
        [...state.m2.cardsById.values()]
          .filter((c) => {
            if (c.workspaceId !== input.workspaceId || c.isArchived || c.currency !== currency) {
              return false;
            }
            if (c.visibility === 'PRIVATE' && c.ownerUserId !== input.userId) {
              return false;
            }
            if (input.cardId !== undefined && c.id !== input.cardId) {
              return false;
            }
            return true;
          })
          .map((c) => [c.id, c]),
      );

      const perCardByMonth = new Map<BillingYearMonth, PerCardInvoiceSummary[]>();
      const itemsByMonth = new Map<BillingYearMonth, InvoiceInstallmentItemView[]>();
      for (const ym of monthWindow) {
        perCardByMonth.set(ym, []);
        itemsByMonth.set(ym, []);
      }

      for (const stmt of state.m2.statementsById.values()) {
        if (stmt.workspaceId !== input.workspaceId || !monthSet.has(stmt.statementMonth)) {
          continue;
        }
        const card = visibleCards.get(stmt.creditCardId);
        const list = perCardByMonth.get(stmt.statementMonth);
        if (card === undefined || list === undefined) {
          continue;
        }
        const remainingCents = stmt.totalCents - stmt.paidCents;
        list.push({
          cardId: card.id,
          cardName: card.name,
          skin: card.skin,
          lastFour: card.lastFour,
          statementId: stmt.id,
          closingDate: stmt.closingDate,
          dueDate: stmt.dueDate,
          status: stmt.status,
          totalCents: stmt.totalCents,
          paidCents: stmt.paidCents,
          remainingCents: remainingCents === 0 ? 0 : remainingCents,
        });
      }

      for (const item of state.m2.itemsById.values()) {
        if (
          item.workspaceId !== input.workspaceId ||
          item.status === 'CANCELLED' ||
          !monthSet.has(item.statementMonth)
        ) {
          continue;
        }
        const plan = state.m2.plansById.get(item.installmentPlanId);
        if (plan === undefined || plan.status === 'CANCELLED') {
          continue;
        }
        const card = visibleCards.get(plan.creditCardId);
        const list = itemsByMonth.get(item.statementMonth);
        if (card === undefined || list === undefined) {
          continue;
        }
        list.push({
          id: item.id,
          cardId: card.id,
          cardName: card.name,
          installmentPlanId: plan.id,
          description: plan.description,
          purchaseDate: plan.purchaseDate,
          installmentNumber: item.installmentNumber,
          totalInstallments: plan.installmentCount,
          amountCents: item.amountCents,
          dueDate: item.dueDate,
          status: item.status,
        });
      }

      const invoices: MonthlyInvoiceWindowItem[] = monthWindow.map((ym) => {
        const perCard = (perCardByMonth.get(ym) ?? []).sort((a, b) =>
          a.dueDate !== b.dueDate
            ? a.dueDate.localeCompare(b.dueDate)
            : a.cardName !== b.cardName
              ? a.cardName.localeCompare(b.cardName)
              : a.cardId.localeCompare(b.cardId),
        );
        const installmentItems = (itemsByMonth.get(ym) ?? []).sort((a, b) =>
          a.dueDate !== b.dueDate
            ? a.dueDate.localeCompare(b.dueDate)
            : a.purchaseDate !== b.purchaseDate
              ? a.purchaseDate.localeCompare(b.purchaseDate)
              : a.installmentNumber !== b.installmentNumber
                ? a.installmentNumber - b.installmentNumber
                : a.id.localeCompare(b.id),
        );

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
      const { ws } = resolveWorkspaceOrThrow(input.workspaceId, input.userId);
      const currency = input.currency ?? ws.defaultCurrency;

      let plan: ContainmentPlanRecord | undefined;
      if (input.visibility !== undefined) {
        plan = containmentPlans.get(
          planScopeKey(input.workspaceId, currency, input.visibility, input.userId),
        );
      } else {
        plan =
          containmentPlans.get(
            planScopeKey(input.workspaceId, currency, 'PRIVATE', input.userId),
          ) ??
          containmentPlans.get(planScopeKey(input.workspaceId, currency, 'SHARED', input.userId));
      }

      if (plan === undefined) {
        return {
          workspaceId: input.workspaceId,
          currency,
          isConfigured: false,
          plan: null,
          evaluation: null,
        };
      }

      const evaluation = evaluateContainmentSync(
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
      const { ws, membership } = resolveWorkspaceOrThrow(input.workspaceId, input.userId);
      if (membership.role === 'VIEWER') {
        throw new HttpError(
          403,
          'INSUFFICIENT_ROLE',
          'VIEWER members cannot update credit containment plans',
        );
      }

      const currency = input.currency ?? ws.defaultCurrency;
      const visibility: Visibility =
        input.visibility ?? (ws.type === 'FAMILY' ? 'SHARED' : 'PRIVATE');

      // Validate ALL card_ceilings BEFORE mutating any card or plan (INV-705 atomic rollback parity)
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

        const card = state.m2.cardsById.get(item.cardId);
        if (
          card === undefined ||
          card.workspaceId !== input.workspaceId ||
          (card.visibility === 'PRIVATE' && card.ownerUserId !== input.userId)
        ) {
          throw new HttpError(404, 'CARD_NOT_FOUND', 'Credit card not found');
        }
        if (card.isArchived) {
          throw new HttpError(
            422,
            'ARCHIVED_ACCOUNT',
            'Cannot set containment ceiling on an archived credit card',
          );
        }
        if (card.currency !== currency) {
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

      const now = new Date().toISOString();
      for (const item of input.cardCeilings) {
        const card = state.m2.cardsById.get(item.cardId)!;
        card.monthlyCeilingCents = item.monthlyCeilingCents;
        card.updatedAt = now;
      }

      const key = planScopeKey(input.workspaceId, currency, visibility, input.userId);
      const existing = containmentPlans.get(key);
      const plan: ContainmentPlanRecord = {
        id: existing?.id ?? crypto.randomUUID(),
        visibility,
        globalMonthlyCeilingCents: input.globalMonthlyCeilingCents,
        updatedAt: now,
      };
      containmentPlans.set(key, plan);

      state.appendAuditLog(input.userId, 'CONTAINMENT_PLAN_UPDATED', input.ipHash);

      const evaluation = evaluateContainmentSync(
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

    async getCreditExitPlan(input: GetCreditExitPlanInput): Promise<CreditExitPlanResponse> {
      const { ws } = resolveWorkspaceOrThrow(input.workspaceId, input.userId);
      const currency = input.currency ?? ws.defaultCurrency;

      let plan: CreditExitPlanRecord | undefined;
      if (input.visibility !== undefined) {
        plan = exitPlans.get(
          planScopeKey(input.workspaceId, currency, input.visibility, input.userId),
        );
      } else {
        plan =
          exitPlans.get(planScopeKey(input.workspaceId, currency, 'PRIVATE', input.userId)) ??
          exitPlans.get(planScopeKey(input.workspaceId, currency, 'SHARED', input.userId));
      }

      if (plan === undefined) {
        return {
          workspaceId: input.workspaceId,
          currency,
          isConfigured: false,
          plan: null,
          evaluation: null,
        };
      }

      const evaluation = evaluateExitPlanSync(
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
      const { ws, membership } = resolveWorkspaceOrThrow(input.workspaceId, input.userId);
      if (membership.role === 'VIEWER') {
        throw new HttpError(
          403,
          'INSUFFICIENT_ROLE',
          'VIEWER members cannot update credit exit plans',
        );
      }

      const currency = input.currency ?? ws.defaultCurrency;
      const visibility: Visibility =
        input.visibility ?? (ws.type === 'FAMILY' ? 'SHARED' : 'PRIVATE');

      const now = new Date().toISOString();
      const key = planScopeKey(input.workspaceId, currency, visibility, input.userId);
      const existing = exitPlans.get(key);
      const plan: CreditExitPlanRecord = {
        id: existing?.id ?? crypto.randomUUID(),
        visibility,
        monthlyCreditCapCents: input.monthlyCreditCapCents,
        targetMonths: input.targetMonths,
        startMonth: input.startMonth,
        updatedAt: now,
      };
      exitPlans.set(key, plan);

      state.appendAuditLog(input.userId, 'CREDIT_EXIT_PLAN_UPDATED', input.ipHash);

      const evaluation = evaluateExitPlanSync(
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
  };
}
