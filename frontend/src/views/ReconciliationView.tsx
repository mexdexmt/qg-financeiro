import {
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  BellRing,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  RefreshCw,
  Repeat,
  ShieldAlert,
  TrendingUp,
  Wallet,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import type {
  ApplyPaydaySuggestionResponse,
  ApplyTransactionRulesResponse,
  CreateTransactionRuleRequest,
  InternalTransferAction,
  InternalTransferItem,
  ListCategoryBudgetsResponse,
  ListInternalTransfersResponse,
  ListPaydaySuggestionsResponse,
  ListSubscriptionsResponse,
  PaydaySuggestionItem,
  ProactiveAlertItem,
  ReconciliationOverviewResponse,
  TransactionRuleItem,
  UpdateSubscriptionRequest,
  UpdateTransactionRuleRequest,
  UpsertCategoryBudgetRequest,
} from '../api/types';
import { Badge } from '../components/Badge';
import { MoneyAmount } from '../components/MoneyAmount';
import type { AppTab } from '../components/TabNav';
import { useAuth } from '../context/AuthContext';
import { usePrivacy } from '../context/PrivacyContext';
import { useI18n } from '../i18n/I18nContext';
import { getCategoryLabel } from '../lib/categories';
import { getCurrentYearMonth } from '../lib/dates';
import { CashFlowSankeyCard } from './reconciliation/CashFlowSankeyCard';
import {
  alertSeverityTone,
  formatProactiveAlert,
  safeToSpendStatusTone,
} from './reconciliation/helpers';
import {
  PaydaySorterModal,
  PaydaySuggestionBanner,
} from './reconciliation/PaydaySorterModal';
import { ProfitabilityCard } from './reconciliation/ProfitabilityCard';
import { RulesPanel } from './reconciliation/RulesPanel';
import { SubscriptionsAndBudgetsPanel } from './reconciliation/SubscriptionsAndBudgetsPanel';
import { TransfersPanel } from './reconciliation/TransfersPanel';

export function ReconciliationView({
  onNavigate,
}: {
  onNavigate: (tab: AppTab) => void;
}) {
  const { activeWorkspace, canWrite } = useAuth();
  const { isPrivacyMasked } = usePrivacy();
  const {
    locale,
    t,
    formatCurrency,
    formatMonthLabel,
    formatPercentFromBps,
    formatApiError,
  } = useI18n();

  const [periodMonths, setPeriodMonths] = useState<number>(6);
  const [budgetMonth, setBudgetMonth] = useState<string>(getCurrentYearMonth);
  const [includeDismissed, setIncludeDismissed] = useState(false);
  const [includeIgnoredSubs, setIncludeIgnoredSubs] = useState(false);
  const [annualizeSubs, setAnnualizeSubs] = useState(false);
  const [safeExpanded, setSafeExpanded] = useState(false);

  const [overview, setOverview] = useState<ReconciliationOverviewResponse | null>(null);
  const [transfersData, setTransfersData] = useState<ListInternalTransfersResponse | null>(null);
  const [rules, setRules] = useState<TransactionRuleItem[]>([]);
  const [subscriptionsData, setSubscriptionsData] = useState<ListSubscriptionsResponse | null>(
    null,
  );
  const [budgetsData, setBudgetsData] = useState<ListCategoryBudgetsResponse | null>(null);
  const [paydayData, setPaydayData] = useState<ListPaydaySuggestionsResponse | null>(null);
  const [activePaydaySuggestion, setActivePaydaySuggestion] =
    useState<PaydaySuggestionItem | null>(null);
  const [sankeyRefreshTick, setSankeyRefreshTick] = useState(0);

  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!toastMsg) return undefined;
    const timer = window.setTimeout(() => setToastMsg(null), 7_000);
    return () => window.clearTimeout(timer);
  }, [toastMsg]);

  const loadAll = useCallback(async () => {
    if (!activeWorkspace) {
      return;
    }
    setLoading(true);
    setErrorMsg(null);
    try {
      const [overviewRes, transfersRes, rulesRes, subsRes, budgetsRes, paydayRes] =
        await Promise.allSettled([
          api.getReconciliationOverview(activeWorkspace.id, {
            month: budgetMonth,
            months: periodMonths,
          }),
          api.listInternalTransfers(activeWorkspace.id, includeDismissed),
          api.listTransactionRules(activeWorkspace.id),
          api.listSubscriptions(activeWorkspace.id, includeIgnoredSubs),
          api.listCategoryBudgets(activeWorkspace.id, budgetMonth),
          api.listPaydaySuggestions(activeWorkspace.id),
        ]);

      let firstError: unknown = null;

      if (overviewRes.status === 'fulfilled') {
        setOverview(overviewRes.value);
      } else {
        firstError = firstError ?? overviewRes.reason;
      }

      if (transfersRes.status === 'fulfilled') {
        setTransfersData(transfersRes.value);
      } else {
        firstError = firstError ?? transfersRes.reason;
      }

      if (rulesRes.status === 'fulfilled') {
        setRules(rulesRes.value.rules);
      } else {
        firstError = firstError ?? rulesRes.reason;
      }

      if (subsRes.status === 'fulfilled') {
        setSubscriptionsData(subsRes.value);
      } else {
        firstError = firstError ?? subsRes.reason;
      }

      if (budgetsRes.status === 'fulfilled') {
        setBudgetsData(budgetsRes.value);
      } else {
        firstError = firstError ?? budgetsRes.reason;
      }

      if (paydayRes.status === 'fulfilled') {
        setPaydayData(paydayRes.value);
      }

      if (firstError) {
        setErrorMsg(formatApiError(firstError));
      }
      setSankeyRefreshTick((n) => n + 1);
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setLoading(false);
    }
  }, [
    activeWorkspace,
    budgetMonth,
    periodMonths,
    includeDismissed,
    includeIgnoredSubs,
    formatApiError,
  ]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const scrollToSection = (sectionId: string) => {
    const el = document.getElementById(sectionId);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  const handleAlertNavigate = (alert: ProactiveAlertItem) => {
    if (alert.target_tab !== 'intelligence') {
      onNavigate(alert.target_tab);
      return;
    }
    if (alert.type === 'SUBSCRIPTION_PRICE_HIKE') {
      scrollToSection('intelligence-subscriptions');
    } else if (alert.type === 'BUDGET_OVER_LIMIT') {
      scrollToSection('intelligence-budgets');
    } else if (alert.type === 'UNRECONCILED_TRANSFERS') {
      scrollToSection('intelligence-transfers');
    }
  };

  const handleTransferAction = async (
    item: InternalTransferItem,
    action: InternalTransferAction,
  ) => {
    if (!activeWorkspace) return;
    setErrorMsg(null);
    try {
      await api.confirmInternalTransfer({
        workspace_id: activeWorkspace.id,
        outflow_transaction_id: item.outflow_transaction_id,
        inflow_transaction_id: item.inflow_transaction_id,
        action,
      });
      setToastMsg(
        action === 'CONFIRM'
          ? t.intelligence.transferConfirmedToast
          : t.intelligence.transferDismissedToast,
      );
      await loadAll();
    } catch (err) {
      setErrorMsg(formatApiError(err));
    }
  };

  const handleCreateRule = async (payload: CreateTransactionRuleRequest) => {
    const res = await api.createTransactionRule(payload);
    setToastMsg(t.intelligence.ruleCreatedToast(res.rule.name));
    await loadAll();
  };

  const handleUpdateRule = async (
    ruleId: string,
    payload: UpdateTransactionRuleRequest,
  ) => {
    try {
      const res = await api.updateTransactionRule(ruleId, payload);
      setToastMsg(t.intelligence.ruleUpdatedToast(res.rule.name));
      await loadAll();
    } catch (err) {
      setErrorMsg(formatApiError(err));
      throw err;
    }
  };

  const handleDeleteRule = async (ruleId: string) => {
    await api.deleteTransactionRule(ruleId);
    setToastMsg(t.intelligence.ruleDeletedToast);
    await loadAll();
  };

  const handleRunRules = async (params: {
    dry_run: boolean;
    only_uncategorized: boolean;
  }): Promise<ApplyTransactionRulesResponse | null> => {
    if (!activeWorkspace) return null;
    setErrorMsg(null);
    try {
      const res = await api.applyTransactionRules({
        workspace_id: activeWorkspace.id,
        dry_run: params.dry_run,
        only_uncategorized: params.only_uncategorized,
      });
      if (!params.dry_run) {
        setToastMsg(t.intelligence.rulesAppliedToast(res.updated_count, res.matched_count));
        await loadAll();
      }
      return res;
    } catch (err) {
      setErrorMsg(formatApiError(err));
      return null;
    }
  };

  const handleUpdateSubscription = async (
    subscriptionId: string,
    payload: UpdateSubscriptionRequest,
    displayName: string,
  ) => {
    setErrorMsg(null);
    try {
      await api.updateSubscription(subscriptionId, payload);
      setToastMsg(t.intelligence.subscriptionUpdatedToast(displayName));
      await loadAll();
    } catch (err) {
      setErrorMsg(formatApiError(err));
    }
  };

  const handleUpsertBudget = async (payload: UpsertCategoryBudgetRequest) => {
    const res = await api.upsertCategoryBudget(payload);
    setToastMsg(
      t.intelligence.budgetSavedToast(getCategoryLabel(res.budget.category, locale)),
    );
    await loadAll();
  };

  if (!activeWorkspace) {
    return null;
  }

  const currency =
    overview?.safe_to_spend.currency ??
    overview?.profitability.currency ??
    activeWorkspace.default_currency ??
    'BRL';
  const safe = overview?.safe_to_spend ?? null;
  const prof = overview?.profitability ?? null;
  const kpis = overview?.kpis ?? null;
  const alerts = overview?.alerts ?? [];

  const subKpiCents = annualizeSubs
    ? kpis?.active_subscriptions_annual_cents ?? subscriptionsData?.annual_total_cents ?? 0
    : kpis?.active_subscriptions_monthly_cents ?? subscriptionsData?.monthly_total_cents ?? 0;

  const dedupVolumeText = formatCurrency(
    kpis?.deduplicated_volume_cents ?? transfersData?.deduplicated_volume_cents ?? 0,
    currency,
    { masked: isPrivacyMasked },
  );

  return (
    <div className="space-y-6">
      {/* Top Header + Quick Section Jumps */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-3">
            <h1 className="font-display text-2xl font-bold tracking-tight text-[#111317]">
              {t.intelligence.title}
            </h1>
            <button
              type="button"
              onClick={() => void loadAll()}
              disabled={loading}
              aria-label={t.common.refresh}
              title={t.common.refresh}
              className="rounded-lg p-1.5 text-[#64748B] transition-colors hover:bg-white hover:text-[#111317] disabled:opacity-50"
            >
              <RefreshCw
                className={`h-4 w-4 ${loading ? 'animate-spin text-[#FF5500]' : ''}`}
              />
            </button>
          </div>
          <p className="mt-1 max-w-3xl text-xs leading-relaxed text-[#64748B]">
            {t.intelligence.subtitle}
          </p>
        </div>

        {/* Calm Quick-Jump Anchor Pills */}
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              ['intelligence-profitability', t.intelligence.jumpProfitability],
              ['intelligence-sankey', t.intelligence.jumpSankey],
              ['intelligence-transfers', t.intelligence.jumpTransfers],
              ['intelligence-rules', t.intelligence.jumpRules],
              ['intelligence-subscriptions', t.intelligence.jumpSubscriptions],
              ['intelligence-budgets', t.intelligence.jumpBudgets],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => scrollToSection(id)}
              className="rounded-xl border border-[#E2E8F0] bg-white px-3 py-1.5 text-xs font-medium text-[#475569] transition-colors hover:border-[#FFD8BF] hover:bg-[#FFF0E6] hover:text-[#D9480F]"
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Read-only notice for VIEWER */}
      {!canWrite ? (
        <div className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs font-medium text-amber-800">
          <ShieldAlert className="h-4 w-4 shrink-0" />
          <span>{t.intelligence.readOnlyHint}</span>
        </div>
      ) : null}

      {/* Success Toast */}
      {toastMsg ? (
        <div
          role="status"
          className="flex items-center justify-between gap-3 rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] px-4 py-3 text-xs font-medium text-[#9A3412]"
        >
          <div className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-[#D9480F]" />
            <span>{toastMsg}</span>
          </div>
          <button
            type="button"
            onClick={() => setToastMsg(null)}
            aria-label={t.common.closeModalAria}
            className="rounded-lg p-1 opacity-75 hover:opacity-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : null}

      {/* Error Alert */}
      {errorMsg ? (
        <div
          role="alert"
          className="flex items-start justify-between gap-3 rounded-xl border border-red-200 bg-[#FEF2F2] px-4 py-3 text-xs text-[#DC2626]"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            aria-label={t.common.closeModalAria}
            className="rounded-lg p-1 opacity-75 hover:opacity-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : null}

      {/* Phase 6B: Contextual Salary Sorter Banner (renders ONLY when PENDING deposit exists) */}
      {paydayData && paydayData.suggestions.length > 0 ? (
        <PaydaySuggestionBanner
          workspaceId={activeWorkspace.id}
          suggestions={paydayData.suggestions}
          canWrite={canWrite}
          onOpenModal={setActivePaydaySuggestion}
          onDismissed={() => {
            setToastMsg(t.intelligence.paydaySorter.dismissedToast);
            void loadAll();
          }}
          onError={setErrorMsg}
        />
      ) : null}

      {/* Proactive Alerts Strip (only when active alerts exist) */}
      {alerts.length > 0 ? (
        <section className="qg-card rounded-2xl p-4 sm:p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <BellRing className="h-4 w-4 text-[#FF5500]" />
              <h2 className="font-display text-sm font-semibold text-[#111317]">
                {t.intelligence.alertsStripTitle}
              </h2>
              <Badge tone="orange">{t.intelligence.alertsCountBadge(alerts.length)}</Badge>
            </div>
          </div>

          <div className="grid gap-2.5 md:grid-cols-2">
            {alerts.map((alert) => {
              const formatted = formatProactiveAlert(alert, {
                t,
                locale,
                currency,
                isPrivacyMasked,
                formatCurrency,
                formatPercentFromBps,
              });
              return (
                <div
                  key={alert.id}
                  className={`flex items-start justify-between gap-3 rounded-xl border px-3.5 py-3 ${
                    alert.severity === 'HIGH'
                      ? 'border-red-200 bg-[#FEF2F2]'
                      : alert.severity === 'MEDIUM'
                        ? 'border-amber-200 bg-amber-50'
                        : 'border-[#FFD8BF] bg-[#FFF0E6]/50'
                  }`}
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge tone={alertSeverityTone(alert.severity)}>
                        {t.intelligence.alertSeverity[alert.severity]}
                      </Badge>
                      <span className="text-xs font-semibold text-[#111317]">
                        {formatted.title}
                      </span>
                    </div>
                    <p className="text-xs text-[#475569]">{formatted.detail}</p>
                  </div>

                  <button
                    type="button"
                    onClick={() => handleAlertNavigate(alert)}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[#E2E8F0] bg-white px-2.5 py-1.5 text-[11px] font-semibold text-[#D9480F] transition-colors hover:border-[#FFD8BF] hover:bg-[#FFF0E6]"
                  >
                    <span>{formatted.actionLabel}</span>
                    <ArrowRight className="h-3 w-3" />
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {/* ==================================================================== */}
      {/* KPI STRIP (4 EXECUTIVE CARDS)                                        */}
      {/* ==================================================================== */}
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {/* KPI 1: Safe-to-Spend */}
        <div className="qg-card flex flex-col justify-between rounded-2xl p-5">
          <div>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#FFF0E6] text-[#FF5500]">
                  <Wallet className="h-3.5 w-3.5" />
                </div>
                <span className="text-xs font-medium text-[#64748B]">
                  {t.intelligence.kpiSafeToSpendTitle}
                </span>
              </div>
              {safe ? (
                <Badge tone={safeToSpendStatusTone(safe.status)}>
                  {t.intelligence.safeToSpendStatus[safe.status]}
                </Badge>
              ) : null}
            </div>

            {loading && !safe ? (
              <div className="qg-skeleton mt-3 h-7 w-32 rounded-lg" />
            ) : (
              <div className="mt-3 font-display text-2xl font-bold tracking-tight text-[#111317]">
                <MoneyAmount
                  cents={safe?.safe_to_spend_cents ?? 0}
                  currency={currency}
                  colorize={(safe?.safe_to_spend_cents ?? 0) < 0}
                />
              </div>
            )}
          </div>

          {safe ? (
            <button
              type="button"
              aria-expanded={safeExpanded}
              onClick={() => setSafeExpanded((prev) => !prev)}
              className="mt-3 inline-flex items-center gap-1 text-[11px] font-semibold text-[#D9480F] hover:text-[#FF5500]"
            >
              <span>
                {safeExpanded
                  ? t.intelligence.safeToSpendCollapseCta
                  : t.intelligence.safeToSpendExpandCta}
              </span>
              {safeExpanded ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
            </button>
          ) : null}
        </div>

        {/* KPI 2: Real Return vs. CDI / IPCA */}
        <div className="qg-card flex flex-col justify-between rounded-2xl p-5">
          <div>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#FFF0E6] text-[#FF5500]">
                  <TrendingUp className="h-3.5 w-3.5" />
                </div>
                <span className="text-xs font-medium text-[#64748B]">
                  {t.intelligence.kpiRealReturnTitle}
                </span>
              </div>
            </div>

            {loading && !prof ? (
              <div className="qg-skeleton mt-3 h-7 w-28 rounded-lg" />
            ) : (
              <p
                className={`font-num mt-3 font-display text-2xl font-bold tracking-tight ${
                  isPrivacyMasked
                    ? 'text-[#64748B]'
                    : (prof?.real_return_bps ?? 0) < 0
                      ? 'text-[#DC2626]'
                      : 'text-[#111317]'
                }`}
              >
                {isPrivacyMasked
                  ? '•••%'
                  : formatPercentFromBps(prof?.real_return_bps ?? 0, { showSign: true })}
              </p>
            )}
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            {prof && !isPrivacyMasked ? (
              <Badge tone="orange" className="font-num">
                {t.intelligence.kpiPctOfCdiPill(formatPercentFromBps(prof.pct_of_cdi_bps))}
              </Badge>
            ) : null}
            <span className="text-[11px] text-[#64748B]">
              {t.intelligence.kpiPeriodSub(prof?.period_months ?? periodMonths)}
            </span>
          </div>
        </div>

        {/* KPI 3: Subscriptions (Monthly / Annual toggle + Price-hike pill) */}
        <div className="qg-card flex flex-col justify-between rounded-2xl p-5">
          <div>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#FFF0E6] text-[#FF5500]">
                  <Repeat className="h-3.5 w-3.5" />
                </div>
                <span className="text-xs font-medium text-[#64748B]">
                  {t.intelligence.kpiSubscriptionsTitle}
                </span>
              </div>

              <button
                type="button"
                onClick={() => setAnnualizeSubs((prev) => !prev)}
                className="rounded-lg border border-[#E2E8F0] bg-[#F9FAFC] px-2 py-0.5 text-[10px] font-semibold text-[#475569] transition-colors hover:border-[#FFD8BF] hover:bg-[#FFF0E6] hover:text-[#D9480F]"
              >
                {annualizeSubs ? t.intelligence.toggleAnnual : t.intelligence.toggleMonthly}
              </button>
            </div>

            {loading && !kpis && !subscriptionsData ? (
              <div className="qg-skeleton mt-3 h-7 w-32 rounded-lg" />
            ) : (
              <div className="mt-3 font-display text-2xl font-bold tracking-tight text-[#111317]">
                <MoneyAmount cents={subKpiCents} currency={currency} />
              </div>
            )}
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            {(kpis?.price_hikes_count ?? subscriptionsData?.price_hikes_count ?? 0) > 0 ? (
              <Badge tone="danger">
                {t.intelligence.kpiPriceHikesPill(
                  kpis?.price_hikes_count ?? subscriptionsData?.price_hikes_count ?? 0,
                )}
              </Badge>
            ) : (
              <span className="text-[11px] text-[#64748B]">
                {annualizeSubs
                  ? t.intelligence.kpiSubscriptionsAnnualSub
                  : t.intelligence.kpiSubscriptionsMonthlySub}
              </span>
            )}
          </div>
        </div>

        {/* KPI 4: Reconciled Transfers */}
        <div className="qg-card flex flex-col justify-between rounded-2xl p-5">
          <div>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#FFF0E6] text-[#FF5500]">
                  <ArrowLeftRight className="h-3.5 w-3.5" />
                </div>
                <span className="text-xs font-medium text-[#64748B]">
                  {t.intelligence.kpiTransfersTitle}
                </span>
              </div>

              {(kpis?.pending_transfer_suggestions_count ??
                transfersData?.suggested_count ??
                0) > 0 ? (
                <Badge tone="amber" className="font-num">
                  {t.intelligence.kpiPendingSuggestionsPill(
                    kpis?.pending_transfer_suggestions_count ??
                      transfersData?.suggested_count ??
                      0,
                  )}
                </Badge>
              ) : null}
            </div>

            {loading && !kpis && !transfersData ? (
              <div className="qg-skeleton mt-3 h-7 w-24 rounded-lg" />
            ) : (
              <p className="font-num mt-3 font-display text-2xl font-bold tracking-tight text-[#111317]">
                {kpis?.deduplicated_transfers_count ?? transfersData?.confirmed_count ?? 0}
              </p>
            )}
          </div>

          <p className="font-num mt-3 truncate text-[11px] text-[#64748B]">
            {t.intelligence.kpiTransfersVolumeSub(dedupVolumeText)}
          </p>
        </div>
      </div>

      {/* Expandable Safe-to-Spend Formula Breakdown Card */}
      {safe && safeExpanded ? (
        <section className="qg-card rounded-2xl p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-display text-sm font-semibold text-[#111317]">
                {t.intelligence.safeToSpendTitle} · {formatMonthLabel(safe.month)}
              </h2>
              <p className="text-xs text-[#64748B]">
                {t.intelligence.safeToSpendSubtitle(formatMonthLabel(safe.month))}
              </p>
            </div>
            <Badge tone={safeToSpendStatusTone(safe.status)}>
              {t.intelligence.safeToSpendStatus[safe.status]}
            </Badge>
          </div>

          <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-6">
            <div className="qg-well rounded-xl px-3.5 py-2.5">
              <p className="text-[11px] text-[#64748B]">
                {t.intelligence.safeToSpendFormulaLiquid}
              </p>
              <MoneyAmount
                cents={safe.liquid_cash_cents}
                currency={safe.currency}
                className="mt-1 text-sm font-bold text-[#111317]"
              />
            </div>
            <div className="qg-well rounded-xl px-3.5 py-2.5">
              <p className="text-[11px] text-[#64748B]">
                − {t.intelligence.safeToSpendFormulaRecurring}
              </p>
              <MoneyAmount
                cents={safe.pending_recurring_bills_cents}
                currency={safe.currency}
                className="mt-1 text-sm font-semibold text-[#475569]"
              />
            </div>
            <div className="qg-well rounded-xl px-3.5 py-2.5">
              <p className="text-[11px] text-[#64748B]">
                − {t.intelligence.safeToSpendFormulaSubscriptions}
              </p>
              <MoneyAmount
                cents={safe.pending_subscriptions_cents}
                currency={safe.currency}
                className="mt-1 text-sm font-semibold text-[#475569]"
              />
            </div>
            <div className="qg-well rounded-xl px-3.5 py-2.5">
              <p className="text-[11px] text-[#64748B]">
                − {t.intelligence.safeToSpendFormulaCards}
              </p>
              <MoneyAmount
                cents={safe.open_card_statements_cents}
                currency={safe.currency}
                className="mt-1 text-sm font-semibold text-[#475569]"
              />
            </div>
            <div className="qg-well rounded-xl px-3.5 py-2.5">
              <p className="text-[11px] text-[#64748B]">
                − {t.intelligence.safeToSpendFormulaBuckets}
              </p>
              <MoneyAmount
                cents={safe.planned_bucket_contributions_cents}
                currency={safe.currency}
                className="mt-1 text-sm font-semibold text-[#475569]"
              />
            </div>
            <div
              className={`rounded-xl border px-3.5 py-2.5 ${
                safe.safe_to_spend_cents < 0
                  ? 'border-red-200 bg-[#FEF2F2]'
                  : 'border-[#FFD8BF] bg-[#FFF0E6]'
              }`}
            >
              <p
                className={`text-[11px] font-semibold ${
                  safe.safe_to_spend_cents < 0 ? 'text-[#DC2626]' : 'text-[#D9480F]'
                }`}
              >
                = {t.intelligence.safeToSpendFormulaResult}
              </p>
              <MoneyAmount
                cents={safe.safe_to_spend_cents}
                currency={safe.currency}
                colorize={safe.safe_to_spend_cents < 0}
                className="mt-1 text-sm font-bold text-[#111317]"
              />
            </div>
          </div>
        </section>
      ) : null}

      {/* ==================================================================== */}
      {/* 1. CONSOLIDATED REAL PROFITABILITY VS. CDI & IPCA                    */}
      {/* ==================================================================== */}
      <ProfitabilityCard
        profitability={prof}
        periodMonths={periodMonths}
        loading={loading}
        onChangePeriod={setPeriodMonths}
      />

      {/* ==================================================================== */}
      {/* 1B. INTERACTIVE CASH-FLOW SANKEY (%-ONLY PRIVACY & DRILL-DOWN)       */}
      {/* ==================================================================== */}
      <CashFlowSankeyCard
        sectionId="intelligence-sankey"
        workspaceId={activeWorkspace.id}
        onNavigate={onNavigate}
        refreshTrigger={sankeyRefreshTick}
      />

      {/* ==================================================================== */}
      {/* 2. TRANSFER RECONCILIATION (DEDUPLICATION)                           */}
      {/* ==================================================================== */}
      <TransfersPanel
        transfersData={transfersData}
        currency={currency}
        includeDismissed={includeDismissed}
        onToggleIncludeDismissed={setIncludeDismissed}
        canWrite={canWrite}
        onActionTransfer={handleTransferAction}
      />

      {/* ==================================================================== */}
      {/* 3. AUTO-CATEGORIZATION RULES ENGINE                                  */}
      {/* ==================================================================== */}
      <RulesPanel
        workspaceId={activeWorkspace.id}
        workspaceType={activeWorkspace.type}
        currency={currency}
        rules={rules}
        canWrite={canWrite}
        onCreateRule={handleCreateRule}
        onUpdateRule={handleUpdateRule}
        onDeleteRule={handleDeleteRule}
        onRunRules={handleRunRules}
      />

      {/* ==================================================================== */}
      {/* 4. SUBSCRIPTIONS RADAR & PER-CATEGORY ROLLOVER BUDGETS               */}
      {/* ==================================================================== */}
      <SubscriptionsAndBudgetsPanel
        workspaceId={activeWorkspace.id}
        workspaceType={activeWorkspace.type}
        currency={currency}
        canWrite={canWrite}
        subscriptionsData={subscriptionsData}
        annualizeSubscriptions={annualizeSubs}
        onToggleAnnualize={setAnnualizeSubs}
        includeIgnoredSubscriptions={includeIgnoredSubs}
        onToggleIncludeIgnored={setIncludeIgnoredSubs}
        onUpdateSubscription={handleUpdateSubscription}
        budgetsData={budgetsData}
        budgetMonth={budgetMonth}
        onChangeBudgetMonth={setBudgetMonth}
        onUpsertBudget={handleUpsertBudget}
      />

      <PaydaySorterModal
        isOpen={Boolean(activePaydaySuggestion)}
        onClose={() => setActivePaydaySuggestion(null)}
        workspaceId={activeWorkspace.id}
        suggestion={activePaydaySuggestion}
        rule={paydayData?.rule ?? null}
        canWrite={canWrite}
        onApplied={(result: ApplyPaydaySuggestionResponse, item: PaydaySuggestionItem) => {
          const amountText = formatCurrency(item.amount_cents, item.currency, {
            masked: isPrivacyMasked,
          });
          setToastMsg(
            result.replayed
              ? t.intelligence.paydaySorter.appliedReplayToast(amountText)
              : t.intelligence.paydaySorter.appliedToast(amountText),
          );
          void loadAll();
        }}
        onDismissed={() => {
          setToastMsg(t.intelligence.paydaySorter.dismissedToast);
          void loadAll();
        }}
        onNavigateBuckets={() => onNavigate('buckets')}
      />
    </div>
  );
}
