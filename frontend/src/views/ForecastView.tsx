import {
  AlertTriangle,
  CalendarRange,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CreditCard,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { api } from '../api/client';
import type {
  CashflowForecastResponse,
  ForecastMonth,
  RecurringCashflowItem,
  RecurringDirection,
  Visibility,
} from '../api/types';
import { Badge, VisibilityBadge } from '../components/Badge';
import { ConfirmDeleteModal } from '../components/ConfirmDeleteModal';
import { MoneyAmount } from '../components/MoneyAmount';
import { MoneyInput } from '../components/MoneyInput';
import type { AppTab } from '../components/TabNav';
import { useAuth } from '../context/AuthContext';
import { usePrivacy } from '../context/PrivacyContext';
import { useI18n } from '../i18n/I18nContext';
import { CashFlowSankeyCard } from './reconciliation/CashFlowSankeyCard';

type HorizonMonths = 6 | 9 | 12;

export function ForecastView({
  onNavigate,
}: {
  onNavigate?: (tab: AppTab) => void;
} = {}) {
  const { activeWorkspace, canWrite } = useAuth();
  const { isPrivacyMasked } = usePrivacy();
  const { t, formatMonthLabel, formatApiError } = useI18n();

  const [horizon, setHorizon] = useState<HorizonMonths>(6);
  const [forecast, setForecast] = useState<CashflowForecastResponse | null>(null);
  const [recurringItems, setRecurringItems] = useState<RecurringCashflowItem[]>([]);
  const [recurringTotals, setRecurringTotals] = useState({
    monthly_income_cents: 0,
    monthly_fixed_expenses_cents: 0,
  });

  // Optional what-if overrides
  const [showWhatIf, setShowWhatIf] = useState(false);
  const [overrideIncomeEnabled, setOverrideIncomeEnabled] = useState(false);
  const [overrideIncomeCents, setOverrideIncomeCents] = useState(0);
  const [overrideFixedEnabled, setOverrideFixedEnabled] = useState(false);
  const [overrideFixedCents, setOverrideFixedCents] = useState(0);

  // Interactive states
  const [selectedMonth, setSelectedMonth] = useState<string | null>(null);
  const [expandedMonths, setExpandedMonths] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Recurring form state
  const [recName, setRecName] = useState('');
  const [recDirection, setRecDirection] = useState<RecurringDirection>('INCOME');
  const [recAmountCents, setRecAmountCents] = useState(0);
  const [recDayOfMonth, setRecDayOfMonth] = useState(5);
  const [recVisibility, setRecVisibility] = useState<Visibility>('PRIVATE');
  const [savingRecurring, setSavingRecurring] = useState(false);
  const [deleteRecurringTarget, setDeleteRecurringTarget] =
    useState<RecurringCashflowItem | null>(null);
  const [deletingRecurring, setDeletingRecurring] = useState(false);
  const [deleteRecurringError, setDeleteRecurringError] = useState<string | null>(null);
  const [recurringError, setRecurringError] = useState<string | null>(null);

  const loadForecastData = useCallback(async () => {
    if (!activeWorkspace) {
      return;
    }
    setLoading(true);
    setErrorMsg(null);
    try {
      const [forecastRes, recRes] = await Promise.all([
        api.getCashflowForecast({
          workspace_id: activeWorkspace.id,
          months: horizon,
          ...(overrideIncomeEnabled
            ? { expected_monthly_income_cents: overrideIncomeCents }
            : {}),
          ...(overrideFixedEnabled
            ? { expected_monthly_fixed_expenses_cents: overrideFixedCents }
            : {}),
        }),
        api.listRecurringCashflows({ workspace_id: activeWorkspace.id }),
      ]);

      setForecast(forecastRes);
      setRecurringItems(recRes.items);
      setRecurringTotals(recRes.totals);

      setSelectedMonth((prev) =>
        prev && forecastRes.months.some((m) => m.month === prev)
          ? prev
          : forecastRes.months[0]?.month ?? null,
      );
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setLoading(false);
    }
  }, [
    activeWorkspace,
    horizon,
    overrideIncomeEnabled,
    overrideIncomeCents,
    overrideFixedEnabled,
    overrideFixedCents,
    formatApiError,
  ]);

  useEffect(() => {
    void loadForecastData();
  }, [loadForecastData]);

  const currency = forecast?.currency ?? activeWorkspace?.default_currency ?? 'BRL';

  const handleAddRecurring = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeWorkspace) {
      return;
    }
    setRecurringError(null);

    if (!recName.trim()) {
      setRecurringError(t.forecast.errRecurringName);
      return;
    }
    if (recAmountCents <= 0) {
      setRecurringError(t.forecast.errRecurringAmount);
      return;
    }
    if (recDayOfMonth < 1 || recDayOfMonth > 28) {
      setRecurringError(t.forecast.errRecurringDay);
      return;
    }

    setSavingRecurring(true);
    try {
      await api.createRecurringCashflow({
        workspace_id: activeWorkspace.id,
        name: recName.trim(),
        direction: recDirection,
        amount_cents: recAmountCents,
        currency,
        day_of_month: recDayOfMonth,
        visibility: recVisibility,
      });
      setRecName('');
      setRecAmountCents(0);
      await loadForecastData();
    } catch (err) {
      setRecurringError(formatApiError(err));
    } finally {
      setSavingRecurring(false);
    }
  };

  const handleConfirmDeleteRecurring = async () => {
    if (!deleteRecurringTarget) {
      return;
    }
    setDeleteRecurringError(null);
    setDeletingRecurring(true);
    try {
      await api.deleteRecurringCashflow(deleteRecurringTarget.id);
      setDeleteRecurringTarget(null);
      await loadForecastData();
    } catch (err) {
      setDeleteRecurringError(formatApiError(err));
    } finally {
      setDeletingRecurring(false);
    }
  };

  const toggleMonthExpand = (month: string) => {
    setExpandedMonths((prev) => ({ ...prev, [month]: !prev[month] }));
  };

  const activeMonthDetail = useMemo(
    () => forecast?.months.find((m) => m.month === selectedMonth) ?? forecast?.months[0] ?? null,
    [forecast, selectedMonth],
  );

  if (!activeWorkspace) {
    return null;
  }

  return (
    <div className="space-y-6">
      {/* Header & Horizon Controls */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="font-display text-2xl font-bold tracking-tight text-[#111317]">
            {t.forecast.title}
          </h1>
          <p className="mt-0.5 text-xs text-[#64748B]">{t.forecast.subtitle}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label={t.forecast.horizonAria}
            className="inline-flex rounded-xl border border-[#E2E8F0] bg-[#F1F5F9] p-0.5"
          >
            {([6, 9, 12] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setHorizon(m)}
                className={`font-num rounded-lg px-3 py-1.5 text-xs font-semibold transition-all ${
                  horizon === m
                    ? 'bg-[#FF5500] text-white shadow-xs'
                    : 'text-[#64748B] hover:text-[#111317]'
                }`}
              >
                {m}M
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => {
              if (!showWhatIf && forecast) {
                if (!overrideIncomeEnabled) {
                  setOverrideIncomeCents(
                    isPrivacyMasked
                      ? 0
                      : forecast.baseline_source.expected_monthly_income_cents,
                  );
                }
                if (!overrideFixedEnabled) {
                  setOverrideFixedCents(
                    isPrivacyMasked
                      ? 0
                      : forecast.baseline_source.expected_monthly_fixed_expenses_cents,
                  );
                }
              }
              setShowWhatIf((prev) => !prev);
            }}
            className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold transition-colors ${
              overrideIncomeEnabled || overrideFixedEnabled
                ? 'border-[#FF5500] bg-[#FFF0E6] text-[#D9480F]'
                : 'border-[#E2E8F0] bg-white text-[#475569] hover:bg-[#F9FAFC] hover:text-[#111317]'
            }`}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            <span>{t.forecast.whatIfButton}</span>
          </button>

          <button
            type="button"
            onClick={() => void loadForecastData()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[#E2E8F0] bg-white px-3 py-2 text-xs font-medium text-[#475569] hover:bg-[#F9FAFC] hover:text-[#111317] disabled:opacity-60"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin text-[#FF5500]' : ''}`} />
            <span>{t.common.refresh}</span>
          </button>
        </div>
      </div>

      {/* Collapsible What-If Override Panel */}
      {showWhatIf ? (
        <div className="qg-card rounded-2xl border-[#FFD8BF] bg-[#FFF0E6]/35 p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-xs font-semibold text-[#D9480F]">{t.forecast.whatIfTitle}</h2>
              <p className="text-[11px] text-[#64748B]">{t.forecast.whatIfSubtitle}</p>
            </div>
            {overrideIncomeEnabled || overrideFixedEnabled ? (
              <button
                type="button"
                onClick={() => {
                  setOverrideIncomeEnabled(false);
                  setOverrideFixedEnabled(false);
                }}
                className="rounded-lg border border-[#E2E8F0] bg-white px-2.5 py-1 text-[11px] font-semibold text-[#475569] hover:bg-[#F9FAFC]"
              >
                {t.forecast.resetBaseline}
              </button>
            ) : null}
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="rounded-xl border border-[#E2E8F0] bg-white p-3.5">
              <label className="mb-2 flex items-center gap-2 text-xs font-medium text-[#111317]">
                <input
                  type="checkbox"
                  checked={overrideIncomeEnabled}
                  onChange={(e) => {
                    const enabled = e.target.checked;
                    if (enabled && isPrivacyMasked) {
                      setOverrideIncomeCents(0);
                    }
                    setOverrideIncomeEnabled(enabled);
                  }}
                  className="h-4 w-4 accent-[#FF5500]"
                />
                <span>{t.forecast.overrideIncomeLabel}</span>
              </label>
              <MoneyInput
                id="whatif-income"
                label={t.forecast.simulatedIncomeLabel}
                valueCents={overrideIncomeCents}
                onChangeCents={(v) => {
                  setOverrideIncomeCents(v);
                  if (!overrideIncomeEnabled) setOverrideIncomeEnabled(true);
                }}
                currency={currency}
                disabled={!overrideIncomeEnabled}
                masked={isPrivacyMasked && !overrideIncomeEnabled}
              />
            </div>

            <div className="rounded-xl border border-[#E2E8F0] bg-white p-3.5">
              <label className="mb-2 flex items-center gap-2 text-xs font-medium text-[#111317]">
                <input
                  type="checkbox"
                  checked={overrideFixedEnabled}
                  onChange={(e) => {
                    const enabled = e.target.checked;
                    if (enabled && isPrivacyMasked) {
                      setOverrideFixedCents(0);
                    }
                    setOverrideFixedEnabled(enabled);
                  }}
                  className="h-4 w-4 accent-[#FF5500]"
                />
                <span>{t.forecast.overrideFixedLabel}</span>
              </label>
              <MoneyInput
                id="whatif-fixed"
                label={t.forecast.simulatedFixedLabel}
                valueCents={overrideFixedCents}
                onChangeCents={(v) => {
                  setOverrideFixedCents(v);
                  if (!overrideFixedEnabled) setOverrideFixedEnabled(true);
                }}
                currency={currency}
                disabled={!overrideFixedEnabled}
                masked={isPrivacyMasked && !overrideFixedEnabled}
              />
            </div>
          </div>
        </div>
      ) : null}

      {errorMsg ? (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-red-200 bg-[#FEF2F2] px-4 py-3 text-xs text-[#DC2626]"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      ) : null}

      {/* Summary KPI Row */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="qg-card rounded-2xl p-4">
          <span className="text-xs font-medium text-[#64748B]">{t.forecast.startingBalance}</span>
          <div className="font-display mt-2 text-xl font-bold text-[#111317]">
            <MoneyAmount
              cents={forecast?.starting_liquid_balance_cents ?? 0}
              currency={currency}
              colorize={(forecast?.starting_liquid_balance_cents ?? 0) < 0}
            />
          </div>
          <p className="mt-1 text-[11px] text-[#64748B]">{t.forecast.startingBalanceHint}</p>
        </div>

        <div className="qg-card rounded-2xl p-4">
          <span className="text-xs font-medium text-[#64748B]">
            {t.forecast.committedCards(horizon)}
          </span>
          <div className="font-display mt-2 text-xl font-bold text-[#D9480F]">
            <MoneyAmount
              cents={forecast?.summary.total_committed_card_cents ?? 0}
              currency={currency}
            />
          </div>
          <p className="mt-1 text-[11px] text-[#64748B]">{t.forecast.committedCardsHint}</p>
        </div>

        <div className="qg-card rounded-2xl p-4">
          <span className="text-xs font-medium text-[#64748B]">
            {t.forecast.minProjectedBalance}
          </span>
          <div className="font-display mt-2 text-xl font-bold text-[#111317]">
            <MoneyAmount
              cents={forecast?.summary.min_projected_balance_cents ?? 0}
              currency={currency}
              colorize={(forecast?.summary.min_projected_balance_cents ?? 0) < 0}
            />
          </div>
          <p className="mt-1 text-[11px] text-[#64748B]">{t.forecast.minProjectedHint}</p>
        </div>

        <div className="qg-card rounded-2xl p-4">
          <span className="text-xs font-medium text-[#64748B]">{t.forecast.statusTitle}</span>
          <div className="mt-2">
            {forecast && forecast.summary.deficit_months_count > 0 ? (
              <Badge tone="danger" className="px-2.5 py-1 text-xs font-semibold">
                <AlertTriangle className="h-3.5 w-3.5" />
                {t.forecast.deficitAlertBadge(
                  forecast.summary.first_deficit_month
                    ? formatMonthLabel(forecast.summary.first_deficit_month)
                    : '',
                )}
              </Badge>
            ) : (
              <Badge tone="orange" className="px-2.5 py-1 text-xs font-semibold">
                <CheckCircle2 className="h-3.5 w-3.5" />
                {t.forecast.healthyBadge}
              </Badge>
            )}
          </div>
          <p className="mt-1.5 text-[11px] text-[#64748B]">
            {forecast && forecast.summary.deficit_months_count > 0
              ? t.forecast.deficitMonthsNote(forecast.summary.deficit_months_count)
              : t.forecast.noDeficitNote}
          </p>
        </div>
      </div>

      {/* Main Split: Chart + Table (8 cols) | Recurring Side Panel (4 cols) */}
      <div className="grid gap-6 xl:grid-cols-12">
        <div className="space-y-6 xl:col-span-8">
          {/* Pure SVG/CSS Zero-Green Orange & Graphite Chart */}
          <section className="qg-card rounded-2xl p-5">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="font-display text-sm font-semibold text-[#111317]">
                  {t.forecast.chartTitle(horizon)}
                </h2>
                <p className="text-xs text-[#64748B]">{t.forecast.chartSubtitle}</p>
              </div>
              {activeMonthDetail ? (
                <div className="font-num flex flex-wrap items-center gap-3 rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] px-3 py-1.5 text-[11px]">
                  <span className="font-semibold text-[#111317]">
                    {formatMonthLabel(activeMonthDetail.month)}
                  </span>
                  <span className="text-[#64748B]">
                    {t.forecast.chartNetLabel}{' '}
                    <MoneyAmount
                      cents={activeMonthDetail.net_cashflow_cents}
                      currency={currency}
                      showSign
                      colorize
                      className="font-semibold"
                    />
                  </span>
                  <span className="text-[#64748B]">
                    {t.forecast.chartEndingLabel}{' '}
                    <MoneyAmount
                      cents={activeMonthDetail.projected_ending_balance_cents}
                      currency={currency}
                      colorize={activeMonthDetail.is_deficit}
                      className="font-semibold text-[#111317]"
                    />
                  </span>
                </div>
              ) : null}
            </div>

            {forecast && forecast.months.length > 0 ? (
              <ForecastSvgChart
                months={forecast.months}
                currency={currency}
                selectedMonth={selectedMonth}
                onSelectMonth={setSelectedMonth}
                masked={isPrivacyMasked}
              />
            ) : (
              <div className="qg-well flex h-56 items-center justify-center rounded-xl text-xs text-[#64748B]">
                {loading ? t.forecast.chartLoading : t.forecast.chartEmpty}
              </div>
            )}
          </section>

          {/* Detailed Monthly Projection Table */}
          <section className="qg-card rounded-2xl p-5">
            <div className="mb-4 flex items-center gap-2.5">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#FFF0E6] text-[#FF5500]">
                <CalendarRange className="h-4 w-4" />
              </div>
              <div>
                <h2 className="font-display text-sm font-semibold text-[#111317]">
                  {t.forecast.tableTitle}
                </h2>
                <p className="text-xs text-[#64748B]">{t.forecast.tableSubtitle}</p>
              </div>
            </div>

            {forecast && forecast.months.length > 0 ? (
              <div className="overflow-x-auto rounded-xl border border-[#E2E8F0] bg-white">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-[#E2E8F0] bg-[#F9FAFC] text-[11px] font-semibold text-[#64748B]">
                      <th className="px-3.5 py-2.5">{t.forecast.colMonth}</th>
                      <th className="px-3.5 py-2.5 text-right">{t.forecast.colIncome}</th>
                      <th className="px-3.5 py-2.5 text-right">{t.forecast.colFixed}</th>
                      <th className="px-3.5 py-2.5 text-right">{t.forecast.colCards}</th>
                      <th className="px-3.5 py-2.5 text-right">{t.forecast.colNetFlow}</th>
                      <th className="px-3.5 py-2.5 text-right">{t.forecast.colEnding}</th>
                      <th className="px-3.5 py-2.5 text-right">{t.forecast.colStatus}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F1F5F9]">
                    {forecast.months.map((m) => {
                      const hasCards = m.card_breakdown.length > 0;
                      const isExpanded = Boolean(expandedMonths[m.month]);
                      return (
                        <ForecastMonthTableRow
                          key={m.month}
                          month={m}
                          currency={currency}
                          hasCards={hasCards}
                          isExpanded={isExpanded}
                          onToggle={() => {
                            setSelectedMonth(m.month);
                            if (hasCards) {
                              toggleMonthExpand(m.month);
                            }
                          }}
                        />
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="qg-well flex h-36 items-center justify-center rounded-xl text-xs text-[#64748B]">
                {t.forecast.chartEmpty}
              </div>
            )}
          </section>
        </div>

        {/* Side Panel: Recurring Income & Fixed Bills */}
        <aside className="qg-card flex flex-col rounded-2xl p-5 xl:col-span-4">
          <div className="mb-4">
            <h2 className="font-display text-sm font-semibold text-[#111317]">
              {t.forecast.recurringTitle}
            </h2>
            <p className="mt-0.5 text-xs text-[#64748B]">{t.forecast.recurringSubtitle}</p>
          </div>

          {/* Totals Summary */}
          <div className="qg-well mb-4 grid grid-cols-2 gap-3 rounded-xl p-3.5 text-xs">
            <div>
              <div className="flex items-center gap-1 text-[11px] font-medium text-[#D9480F]">
                <TrendingUp className="h-3.5 w-3.5" />
                <span>{t.forecast.monthlyIncome}</span>
              </div>
              <div className="mt-1 font-semibold text-[#111317]">
                <MoneyAmount cents={recurringTotals.monthly_income_cents} currency={currency} />
              </div>
            </div>
            <div>
              <div className="flex items-center gap-1 text-[11px] font-medium text-[#64748B]">
                <TrendingDown className="h-3.5 w-3.5" />
                <span>{t.forecast.fixedBills}</span>
              </div>
              <div className="mt-1 font-semibold text-[#111317]">
                <MoneyAmount
                  cents={recurringTotals.monthly_fixed_expenses_cents}
                  currency={currency}
                />
              </div>
            </div>
          </div>

          {/* Active Items List */}
          <div className="mb-5 space-y-2">
            {recurringItems.length === 0 ? (
              <div className="qg-well rounded-xl px-3.5 py-6 text-center text-xs text-[#64748B]">
                {t.forecast.noRecurringYet}
              </div>
            ) : (
              recurringItems.map((item) => (
                <div
                  key={item.id}
                  className="qg-well flex items-center justify-between gap-2 rounded-xl px-3 py-2.5"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          item.direction === 'INCOME' ? 'bg-[#FF5500]' : 'bg-[#64748B]'
                        }`}
                      />
                      <p className="truncate text-xs font-medium text-[#111317]">{item.name}</p>
                    </div>
                    <div className="mt-1 flex items-center gap-1.5">
                      <span className="font-num text-[10px] text-[#64748B]">
                        {t.forecast.dayOfMonthShort(item.day_of_month)}
                      </span>
                      <VisibilityBadge visibility={item.visibility} />
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <MoneyAmount
                      cents={item.direction === 'INCOME' ? item.amount_cents : -item.amount_cents}
                      currency={item.currency}
                      showSign
                      colorize
                      className="text-xs font-semibold"
                    />
                    {canWrite ? (
                      <button
                        type="button"
                        onClick={() => {
                          setDeleteRecurringError(null);
                          setDeleteRecurringTarget(item);
                        }}
                        aria-label={t.forecast.removeRecurringAria(item.name)}
                        className="rounded-lg p-1 text-[#94A3B8] transition-colors hover:bg-[#FEF2F2] hover:text-[#DC2626]"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    ) : null}
                  </div>
                </div>
              ))
            )}
          </div>

          {/* Add Recurring Item Form */}
          <div className="mt-auto border-t border-[#E2E8F0] pt-4">
            <h3 className="mb-3 text-xs font-semibold text-[#111317]">
              {t.forecast.addRecurringTitle}
            </h3>

            {recurringError ? (
              <div
                role="alert"
                className="mb-3 rounded-xl border border-red-200 bg-[#FEF2F2] px-3 py-2 text-xs text-[#DC2626]"
              >
                {recurringError}
              </div>
            ) : null}

            <form onSubmit={(e) => void handleAddRecurring(e)} className="space-y-3">
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={!canWrite}
                  onClick={() => setRecDirection('INCOME')}
                  className={`rounded-xl border py-1.5 text-xs font-semibold transition-colors ${
                    recDirection === 'INCOME'
                      ? 'border-[#FF5500] bg-[#FFF0E6] text-[#D9480F]'
                      : 'border-[#E2E8F0] bg-white text-[#64748B] hover:text-[#111317]'
                  }`}
                >
                  {t.forecast.incomeBtn}
                </button>
                <button
                  type="button"
                  disabled={!canWrite}
                  onClick={() => setRecDirection('EXPENSE')}
                  className={`rounded-xl border py-1.5 text-xs font-semibold transition-colors ${
                    recDirection === 'EXPENSE'
                      ? 'border-[#111317] bg-[#F1F5F9] text-[#111317]'
                      : 'border-[#E2E8F0] bg-white text-[#64748B] hover:text-[#111317]'
                  }`}
                >
                  {t.forecast.fixedBillBtn}
                </button>
              </div>

              <div>
                <label
                  htmlFor="rec-name"
                  className="mb-1 block text-xs font-medium text-[#475569]"
                >
                  {t.forecast.nameLabel}
                </label>
                <input
                  id="rec-name"
                  type="text"
                  required
                  disabled={!canWrite}
                  maxLength={100}
                  value={recName}
                  onChange={(e) => setRecName(e.target.value)}
                  placeholder={
                    recDirection === 'INCOME'
                      ? t.forecast.incomePlaceholder
                      : t.forecast.fixedPlaceholder
                  }
                  className="qg-input w-full rounded-xl px-3 py-2 text-xs placeholder:text-[#94A3B8] disabled:opacity-50"
                />
              </div>

              <MoneyInput
                id="rec-amount"
                label={t.forecast.monthlyAmountLabel}
                valueCents={recAmountCents}
                onChangeCents={setRecAmountCents}
                currency={currency}
                required
                disabled={!canWrite}
              />

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="rec-day"
                    className="mb-1 block text-xs font-medium text-[#475569]"
                  >
                    {t.forecast.dayRangeLabel}
                  </label>
                  <input
                    id="rec-day"
                    type="number"
                    min={1}
                    max={28}
                    required
                    disabled={!canWrite}
                    value={recDayOfMonth}
                    onChange={(e) =>
                      setRecDayOfMonth(
                        Math.max(1, Math.min(28, Number.parseInt(e.target.value, 10) || 1)),
                      )
                    }
                    className="qg-input font-num w-full rounded-xl px-3 py-2 text-xs disabled:opacity-50"
                  />
                </div>

                <div>
                  <label
                    htmlFor="rec-visibility"
                    className="mb-1 block text-xs font-medium text-[#475569]"
                  >
                    {t.forecast.visibilityLabel}
                  </label>
                  <select
                    id="rec-visibility"
                    disabled={!canWrite}
                    value={recVisibility}
                    onChange={(e) => setRecVisibility(e.target.value as Visibility)}
                    className="qg-input w-full rounded-xl px-3 py-2 text-xs disabled:opacity-50"
                  >
                    <option value="PRIVATE">{t.enums.visibility.PRIVATE}</option>
                    <option value="SHARED">{t.enums.visibility.SHARED}</option>
                  </select>
                </div>
              </div>

              <button
                type="submit"
                disabled={!canWrite || savingRecurring}
                className="flex w-full items-center justify-center gap-1.5 rounded-xl bg-[#FF5500] px-3 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-[#E64D00] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>
                  {savingRecurring ? t.forecast.savingRecurringCta : t.forecast.saveRecurringCta}
                </span>
              </button>
            </form>
          </div>
        </aside>
      </div>

      {/* Phase 6B: Interactive Cash-Flow Sankey (%-Only Privacy & Ledger Drill-Down) */}
      <CashFlowSankeyCard
        workspaceId={activeWorkspace.id}
        onNavigate={onNavigate}
      />

      <ConfirmDeleteModal
        isOpen={Boolean(deleteRecurringTarget)}
        onClose={() => {
          setDeleteRecurringTarget(null);
          setDeleteRecurringError(null);
        }}
        onConfirm={handleConfirmDeleteRecurring}
        title={t.confirmDelete.recurringTitle}
        itemSummary={
          deleteRecurringTarget ? (
            <div className="flex items-center justify-between gap-2">
              <span className="truncate">{deleteRecurringTarget.name}</span>
              <MoneyAmount
                cents={
                  deleteRecurringTarget.direction === 'INCOME'
                    ? deleteRecurringTarget.amount_cents
                    : -deleteRecurringTarget.amount_cents
                }
                currency={deleteRecurringTarget.currency}
                showSign
                className="shrink-0 text-[#64748B]"
              />
            </div>
          ) : null
        }
        impactWarning={t.confirmDelete.recurringImpact}
        errorMessage={deleteRecurringError}
        isBusy={deletingRecurring}
      />
    </div>
  );
}

function ForecastSvgChart({
  months,
  currency,
  selectedMonth,
  onSelectMonth,
  masked,
}: {
  months: ForecastMonth[];
  currency: string;
  selectedMonth: string | null;
  onSelectMonth: (month: string) => void;
  masked: boolean;
}) {
  const { t, formatCurrency, formatMonthLabel } = useI18n();

  const width = 760;
  const height = 240;
  const padTop = 20;
  const padBottom = 34;
  const padLeft = 18;
  const padRight = 18;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const { maxVal, minVal } = useMemo(() => {
    let maxV = 100;
    let minV = 0;
    for (const m of months) {
      const totalOutflow = m.fixed_expenses_cents + m.card_statements_due_cents;
      if (m.expected_income_cents > maxV) maxV = m.expected_income_cents;
      if (totalOutflow > maxV) maxV = totalOutflow;
      if (m.projected_ending_balance_cents > maxV) maxV = m.projected_ending_balance_cents;
      if (m.projected_ending_balance_cents < minV) minV = m.projected_ending_balance_cents;
    }
    return { maxVal: maxV * 1.1, minVal: minV < 0 ? minV * 1.15 : 0 };
  }, [months]);

  const span = Math.max(1, maxVal - minVal);
  const toY = (val: number) => padTop + ((maxVal - val) / span) * plotH;
  const zeroY = toY(0);
  const colW = plotW / Math.max(1, months.length);
  const barW = Math.min(20, Math.max(8, colW * 0.24));

  const linePoints = months
    .map((m, idx) => {
      const cx = padLeft + idx * colW + colW / 2;
      const cy = toY(m.projected_ending_balance_cents);
      return `${cx.toFixed(1)},${cy.toFixed(1)}`;
    })
    .join(' ');

  return (
    <div className="qg-well rounded-xl p-3">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-60 w-full select-none"
        role="img"
        aria-label={t.forecast.chartAria}
      >
        {/* Subtle horizontal gridlines */}
        {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
          const y = padTop + frac * plotH;
          return (
            <line
              key={frac}
              x1={padLeft}
              x2={width - padRight}
              y1={y}
              y2={y}
              stroke="var(--border-subtle)"
              strokeDasharray="3 3"
            />
          );
        })}

        {/* Zero baseline */}
        <line
          x1={padLeft}
          x2={width - padRight}
          y1={zeroY}
          y2={zeroY}
          stroke="var(--border-strong)"
          strokeWidth={1.2}
        />

        {months.map((m, idx) => {
          const colX = padLeft + idx * colW;
          const cx = colX + colW / 2;
          const isSelected = m.month === selectedMonth;

          const incomeH = Math.max(0, zeroY - toY(m.expected_income_cents));
          const fixedH = Math.max(0, zeroY - toY(m.fixed_expenses_cents));
          const cardH = Math.max(
            0,
            toY(m.fixed_expenses_cents) -
              toY(m.fixed_expenses_cents + m.card_statements_due_cents),
          );

          const incomeX = cx - barW - 2;
          const outflowX = cx + 2;
          const shortMonth = formatMonthLabel(m.month, true);

          return (
            <g
              key={m.month}
              className="cursor-pointer"
              onClick={() => onSelectMonth(m.month)}
              onMouseEnter={() => onSelectMonth(m.month)}
            >
              {/* Column hover / deficit backdrop */}
              <rect
                x={colX + 2}
                y={padTop}
                width={Math.max(4, colW - 4)}
                height={plotH}
                rx={8}
                fill={
                  m.is_deficit
                    ? 'rgba(220,38,38,0.08)'
                    : isSelected
                      ? 'rgba(255,85,0,0.07)'
                      : 'transparent'
                }
              />

              {/* Expected Income bar (#FF5500) */}
              {incomeH > 0 ? (
                <rect
                  x={incomeX}
                  y={zeroY - incomeH}
                  width={barW}
                  height={incomeH}
                  rx={3}
                  fill="#FF5500"
                />
              ) : null}

              {/* Fixed Bills base (#94A3B8) */}
              {fixedH > 0 ? (
                <rect
                  x={outflowX}
                  y={zeroY - fixedH}
                  width={barW}
                  height={fixedH}
                  rx={cardH > 0 ? 0 : 3}
                  fill="#94A3B8"
                />
              ) : null}

              {/* Card Bills stacked segment (#FF8533 / #DC2626 on deficit) */}
              {cardH > 0 ? (
                <rect
                  x={outflowX}
                  y={zeroY - fixedH - cardH}
                  width={barW}
                  height={cardH}
                  rx={3}
                  fill={m.is_deficit ? '#DC2626' : '#FF8533'}
                />
              ) : null}

              {/* X-axis Month Label */}
              <text
                x={cx}
                y={height - 12}
                textAnchor="middle"
                fill={isSelected ? 'var(--text-primary)' : 'var(--text-secondary)'}
                fontSize={10}
                fontWeight={isSelected ? 700 : 500}
              >
                {shortMonth}
              </text>

              <title>
                {`${formatMonthLabel(m.month)} — ${t.forecast.colIncome}: ${formatCurrency(m.expected_income_cents, currency, { masked })} | ${t.forecast.colFixed}: ${formatCurrency(m.fixed_expenses_cents, currency, { masked })} | ${t.forecast.colCards}: ${formatCurrency(m.card_statements_due_cents, currency, { masked })} | ${t.forecast.colEnding}: ${formatCurrency(m.projected_ending_balance_cents, currency, { masked })}`}
              </title>
            </g>
          );
        })}

        {/* Projected Ending Balance Line */}
        {months.length > 1 ? (
          <polyline
            fill="none"
            stroke="var(--text-primary)"
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
            points={linePoints}
          />
        ) : null}

        {/* Ending Balance Nodes */}
        {months.map((m, idx) => {
          const cx = padLeft + idx * colW + colW / 2;
          const cy = toY(m.projected_ending_balance_cents);
          const isSelected = m.month === selectedMonth;
          return (
            <circle
              key={`pt-${m.month}`}
              cx={cx}
              cy={cy}
              r={isSelected ? 5 : 3.5}
              fill={m.is_deficit ? '#DC2626' : '#FF6214'}
              stroke="var(--bg-surface)"
              strokeWidth={1.8}
            />
          );
        })}
      </svg>

      {/* Legend (Zero Green!) */}
      <div className="mt-2 flex flex-wrap items-center gap-4 border-t border-[#E2E8F0] pt-2.5 text-[11px] text-[#64748B]">
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-xs bg-[#FF5500]" />
          {t.forecast.legendIncome}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-xs bg-[#94A3B8]" />
          {t.forecast.legendFixed}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-xs bg-[#FF8533]" />
          {t.forecast.legendCardBills}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-0.5 w-4 rounded-full bg-[var(--text-primary)]" />
          {t.forecast.legendEndingBalance}
        </span>
      </div>
    </div>
  );
}

function ForecastMonthTableRow({
  month,
  currency,
  hasCards,
  isExpanded,
  onToggle,
}: {
  month: ForecastMonth;
  currency: string;
  hasCards: boolean;
  isExpanded: boolean;
  onToggle: () => void;
}) {
  const { t, formatDate, formatMonthLabel } = useI18n();

  return (
    <>
      <tr
        onClick={onToggle}
        className={`transition-colors ${hasCards ? 'cursor-pointer' : ''} ${
          month.is_deficit ? 'bg-[#FEF2F2]/60 hover:bg-[#FEF2F2]' : 'hover:bg-[#F9FAFC]'
        }`}
      >
        <td className="whitespace-nowrap px-3.5 py-3">
          <div className="flex items-center gap-1.5">
            {hasCards ? (
              isExpanded ? (
                <ChevronDown className="h-3.5 w-3.5 text-[#94A3B8]" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 text-[#94A3B8]" />
              )
            ) : (
              <span className="inline-block w-3.5" />
            )}
            <span className="font-medium text-[#111317]">{formatMonthLabel(month.month)}</span>
          </div>
        </td>
        <td className="whitespace-nowrap px-3.5 py-3 text-right font-medium text-[#D9480F]">
          <MoneyAmount cents={month.expected_income_cents} currency={currency} />
        </td>
        <td className="whitespace-nowrap px-3.5 py-3 text-right text-[#475569]">
          <MoneyAmount cents={month.fixed_expenses_cents} currency={currency} />
        </td>
        <td className="whitespace-nowrap px-3.5 py-3 text-right font-medium text-[#111317]">
          <MoneyAmount cents={month.card_statements_due_cents} currency={currency} />
        </td>
        <td className="whitespace-nowrap px-3.5 py-3 text-right font-medium">
          <MoneyAmount cents={month.net_cashflow_cents} currency={currency} showSign colorize />
        </td>
        <td className="whitespace-nowrap px-3.5 py-3 text-right font-semibold text-[#111317]">
          <MoneyAmount
            cents={month.projected_ending_balance_cents}
            currency={currency}
            colorize={month.is_deficit}
          />
        </td>
        <td className="whitespace-nowrap px-3.5 py-3 text-right">
          {month.is_deficit ? (
            <Badge tone="danger">{t.forecast.statusDeficit}</Badge>
          ) : (
            <Badge tone="orange">{t.forecast.statusHealthy}</Badge>
          )}
        </td>
      </tr>

      {isExpanded && hasCards ? (
        <tr className="bg-[#F9FAFC]">
          <td colSpan={7} className="px-6 py-3">
            <p className="mb-2 text-[11px] font-semibold text-[#64748B]">
              {t.forecast.committedForMonth(formatMonthLabel(month.month))}
            </p>
            <div className="grid gap-2 sm:grid-cols-2">
              {month.card_breakdown.map((card) => (
                <div
                  key={card.statement_id}
                  className="flex items-center justify-between gap-2 rounded-xl border border-[#E2E8F0] bg-white px-3 py-2 text-[11px]"
                >
                  <div className="flex items-center gap-2">
                    <CreditCard className="h-3.5 w-3.5 text-[#FF5500]" />
                    <div>
                      <p className="font-semibold text-[#111317]">{card.card_name}</p>
                      <p className="font-num text-[#64748B]">
                        {t.cards.dueOn(formatDate(card.due_date))} ·{' '}
                        {t.forecast.installmentsCount(card.installment_count)}
                      </p>
                    </div>
                  </div>
                  <MoneyAmount
                    cents={card.amount_cents}
                    currency={currency}
                    className="font-semibold text-[#D9480F]"
                  />
                </div>
              ))}
            </div>
          </td>
        </tr>
      ) : null}
    </>
  );
}
