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
import { MoneyAmount } from '../components/MoneyAmount';
import { MoneyInput } from '../components/MoneyInput';
import { useAuth } from '../context/AuthContext';
import { usePrivacy } from '../context/PrivacyContext';
import { formatIsoDateShort, formatYearMonthLabel } from '../lib/dates';
import { formatApiError } from '../lib/errors';
import { formatCents } from '../lib/money';

type HorizonMonths = 6 | 9 | 12;

export function ForecastView() {
  const { activeWorkspace, canWrite } = useAuth();
  const { isPrivacyMasked } = usePrivacy();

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
  const [deletingId, setDeletingId] = useState<string | null>(null);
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
      setRecurringError('Item name is required.');
      return;
    }
    if (recAmountCents <= 0) {
      setRecurringError('Amount must be greater than zero.');
      return;
    }
    if (recDayOfMonth < 1 || recDayOfMonth > 28) {
      setRecurringError('Day of month must be between 1 and 28.');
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

  const handleDeleteRecurring = async (recurringId: string) => {
    setRecurringError(null);
    setDeletingId(recurringId);
    try {
      await api.deleteRecurringCashflow(recurringId);
      await loadForecastData();
    } catch (err) {
      setRecurringError(formatApiError(err));
    } finally {
      setDeletingId(null);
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
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-100">
            Cash-Flow Forecast
          </h1>
          <p className="mt-0.5 text-xs text-slate-400">
            6–12 month liquidity projection combining liquid assets, recurring cash-flows, and
            committed credit card bills.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="Forecast horizon"
            className="inline-flex rounded-lg border border-slate-700/80 bg-[#111827] p-0.5"
          >
            {([6, 9, 12] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setHorizon(m)}
                className={`font-num rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
                  horizon === m
                    ? 'bg-emerald-600 text-white'
                    : 'text-slate-400 hover:text-slate-100'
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
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
              overrideIncomeEnabled || overrideFixedEnabled
                ? 'border-amber-500/45 bg-amber-500/15 text-amber-200'
                : 'border-slate-700/80 bg-[#111827] text-slate-200 hover:bg-slate-800/80'
            }`}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            <span>What-If</span>
          </button>

          <button
            type="button"
            onClick={() => void loadForecastData()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-[#111827] px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800/80 disabled:opacity-60"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* Collapsible What-If Override Panel */}
      {showWhatIf ? (
        <div className="bank-surface rounded-2xl border-amber-500/30 p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-xs font-semibold uppercase tracking-wider text-amber-300">
                What-If Stress Simulation (Non-Persistent)
              </h2>
              <p className="text-[11px] text-slate-400">
                Temporarily override monthly income or fixed bills without changing saved recurring
                items.
              </p>
            </div>
            {overrideIncomeEnabled || overrideFixedEnabled ? (
              <button
                type="button"
                onClick={() => {
                  setOverrideIncomeEnabled(false);
                  setOverrideFixedEnabled(false);
                }}
                className="rounded-md border border-slate-700 px-2.5 py-1 text-[11px] font-medium text-slate-300 hover:bg-slate-800"
              >
                Reset to Recurring Baseline
              </button>
            ) : null}
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="bank-well rounded-xl p-3">
              <label className="mb-2 flex items-center gap-2 text-xs font-medium text-slate-200">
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
                  className="h-4 w-4 accent-emerald-500"
                />
                <span>Override Monthly Expected Income</span>
              </label>
              <MoneyInput
                id="whatif-income"
                label="Simulated Monthly Income"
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

            <div className="bank-well rounded-xl p-3">
              <label className="mb-2 flex items-center gap-2 text-xs font-medium text-slate-200">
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
                  className="h-4 w-4 accent-amber-500"
                />
                <span>Override Monthly Fixed Bills</span>
              </label>
              <MoneyInput
                id="whatif-fixed"
                label="Simulated Monthly Fixed Bills"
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
          className="flex items-start gap-2.5 rounded-xl border border-rose-500/35 bg-rose-500/10 px-4 py-3 text-xs text-rose-200"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
          <span>{errorMsg}</span>
        </div>
      ) : null}

      {/* Summary KPI Row */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="bank-surface rounded-2xl p-4">
          <span className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
            Starting Liquid Balance
          </span>
          <div className="mt-2 text-xl font-semibold text-slate-100">
            <MoneyAmount
              cents={forecast?.starting_liquid_balance_cents ?? 0}
              currency={currency}
              colorize={(forecast?.starting_liquid_balance_cents ?? 0) < 0}
            />
          </div>
          <p className="mt-1 text-[11px] text-slate-500">Live ASSET ledger balance</p>
        </div>

        <div className="bank-surface rounded-2xl p-4">
          <span className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
            Committed Card Bills ({horizon}M)
          </span>
          <div className="mt-2 text-xl font-semibold text-amber-300">
            <MoneyAmount
              cents={forecast?.summary.total_committed_card_cents ?? 0}
              currency={currency}
            />
          </div>
          <p className="mt-1 text-[11px] text-slate-500">Unpaid statements &amp; parcelas</p>
        </div>

        <div className="bank-surface rounded-2xl p-4">
          <span className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
            Min Projected Balance
          </span>
          <div className="mt-2 text-xl font-semibold text-slate-100">
            <MoneyAmount
              cents={forecast?.summary.min_projected_balance_cents ?? 0}
              currency={currency}
              colorize
            />
          </div>
          <p className="mt-1 text-[11px] text-slate-500">Lowest month-end liquidity</p>
        </div>

        <div className="bank-surface rounded-2xl p-4">
          <span className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
            Deficit Detection
          </span>
          <div className="mt-2">
            {forecast && forecast.summary.deficit_months_count > 0 ? (
              <Badge tone="rose" className="px-2.5 py-1 text-xs font-semibold">
                <AlertTriangle className="h-3.5 w-3.5" />
                Deficit Alert in {forecast.summary.first_deficit_month}
              </Badge>
            ) : (
              <Badge tone="emerald" className="px-2.5 py-1 text-xs font-semibold">
                <CheckCircle2 className="h-3.5 w-3.5" />
                Healthy · 0 Deficit Months
              </Badge>
            )}
          </div>
          <p className="mt-1.5 text-[11px] text-slate-500">
            {forecast && forecast.summary.deficit_months_count > 0
              ? `${forecast.summary.deficit_months_count} projected deficit ${
                  forecast.summary.deficit_months_count === 1 ? 'month' : 'months'
                }`
              : 'No negative ending balances projected'}
          </p>
        </div>
      </div>

      {/* Main Split: Chart + Table (8 cols) | Recurring Side Panel (4 cols) */}
      <div className="grid gap-6 xl:grid-cols-12">
        <div className="space-y-6 xl:col-span-8">
          {/* Pure SVG/CSS Interactive Projection Chart */}
          <section className="bank-surface rounded-2xl p-5">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-slate-100">
                  Monthly Cash-Flow &amp; Ending Balance Projection ({horizon} Months)
                </h2>
                <p className="text-xs text-slate-400">
                  Compare expected income vs. fixed bills + credit card bills and projected balance.
                </p>
              </div>
              {activeMonthDetail ? (
                <div className="font-num flex flex-wrap items-center gap-3 rounded-lg border border-slate-800 bg-[#0b1120] px-3 py-1.5 text-[11px]">
                  <span className="font-semibold text-slate-200">
                    {formatYearMonthLabel(activeMonthDetail.month)}
                  </span>
                  <span className="text-slate-400">
                    Net:{' '}
                    <MoneyAmount
                      cents={activeMonthDetail.net_cashflow_cents}
                      currency={currency}
                      showSign
                      colorize
                      className="font-semibold"
                    />
                  </span>
                  <span className="text-slate-400">
                    Ending:{' '}
                    <MoneyAmount
                      cents={activeMonthDetail.projected_ending_balance_cents}
                      currency={currency}
                      colorize
                      className="font-semibold"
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
              <div className="bank-well flex h-56 items-center justify-center rounded-xl text-xs text-slate-400">
                {loading ? 'Calculating projection...' : 'No forecast months to display.'}
              </div>
            )}
          </section>

          {/* Detailed Monthly Projection Table */}
          <section className="bank-surface rounded-2xl p-5">
            <div className="mb-4 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <CalendarRange className="h-4 w-4 text-emerald-400" />
                <div>
                  <h2 className="text-sm font-semibold text-slate-100">
                    Monthly Projection Breakdown
                  </h2>
                  <p className="text-xs text-slate-400">
                    Click any month with credit card bills to inspect per-card statements.
                  </p>
                </div>
              </div>
            </div>

            {forecast && forecast.months.length > 0 ? (
              <div className="overflow-x-auto rounded-xl border border-slate-800/80 bg-[#0c1322]">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-800/90 text-[11px] uppercase tracking-wider text-slate-400">
                      <th className="px-3.5 py-2.5 font-medium">Month</th>
                      <th className="px-3.5 py-2.5 text-right font-medium">Income</th>
                      <th className="px-3.5 py-2.5 text-right font-medium">Fixed Bills</th>
                      <th className="px-3.5 py-2.5 text-right font-medium">Card Bills</th>
                      <th className="px-3.5 py-2.5 text-right font-medium">Net Flow</th>
                      <th className="px-3.5 py-2.5 text-right font-medium">Ending Balance</th>
                      <th className="px-3.5 py-2.5 text-right font-medium">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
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
              <div className="bank-well flex h-36 items-center justify-center rounded-xl text-xs text-slate-400">
                No projection table available.
              </div>
            )}
          </section>
        </div>

        {/* Side Panel: Recurring Income & Fixed Bills */}
        <aside className="bank-surface flex flex-col rounded-2xl p-5 xl:col-span-4">
          <div className="mb-4">
            <h2 className="text-sm font-semibold text-slate-100">
              Recurring Income &amp; Fixed Bills
            </h2>
            <p className="mt-0.5 text-xs text-slate-400">
              Saved monthly baseline items automatically drive your forecast.
            </p>
          </div>

          {/* Totals Summary */}
          <div className="bank-well mb-4 grid grid-cols-2 gap-3 rounded-xl p-3 text-xs">
            <div>
              <div className="flex items-center gap-1 text-[11px] text-emerald-400">
                <TrendingUp className="h-3.5 w-3.5" />
                <span>Monthly Income</span>
              </div>
              <div className="mt-1 font-semibold text-slate-100">
                <MoneyAmount
                  cents={recurringTotals.monthly_income_cents}
                  currency={currency}
                />
              </div>
            </div>
            <div>
              <div className="flex items-center gap-1 text-[11px] text-amber-400">
                <TrendingDown className="h-3.5 w-3.5" />
                <span>Fixed Bills</span>
              </div>
              <div className="mt-1 font-semibold text-slate-100">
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
              <div className="bank-well rounded-xl px-3.5 py-6 text-center text-xs text-slate-400">
                No recurring income or fixed bills added yet. Add salary, rent, or utilities below
                to personalize your projection.
              </div>
            ) : (
              recurringItems.map((item) => (
                <div
                  key={item.id}
                  className="bank-well flex items-center justify-between gap-2 rounded-xl px-3 py-2.5"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          item.direction === 'INCOME' ? 'bg-emerald-400' : 'bg-amber-400'
                        }`}
                      />
                      <p className="truncate text-xs font-medium text-slate-100">{item.name}</p>
                    </div>
                    <div className="mt-1 flex items-center gap-1.5">
                      <span className="font-num text-[10px] text-slate-400">
                        Day {item.day_of_month}
                      </span>
                      <VisibilityBadge visibility={item.visibility} />
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <MoneyAmount
                      cents={
                        item.direction === 'INCOME' ? item.amount_cents : -item.amount_cents
                      }
                      currency={item.currency}
                      showSign
                      colorize
                      className="text-xs font-semibold"
                    />
                    {canWrite ? (
                      <button
                        type="button"
                        disabled={deletingId === item.id}
                        onClick={() => void handleDeleteRecurring(item.id)}
                        aria-label={`Remove ${item.name}`}
                        title="Deactivate recurring item"
                        className="rounded-md p-1 text-slate-500 transition-colors hover:bg-rose-500/15 hover:text-rose-300 disabled:opacity-50"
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
          <div className="mt-auto border-t border-slate-800/90 pt-4">
            <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-slate-300">
              Add Recurring Cash-Flow
            </h3>

            {recurringError ? (
              <div
                role="alert"
                className="mb-3 rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-200"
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
                  className={`rounded-lg border py-1.5 text-xs font-semibold transition-colors ${
                    recDirection === 'INCOME'
                      ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-200'
                      : 'border-slate-700/80 bg-[#0b1120] text-slate-400 hover:text-slate-200'
                  }`}
                >
                  + Income
                </button>
                <button
                  type="button"
                  disabled={!canWrite}
                  onClick={() => setRecDirection('EXPENSE')}
                  className={`rounded-lg border py-1.5 text-xs font-semibold transition-colors ${
                    recDirection === 'EXPENSE'
                      ? 'border-amber-500/50 bg-amber-500/15 text-amber-200'
                      : 'border-slate-700/80 bg-[#0b1120] text-slate-400 hover:text-slate-200'
                  }`}
                >
                  - Fixed Bill
                </button>
              </div>

              <div>
                <label
                  htmlFor="rec-name"
                  className="mb-1 block text-[11px] font-medium uppercase tracking-wider text-slate-400"
                >
                  Name
                </label>
                <input
                  id="rec-name"
                  type="text"
                  required
                  disabled={!canWrite}
                  maxLength={100}
                  value={recName}
                  onChange={(e) => setRecName(e.target.value)}
                  placeholder={recDirection === 'INCOME' ? 'Monthly Salary' : 'Apartment Rent'}
                  className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2 text-xs text-slate-100 outline-none placeholder:text-slate-500 focus:border-emerald-500/70 disabled:opacity-50"
                />
              </div>

              <MoneyInput
                id="rec-amount"
                label="Monthly Amount"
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
                    className="mb-1 block text-[11px] font-medium uppercase tracking-wider text-slate-400"
                  >
                    Day (1–28)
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
                    className="font-num w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2 text-xs text-slate-100 outline-none focus:border-emerald-500/70 disabled:opacity-50"
                  />
                </div>

                <div>
                  <label
                    htmlFor="rec-visibility"
                    className="mb-1 block text-[11px] font-medium uppercase tracking-wider text-slate-400"
                  >
                    Visibility
                  </label>
                  <select
                    id="rec-visibility"
                    disabled={!canWrite}
                    value={recVisibility}
                    onChange={(e) => setRecVisibility(e.target.value as Visibility)}
                    className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2 text-xs text-slate-100 outline-none focus:border-emerald-500/70 disabled:opacity-50"
                  >
                    <option value="PRIVATE">PRIVATE</option>
                    <option value="SHARED">SHARED</option>
                  </select>
                </div>
              </div>

              <button
                type="submit"
                disabled={!canWrite || savingRecurring}
                className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{savingRecurring ? 'Saving...' : 'Save Recurring Item'}</span>
              </button>
            </form>
          </div>
        </aside>
      </div>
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
    <div className="bank-well rounded-xl p-3">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-60 w-full select-none"
        role="img"
        aria-label="Monthly cash-flow projection bar and balance trend chart"
      >
        {/* Subtle horizontal reference gridlines */}
        {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
          const y = padTop + frac * plotH;
          return (
            <line
              key={frac}
              x1={padLeft}
              x2={width - padRight}
              y1={y}
              y2={y}
              stroke="rgba(148,163,184,0.1)"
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
          stroke="rgba(148,163,184,0.35)"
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
          const shortMonth = formatYearMonthLabel(m.month).split(' ')[0] ?? m.month;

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
                rx={6}
                fill={
                  m.is_deficit
                    ? 'rgba(244,63,94,0.11)'
                    : isSelected
                      ? 'rgba(16,185,129,0.08)'
                      : 'transparent'
                }
              />

              {/* Income bar (Emerald) */}
              {incomeH > 0 ? (
                <rect
                  x={incomeX}
                  y={zeroY - incomeH}
                  width={barW}
                  height={incomeH}
                  rx={3}
                  fill="rgba(16,185,129,0.75)"
                />
              ) : null}

              {/* Fixed Bills segment (Slate) */}
              {fixedH > 0 ? (
                <rect
                  x={outflowX}
                  y={zeroY - fixedH}
                  width={barW}
                  height={fixedH}
                  rx={cardH > 0 ? 0 : 3}
                  fill="rgba(100,116,139,0.75)"
                />
              ) : null}

              {/* Card Bills stacked segment (Amber / Rose) */}
              {cardH > 0 ? (
                <rect
                  x={outflowX}
                  y={zeroY - fixedH - cardH}
                  width={barW}
                  height={cardH}
                  rx={3}
                  fill={m.is_deficit ? 'rgba(244,63,94,0.88)' : 'rgba(245,158,11,0.85)'}
                />
              ) : null}

              {/* X-axis Month Label */}
              <text
                x={cx}
                y={height - 12}
                textAnchor="middle"
                fill={isSelected ? '#f8fafc' : '#94a3b8'}
                fontSize={10}
                fontWeight={isSelected ? 700 : 500}
              >
                {shortMonth}
              </text>

              <title>
                {`${formatYearMonthLabel(m.month)} — Income: ${formatCents(m.expected_income_cents, currency, { masked })} | Fixed: ${formatCents(m.fixed_expenses_cents, currency, { masked })} | Cards: ${formatCents(m.card_statements_due_cents, currency, { masked })} | Ending: ${formatCents(m.projected_ending_balance_cents, currency, { masked })}`}
              </title>
            </g>
          );
        })}

        {/* Projected Ending Balance Line */}
        {months.length > 1 ? (
          <polyline
            fill="none"
            stroke="#2dd4bf"
            strokeWidth={2.2}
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
              fill={m.is_deficit ? '#fb7185' : '#2dd4bf'}
              stroke="#0b1120"
              strokeWidth={1.5}
            />
          );
        })}
      </svg>

      {/* Legend */}
      <div className="mt-2 flex flex-wrap items-center gap-4 border-t border-slate-800/80 pt-2.5 text-[11px] text-slate-400">
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-sm bg-emerald-500/80" />
          Expected Income
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-sm bg-slate-500/80" />
          Fixed Bills
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-sm bg-amber-500/85" />
          Card Bills / Parcelas
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2 w-4 rounded-full bg-teal-400" />
          Projected Ending Balance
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
  return (
    <>
      <tr
        onClick={onToggle}
        className={`transition-colors ${hasCards ? 'cursor-pointer' : ''} ${
          month.is_deficit
            ? 'bg-rose-500/5 hover:bg-rose-500/10'
            : 'hover:bg-slate-800/35'
        }`}
      >
        <td className="whitespace-nowrap px-3.5 py-3">
          <div className="flex items-center gap-1.5">
            {hasCards ? (
              isExpanded ? (
                <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
              )
            ) : (
              <span className="inline-block w-3.5" />
            )}
            <span className="font-medium text-slate-100">
              {formatYearMonthLabel(month.month)}
            </span>
          </div>
        </td>
        <td className="whitespace-nowrap px-3.5 py-3 text-right text-emerald-300">
          <MoneyAmount cents={month.expected_income_cents} currency={currency} />
        </td>
        <td className="whitespace-nowrap px-3.5 py-3 text-right text-slate-300">
          <MoneyAmount cents={month.fixed_expenses_cents} currency={currency} />
        </td>
        <td className="whitespace-nowrap px-3.5 py-3 text-right font-medium text-amber-300">
          <MoneyAmount cents={month.card_statements_due_cents} currency={currency} />
        </td>
        <td className="whitespace-nowrap px-3.5 py-3 text-right font-medium">
          <MoneyAmount
            cents={month.net_cashflow_cents}
            currency={currency}
            showSign
            colorize
          />
        </td>
        <td className="whitespace-nowrap px-3.5 py-3 text-right font-semibold">
          <MoneyAmount
            cents={month.projected_ending_balance_cents}
            currency={currency}
            colorize
          />
        </td>
        <td className="whitespace-nowrap px-3.5 py-3 text-right">
          {month.is_deficit ? (
            <Badge tone="rose">Deficit</Badge>
          ) : (
            <Badge tone="emerald">Healthy</Badge>
          )}
        </td>
      </tr>

      {isExpanded && hasCards ? (
        <tr className="bg-[#090f1c]">
          <td colSpan={7} className="px-6 py-3">
            <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              Committed Credit Card Statements · {formatYearMonthLabel(month.month)}
            </p>
            <div className="grid gap-2 sm:grid-cols-2">
              {month.card_breakdown.map((card) => (
                <div
                  key={card.statement_id}
                  className="flex items-center justify-between gap-2 rounded-lg border border-slate-800/90 bg-[#0d1424] px-3 py-2 text-[11px]"
                >
                  <div className="flex items-center gap-2">
                    <CreditCard className="h-3.5 w-3.5 text-amber-400" />
                    <div>
                      <p className="font-medium text-slate-100">{card.card_name}</p>
                      <p className="font-num text-slate-400">
                        Due {formatIsoDateShort(card.due_date)} · {card.installment_count}{' '}
                        {card.installment_count === 1 ? 'installment' : 'installments'}
                      </p>
                    </div>
                  </div>
                  <MoneyAmount
                    cents={card.amount_cents}
                    currency={currency}
                    className="font-semibold text-amber-300"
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
