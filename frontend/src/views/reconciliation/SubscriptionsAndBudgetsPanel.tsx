import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Pencil,
  PieChart,
  Plus,
  Repeat,
  TrendingUp,
  X,
} from 'lucide-react';
import { useRef, useState, type FormEvent } from 'react';
import type {
  CategoryBudgetItem,
  ListCategoryBudgetsResponse,
  ListSubscriptionsResponse,
  SubscriptionItem,
  UpdateSubscriptionRequest,
  UpsertCategoryBudgetRequest,
  Visibility,
  WorkspaceType,
} from '../../api/types';
import { Badge, VisibilityBadge } from '../../components/Badge';
import { MoneyAmount } from '../../components/MoneyAmount';
import { MoneyInput } from '../../components/MoneyInput';
import { usePrivacy } from '../../context/PrivacyContext';
import { useI18n } from '../../i18n/I18nContext';
import { getCategoryLabel, LEDGER_CATEGORIES } from '../../lib/categories';
import {
  shiftYearMonth,
  subscriptionStatusTone,
  useModalFocusTrap,
} from './helpers';

const CUSTOM_BUDGET_CATEGORY = '__CUSTOM__';

export interface SubscriptionsAndBudgetsPanelProps {
  workspaceId: string;
  workspaceType: WorkspaceType;
  currency: string;
  canWrite: boolean;
  // Subscriptions
  subscriptionsData: ListSubscriptionsResponse | null;
  annualizeSubscriptions: boolean;
  onToggleAnnualize: (annual: boolean) => void;
  includeIgnoredSubscriptions: boolean;
  onToggleIncludeIgnored: (next: boolean) => void;
  onUpdateSubscription: (
    subscriptionId: string,
    payload: UpdateSubscriptionRequest,
    displayName: string,
  ) => Promise<void>;
  // Budgets
  budgetsData: ListCategoryBudgetsResponse | null;
  budgetMonth: string;
  onChangeBudgetMonth: (month: string) => void;
  onUpsertBudget: (payload: UpsertCategoryBudgetRequest) => Promise<void>;
}

export function SubscriptionsAndBudgetsPanel({
  workspaceId,
  workspaceType,
  currency,
  canWrite,
  subscriptionsData,
  annualizeSubscriptions,
  onToggleAnnualize,
  includeIgnoredSubscriptions,
  onToggleIncludeIgnored,
  onUpdateSubscription,
  budgetsData,
  budgetMonth,
  onChangeBudgetMonth,
  onUpsertBudget,
}: SubscriptionsAndBudgetsPanelProps) {
  const { isPrivacyMasked } = usePrivacy();
  const {
    locale,
    t,
    formatCurrency,
    formatDate,
    formatMonthLabel,
    formatPercentFromBps,
  } = useI18n();

  const [subBusyId, setSubBusyId] = useState<string | null>(null);
  const [budgetModalOpen, setBudgetModalOpen] = useState(false);
  const [editingBudget, setEditingBudget] = useState<CategoryBudgetItem | null>(null);

  const subscriptions = subscriptionsData?.subscriptions ?? [];
  const budgets = budgetsData?.budgets ?? [];

  const handleSubStatus = async (
    sub: SubscriptionItem,
    status: 'CONFIRMED' | 'IGNORED' | 'CANCELLED',
  ) => {
    if (!canWrite || subBusyId) return;
    setSubBusyId(sub.id);
    try {
      await onUpdateSubscription(sub.id, { status }, sub.display_name);
    } finally {
      setSubBusyId(null);
    }
  };

  const openCreateBudget = () => {
    setEditingBudget(null);
    setBudgetModalOpen(true);
  };

  const openEditBudget = (budget: CategoryBudgetItem) => {
    setEditingBudget(budget);
    setBudgetModalOpen(true);
  };

  const displayedTotalSubCents = annualizeSubscriptions
    ? subscriptionsData?.annual_total_cents ?? 0
    : subscriptionsData?.monthly_total_cents ?? 0;

  return (
    <div className="space-y-6">
      {/* ==================================================================== */}
      {/* 4A. SUBSCRIPTIONS RADAR                                              */}
      {/* ==================================================================== */}
      <section id="intelligence-subscriptions" className="qg-card rounded-2xl p-6">
        <div className="mb-5 flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#FFF0E6] text-[#FF5500]">
                <Repeat className="h-4 w-4" />
              </div>
              <h2 className="font-display text-base font-semibold text-[#111317]">
                {t.intelligence.subscriptionsTitle}
              </h2>
              {subscriptionsData && subscriptionsData.price_hikes_count > 0 ? (
                <Badge tone="danger">
                  <TrendingUp className="h-3 w-3" />
                  <span>
                    {t.intelligence.kpiPriceHikesPill(subscriptionsData.price_hikes_count)}
                  </span>
                </Badge>
              ) : null}
            </div>
            <p className="mt-1.5 text-xs text-[#64748B]">
              {t.intelligence.subscriptionsSubtitle}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {/* Monthly / Annual Cost Toggle */}
            <div className="inline-flex items-center rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] p-1">
              <button
                type="button"
                aria-pressed={!annualizeSubscriptions}
                onClick={() => onToggleAnnualize(false)}
                className={`rounded-lg px-3 py-1 text-xs font-semibold transition-colors ${
                  !annualizeSubscriptions
                    ? 'bg-[#FF5500] text-white shadow-xs'
                    : 'text-[#64748B] hover:text-[#111317]'
                }`}
              >
                {t.intelligence.toggleMonthly}
              </button>
              <button
                type="button"
                aria-pressed={annualizeSubscriptions}
                onClick={() => onToggleAnnualize(true)}
                className={`rounded-lg px-3 py-1 text-xs font-semibold transition-colors ${
                  annualizeSubscriptions
                    ? 'bg-[#FF5500] text-white shadow-xs'
                    : 'text-[#64748B] hover:text-[#111317]'
                }`}
              >
                {t.intelligence.toggleAnnual}
              </button>
            </div>

            <div className="qg-well rounded-xl px-3.5 py-1.5 text-right">
              <p className="text-[10px] font-medium text-[#64748B]">
                {annualizeSubscriptions
                  ? t.intelligence.kpiSubscriptionsAnnualSub
                  : t.intelligence.kpiSubscriptionsMonthlySub}
              </p>
              <MoneyAmount
                cents={displayedTotalSubCents}
                currency={currency}
                className="font-display text-sm font-bold text-[#111317]"
              />
            </div>
          </div>
        </div>

        <div className="mb-4 flex items-center justify-end">
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-[#475569] select-none">
            <input
              type="checkbox"
              checked={includeIgnoredSubscriptions}
              onChange={(e) => onToggleIncludeIgnored(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-[#CBD5E1] accent-[#FF5500]"
            />
            <span>{t.intelligence.subscriptionsShowIgnored}</span>
          </label>
        </div>

        {subscriptions.length === 0 ? (
          <div className="qg-well flex flex-col items-center justify-center rounded-xl px-6 py-10 text-center">
            <Repeat className="mb-2.5 h-6 w-6 text-[#94A3B8]" />
            <h3 className="font-display text-sm font-semibold text-[#111317]">
              {t.intelligence.subscriptionsEmptyTitle}
            </h3>
            <p className="mt-1 max-w-md text-xs leading-relaxed text-[#64748B]">
              {t.intelligence.subscriptionsEmptyBody}
            </p>
          </div>
        ) : (
          <div className="divide-y divide-[#F1F5F9] rounded-xl border border-[#E2E8F0] bg-white">
            {subscriptions.map((sub) => {
              const hasPriceHike = sub.price_delta_cents > 0;
              const priceDeltaText = hasPriceHike
                ? formatCurrency(sub.price_delta_cents, sub.currency, {
                    masked: isPrivacyMasked,
                    showSign: true,
                  })
                : null;
              const costCents = annualizeSubscriptions
                ? sub.annualized_cost_cents
                : sub.expected_amount_cents;
              const isBusy = subBusyId === sub.id;

              return (
                <div
                  key={sub.id}
                  className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5"
                >
                  <div className="flex min-w-0 flex-1 items-start gap-3">
                    {/* [R] Recurring Monogram Badge */}
                    <span
                      aria-hidden="true"
                      className="mt-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[#FFD8BF] bg-[#FFF0E6] font-display text-xs font-bold text-[#D9480F]"
                    >
                      [{t.intelligence.subscriptionsBadgeShort}]
                    </span>

                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-sm font-semibold text-[#111317]">
                          {sub.display_name}
                        </span>
                        <Badge tone="neutral">{getCategoryLabel(sub.category, locale)}</Badge>
                        <Badge tone="warm">
                          {t.intelligence.subscriptionCadence[sub.cadence]}
                        </Badge>
                        <Badge tone={subscriptionStatusTone(sub.status)}>
                          {t.intelligence.subscriptionStatus[sub.status]}
                        </Badge>
                        {priceDeltaText ? (
                          <Badge tone="danger" className="font-num">
                            <TrendingUp className="h-3 w-3" />
                            <span>{t.intelligence.subscriptionPriceHikeBadge(priceDeltaText)}</span>
                          </Badge>
                        ) : null}
                      </div>

                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[#64748B]">
                        <span className="inline-flex items-center gap-1">
                          <CalendarClock className="h-3 w-3 text-[#94A3B8]" />
                          <span className="font-num">
                            {t.intelligence.subscriptionNextDue(formatDate(sub.next_expected_date))}
                          </span>
                        </span>
                        <span>·</span>
                        <span className="font-num">
                          {t.intelligence.subscriptionExpectedDay(sub.expected_day_of_month)}
                        </span>
                        <span>·</span>
                        <span className="font-num">
                          {t.intelligence.subscriptionLastSeen(formatDate(sub.last_seen_date))}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-end gap-3">
                    <div className="text-right">
                      <div className="font-display text-sm font-bold text-[#111317]">
                        <MoneyAmount cents={costCents} currency={sub.currency} />
                      </div>
                      <p className="text-[10px] text-[#64748B]">
                        /
                        {annualizeSubscriptions
                          ? t.intelligence.subscriptionAnnualLabel
                          : t.intelligence.subscriptionPerCycleLabel}
                      </p>
                    </div>

                    {canWrite ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {sub.status !== 'CONFIRMED' ? (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleSubStatus(sub, 'CONFIRMED')}
                            className="inline-flex items-center gap-1 rounded-lg bg-[#FF5500] px-2.5 py-1.5 text-[11px] font-semibold text-white transition-colors hover:bg-[#E64D00] disabled:opacity-50"
                          >
                            <CheckCircle2 className="h-3 w-3" />
                            <span>{t.intelligence.subscriptionConfirmCta}</span>
                          </button>
                        ) : null}
                        {sub.status !== 'IGNORED' ? (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleSubStatus(sub, 'IGNORED')}
                            className="rounded-lg border border-[#E2E8F0] bg-white px-2.5 py-1.5 text-[11px] font-semibold text-[#475569] transition-colors hover:bg-[#F1F5F9] disabled:opacity-50"
                          >
                            {t.intelligence.subscriptionIgnoreCta}
                          </button>
                        ) : null}
                        {sub.status !== 'CANCELLED' ? (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleSubStatus(sub, 'CANCELLED')}
                            className="rounded-lg border border-red-200 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-[#DC2626] transition-colors hover:bg-[#FEF2F2] disabled:opacity-50"
                          >
                            {t.intelligence.subscriptionCancelCta}
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* ==================================================================== */}
      {/* 4B. PER-CATEGORY ROLLOVER BUDGETS                                    */}
      {/* ==================================================================== */}
      <section id="intelligence-budgets" className="qg-card rounded-2xl p-6">
        <div className="mb-5 flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#FFF0E6] text-[#FF5500]">
                <PieChart className="h-4 w-4" />
              </div>
              <h2 className="font-display text-base font-semibold text-[#111317]">
                {t.intelligence.budgetsTitle}
              </h2>
            </div>
            <p className="mt-1.5 text-xs text-[#64748B]">{t.intelligence.budgetsSubtitle}</p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {/* Month Navigator */}
            <div className="inline-flex items-center gap-1 rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] px-1.5 py-1">
              <button
                type="button"
                aria-label={t.intelligence.budgetsPrevMonthAria}
                onClick={() => onChangeBudgetMonth(shiftYearMonth(budgetMonth, -1))}
                className="rounded-lg p-1 text-[#64748B] transition-colors hover:bg-white hover:text-[#111317]"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <span className="font-num min-w-[82px] text-center text-xs font-semibold text-[#111317]">
                {formatMonthLabel(budgetMonth)}
              </span>
              <button
                type="button"
                aria-label={t.intelligence.budgetsNextMonthAria}
                onClick={() => onChangeBudgetMonth(shiftYearMonth(budgetMonth, 1))}
                className="rounded-lg p-1 text-[#64748B] transition-colors hover:bg-white hover:text-[#111317]"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>

            {canWrite ? (
              <button
                type="button"
                onClick={openCreateBudget}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#E64D00]"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{t.intelligence.budgetsNewCta}</span>
              </button>
            ) : null}
          </div>
        </div>

        {/* Totals Strip */}
        {budgetsData && budgets.length > 0 ? (
          <div className="mb-5 grid gap-3 sm:grid-cols-2">
            <div className="qg-well flex items-center justify-between rounded-xl px-4 py-3">
              <span className="text-xs font-medium text-[#64748B]">
                {t.intelligence.budgetsTotalSpentLabel}
              </span>
              <MoneyAmount
                cents={budgetsData.total_spent_cents}
                currency={currency}
                className="font-display text-base font-bold text-[#111317]"
              />
            </div>
            <div className="qg-well flex items-center justify-between rounded-xl px-4 py-3">
              <span className="text-xs font-medium text-[#64748B]">
                {t.intelligence.budgetsTotalLimitLabel}
              </span>
              <MoneyAmount
                cents={budgetsData.total_effective_limit_cents}
                currency={currency}
                className="font-display text-base font-bold text-[#111317]"
              />
            </div>
          </div>
        ) : null}

        {budgets.length === 0 ? (
          <div className="qg-well flex flex-col items-center justify-center rounded-xl px-6 py-10 text-center">
            <PieChart className="mb-2.5 h-6 w-6 text-[#94A3B8]" />
            <h3 className="font-display text-sm font-semibold text-[#111317]">
              {t.intelligence.budgetsEmptyTitle}
            </h3>
            <p className="mt-1 max-w-md text-xs leading-relaxed text-[#64748B]">
              {t.intelligence.budgetsEmptyBody}
            </p>
            {canWrite ? (
              <button
                type="button"
                onClick={openCreateBudget}
                className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white hover:bg-[#E64D00]"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{t.intelligence.budgetsNewCta}</span>
              </button>
            ) : null}
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {budgets.map((budget) => {
              const utilPct = Math.min(100, Math.max(0, budget.utilization_bps / 100));
              const isNear = !budget.is_over_budget && budget.utilization_bps >= 8_000;
              const barColorClass = budget.is_over_budget
                ? 'bg-[#DC2626]'
                : isNear
                  ? 'bg-amber-500'
                  : 'bg-[#FF5500]';
              const carryoverText =
                budget.rollover_carryover_cents > 0
                  ? formatCurrency(budget.rollover_carryover_cents, budget.currency, {
                      masked: isPrivacyMasked,
                    })
                  : null;
              const capText =
                budget.rollover_enabled && budget.rollover_cap_cents !== null
                  ? formatCurrency(budget.rollover_cap_cents, budget.currency, {
                      masked: isPrivacyMasked,
                    })
                  : null;

              return (
                <div
                  key={budget.id}
                  className={`rounded-xl border p-4 transition-colors ${
                    budget.is_over_budget
                      ? 'border-red-200 bg-[#FEF2F2]'
                      : 'border-[#E2E8F0] bg-white'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <h3 className="truncate text-sm font-semibold text-[#111317]">
                          {getCategoryLabel(budget.category, locale)}
                        </h3>
                        <VisibilityBadge visibility={budget.visibility} />
                        {budget.is_over_budget ? (
                          <Badge tone="danger">{t.intelligence.budgetOverLimitBadge}</Badge>
                        ) : null}
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        {carryoverText ? (
                          <Badge tone="orange" className="font-num">
                            {t.intelligence.budgetRolloverBadge(carryoverText)}
                          </Badge>
                        ) : budget.rollover_enabled ? (
                          <Badge tone="warm">{t.intelligence.budgetRolloverEnabledTag}</Badge>
                        ) : null}

                        {capText ? (
                          <span className="font-num text-[11px] text-[#64748B]">
                            {t.intelligence.budgetRolloverCapInline(capText)}
                          </span>
                        ) : null}
                      </div>
                    </div>

                    {canWrite ? (
                      <button
                        type="button"
                        onClick={() => openEditBudget(budget)}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[#E2E8F0] bg-white px-2.5 py-1 text-[11px] font-semibold text-[#475569] transition-colors hover:border-[#FFD8BF] hover:bg-[#FFF0E6] hover:text-[#D9480F]"
                      >
                        <Pencil className="h-3 w-3" />
                        <span>{t.intelligence.budgetsEditCta}</span>
                      </button>
                    ) : null}
                  </div>

                  {/* Utilization Bar (#FF5500 -> Amber -> #DC2626, ZERO green) */}
                  <div className="mt-4 space-y-1.5">
                    <div className="flex items-baseline justify-between gap-2 text-xs">
                      <span className="font-semibold text-[#111317]">
                        <MoneyAmount cents={budget.spent_cents} currency={budget.currency} />
                        <span className="font-normal text-[#64748B]">
                          {' / '}
                          <MoneyAmount
                            cents={budget.effective_limit_cents}
                            currency={budget.currency}
                          />
                        </span>
                      </span>
                      <span
                        className={`font-num text-xs font-bold ${
                          budget.is_over_budget
                            ? 'text-[#DC2626]'
                            : isNear
                              ? 'text-amber-800'
                              : 'text-[#D9480F]'
                        }`}
                      >
                        {formatPercentFromBps(budget.utilization_bps, {
                          trimTrailingZeros: true,
                        })}
                      </span>
                    </div>

                    <div className="h-2 w-full overflow-hidden rounded-full bg-[#F1F5F9]">
                      <div
                        className={`h-full rounded-full transition-all ${barColorClass}`}
                        style={{ width: `${utilPct}%` }}
                      />
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[11px] text-[#64748B]">
                      <span>
                        {t.intelligence.budgetMonthlyBaseLabel}:{' '}
                        <MoneyAmount
                          cents={budget.monthly_limit_cents}
                          currency={budget.currency}
                          className="font-medium text-[#475569]"
                        />
                      </span>

                      {budget.is_over_budget ? (
                        <span className="font-semibold text-[#DC2626]">
                          {t.intelligence.budgetOverrunLabel}:{' '}
                          <MoneyAmount
                            cents={Math.abs(budget.remaining_cents)}
                            currency={budget.currency}
                          />
                        </span>
                      ) : (
                        <span>
                          {t.intelligence.budgetRemainingLabel}:{' '}
                          <MoneyAmount
                            cents={budget.remaining_cents}
                            currency={budget.currency}
                            className="font-semibold text-[#111317]"
                          />
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Budget Create/Edit Modal */}
      <CategoryBudgetModal
        key={
          editingBudget
            ? `edit-budget-${editingBudget.id}`
            : `create-budget-${budgetModalOpen ? 'open' : 'closed'}`
        }
        isOpen={budgetModalOpen}
        editingBudget={editingBudget}
        workspaceId={workspaceId}
        workspaceType={workspaceType}
        currency={currency}
        defaultMonth={budgetMonth}
        onClose={() => setBudgetModalOpen(false)}
        onSave={onUpsertBudget}
      />
    </div>
  );
}

interface CategoryBudgetModalProps {
  isOpen: boolean;
  editingBudget: CategoryBudgetItem | null;
  workspaceId: string;
  workspaceType: WorkspaceType;
  currency: string;
  defaultMonth: string;
  onClose: () => void;
  onSave: (payload: UpsertCategoryBudgetRequest) => Promise<void>;
}

function CategoryBudgetModal({
  isOpen,
  editingBudget,
  workspaceId,
  workspaceType,
  currency,
  defaultMonth,
  onClose,
  onSave,
}: CategoryBudgetModalProps) {
  const { isPrivacyMasked } = usePrivacy();
  const { locale, t, formatApiError } = useI18n();

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const categorySelectRef = useRef<HTMLSelectElement | null>(null);

  const initialPreset = editingBudget
    ? LEDGER_CATEGORIES.find(
        (c) => c.id.toLowerCase() === editingBudget.category.trim().toLowerCase(),
      )?.id ?? CUSTOM_BUDGET_CATEGORY
    : LEDGER_CATEGORIES[1]?.id ?? 'Alimentação';

  const [categorySelect, setCategorySelect] = useState(initialPreset);
  const [customCategory, setCustomCategory] = useState(
    initialPreset === CUSTOM_BUDGET_CATEGORY ? editingBudget?.category ?? '' : '',
  );
  const [monthlyLimitCents, setMonthlyLimitCents] = useState(
    editingBudget?.monthly_limit_cents ?? 100_000,
  );
  const [rolloverEnabled, setRolloverEnabled] = useState(
    editingBudget?.rollover_enabled ?? true,
  );
  const [rolloverCapCents, setRolloverCapCents] = useState(
    editingBudget?.rollover_cap_cents ?? 0,
  );
  const [effectiveFromMonth, setEffectiveFromMonth] = useState(
    editingBudget?.effective_from_month ?? defaultMonth,
  );
  const [visibility, setVisibility] = useState<Visibility>(
    editingBudget?.visibility ?? (workspaceType === 'FAMILY' ? 'SHARED' : 'PRIVATE'),
  );
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useModalFocusTrap({
    isOpen,
    dialogRef,
    initialFocusRef: categorySelectRef,
    onClose,
    isBusy: saving,
  });

  if (!isOpen) {
    return null;
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const resolvedCategory =
      categorySelect === CUSTOM_BUDGET_CATEGORY ? customCategory.trim() : categorySelect;
    if (!resolvedCategory) {
      setFormError(t.intelligence.errBudgetCategory);
      return;
    }

    const effectiveLimit = isPrivacyMasked
      ? editingBudget?.monthly_limit_cents ?? 0
      : monthlyLimitCents;
    if (effectiveLimit <= 0) {
      setFormError(t.intelligence.errBudgetLimitPositive);
      return;
    }

    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(effectiveFromMonth.trim())) {
      setFormError(t.intelligence.errBudgetMonthFormat);
      return;
    }

    const resolvedCap = !rolloverEnabled
      ? null
      : isPrivacyMasked
        ? editingBudget?.rollover_cap_cents ?? null
        : rolloverCapCents > 0
          ? rolloverCapCents
          : null;

    setSaving(true);
    try {
      await onSave({
        workspace_id: workspaceId,
        visibility: workspaceType === 'FAMILY' ? visibility : 'PRIVATE',
        category: resolvedCategory,
        currency,
        monthly_limit_cents: effectiveLimit,
        rollover_enabled: rolloverEnabled,
        rollover_cap_cents: resolvedCap,
        effective_from_month: effectiveFromMonth.trim(),
        is_active: true,
      });
      onClose();
    } catch (err) {
      setFormError(formatApiError(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#111317]/40 p-4 backdrop-blur-[2px]"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !saving) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="budget-editor-modal-title"
        className="qg-card-elevated qg-modal-enter max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl border border-[#E2E8F0] bg-white"
      >
        <div className="flex items-start justify-between gap-3 border-b border-[#E2E8F0] px-6 py-4">
          <div>
            <h2
              id="budget-editor-modal-title"
              className="font-display text-base font-semibold text-[#111317]"
            >
              {editingBudget
                ? t.intelligence.budgetModalEditTitle
                : t.intelligence.budgetModalCreateTitle}
            </h2>
            <p className="mt-0.5 text-xs text-[#64748B]">{t.intelligence.budgetModalSubtitle}</p>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            aria-label={t.common.closeModalAria}
            className="rounded-lg p-1.5 text-[#64748B] transition-colors hover:bg-[#F1F5F9] hover:text-[#111317] disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4 px-6 py-5">
          {isPrivacyMasked ? (
            <div className="rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] px-3.5 py-2.5 text-xs text-[#9A3412]">
              {t.common.privacyModalNotice}
            </div>
          ) : null}

          {formError ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-red-200 bg-[#FEF2F2] px-3.5 py-2.5 text-xs text-[#DC2626]"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{formError}</span>
            </div>
          ) : null}

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label
                htmlFor="budget-category-select"
                className="mb-1.5 block text-xs font-medium text-[#475569]"
              >
                {t.intelligence.budgetCategoryLabel} <span className="text-[#DC2626]">*</span>
              </label>
              <select
                ref={categorySelectRef}
                id="budget-category-select"
                value={categorySelect}
                onChange={(e) => setCategorySelect(e.target.value)}
                disabled={Boolean(editingBudget)}
                className="qg-input w-full rounded-xl px-3 py-2 text-sm disabled:opacity-65"
              >
                {LEDGER_CATEGORIES.map((cat) => (
                  <option key={cat.id} value={cat.id}>
                    {locale === 'en-US' ? cat.labelEn : cat.labelPt}
                  </option>
                ))}
                <option value={CUSTOM_BUDGET_CATEGORY}>
                  {t.intelligence.budgetCustomCategoryLabel}
                </option>
              </select>
            </div>

            <div>
              <label
                htmlFor="budget-effective-month"
                className="mb-1.5 block text-xs font-medium text-[#475569]"
              >
                {t.intelligence.budgetEffectiveFromLabel}
              </label>
              <input
                id="budget-effective-month"
                type="month"
                value={effectiveFromMonth}
                onChange={(e) => setEffectiveFromMonth(e.target.value)}
                className="qg-input font-num w-full rounded-xl px-3 py-2 text-sm"
              />
            </div>
          </div>

          {categorySelect === CUSTOM_BUDGET_CATEGORY ? (
            <div>
              <label
                htmlFor="budget-custom-category-input"
                className="mb-1.5 block text-xs font-medium text-[#475569]"
              >
                {t.intelligence.budgetCustomCategoryLabel}{' '}
                <span className="text-[#DC2626]">*</span>
              </label>
              <input
                id="budget-custom-category-input"
                type="text"
                maxLength={64}
                disabled={Boolean(editingBudget)}
                value={customCategory}
                onChange={(e) => setCustomCategory(e.target.value)}
                placeholder={t.intelligence.budgetCustomCategoryPlaceholder}
                className="qg-input w-full rounded-xl px-3 py-2 text-sm disabled:opacity-65"
              />
            </div>
          ) : null}

          <MoneyInput
            id="budget-monthly-limit"
            label={t.intelligence.budgetMonthlyLimitLabel}
            valueCents={monthlyLimitCents}
            onChangeCents={setMonthlyLimitCents}
            currency={currency}
            required
            masked={isPrivacyMasked}
          />

          {/* Rollover Switch */}
          <div className="qg-well flex items-start justify-between gap-4 rounded-xl px-4 py-3">
            <div className="space-y-0.5">
              <p className="text-xs font-semibold text-[#111317]">
                {t.intelligence.budgetRolloverToggleLabel}
              </p>
              <p className="text-[11px] leading-relaxed text-[#64748B]">
                {t.intelligence.budgetRolloverToggleHint}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={rolloverEnabled}
              aria-label={t.intelligence.budgetRolloverToggleLabel}
              onClick={() => setRolloverEnabled((prev) => !prev)}
              className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full transition-colors focus:outline-none focus:ring-3 focus:ring-[#FF5500]/25 ${
                rolloverEnabled ? 'bg-[#FF5500]' : 'bg-[#CBD5E1]'
              }`}
            >
              <span
                className={`inline-block h-4 w-4 transform rounded-full bg-white shadow-xs transition-transform ${
                  rolloverEnabled ? 'translate-x-6' : 'translate-x-1'
                }`}
              />
            </button>
          </div>

          {rolloverEnabled ? (
            <MoneyInput
              id="budget-rollover-cap"
              label={t.intelligence.budgetRolloverCapLabel}
              valueCents={rolloverCapCents}
              onChangeCents={setRolloverCapCents}
              currency={currency}
              masked={isPrivacyMasked}
              helperText={t.intelligence.budgetRolloverCapHint}
            />
          ) : null}

          {workspaceType === 'FAMILY' && !editingBudget ? (
            <div>
              <label
                htmlFor="budget-visibility-select"
                className="mb-1.5 block text-xs font-medium text-[#475569]"
              >
                {t.intelligence.budgetVisibilityLabel}
              </label>
              <select
                id="budget-visibility-select"
                value={visibility}
                onChange={(e) => setVisibility(e.target.value as Visibility)}
                className="qg-input w-full rounded-xl px-3 py-2 text-sm"
              >
                <option value="SHARED">{t.enums.visibility.SHARED}</option>
                <option value="PRIVATE">{t.enums.visibility.PRIVATE}</option>
              </select>
            </div>
          ) : null}

          <div className="flex items-center justify-end gap-2 border-t border-[#E2E8F0] pt-4">
            <button
              type="button"
              disabled={saving}
              onClick={onClose}
              className="rounded-xl border border-[#E2E8F0] bg-white px-4 py-2 text-xs font-semibold text-[#475569] transition-colors hover:bg-[#F1F5F9] hover:text-[#111317] disabled:opacity-50"
            >
              {t.common.cancel}
            </button>
            <button
              type="submit"
              disabled={saving}
              className="rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#E64D00] disabled:opacity-50"
            >
              {saving ? t.intelligence.budgetSavingCta : t.intelligence.budgetSaveCta}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
