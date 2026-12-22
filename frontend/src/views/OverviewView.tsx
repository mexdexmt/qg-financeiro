import {
  AlertTriangle,
  ArrowRight,
  CalendarClock,
  CheckCircle2,
  CreditCard,
  Landmark,
  PieChart,
  RefreshCw,
  ShieldAlert,
  Target,
  TrendingUp,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';
import type {
  Account,
  AccountBalanceResponse,
  CashflowForecastResponse,
  CreditCardSummary,
  LedgerTransaction,
  ListBucketsResponse,
  ListGoalsResponse,
} from '../api/types';
import {
  AccountTypeBadge,
  Badge,
  GoalProjectionBadge,
  VisibilityBadge,
} from '../components/Badge';
import { MoneyAmount } from '../components/MoneyAmount';
import type { AppTab } from '../components/TabNav';
import { useAuth } from '../context/AuthContext';
import { formatIsoDateShort, formatYearMonthLabel } from '../lib/dates';
import { formatApiError } from '../lib/errors';
import { BASIS_POINTS_TOTAL, computePercentInt, formatBpsPercent } from '../lib/money';

export function OverviewView({ onNavigate }: { onNavigate: (tab: AppTab) => void }) {
  const { activeWorkspace } = useAuth();
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [balancesByAccountId, setBalancesByAccountId] = useState<
    Record<string, AccountBalanceResponse>
  >({});
  const [cards, setCards] = useState<CreditCardSummary[]>([]);
  const [forecast, setForecast] = useState<CashflowForecastResponse | null>(null);
  const [bucketsData, setBucketsData] = useState<ListBucketsResponse | null>(null);
  const [goalsData, setGoalsData] = useState<ListGoalsResponse | null>(null);
  const [recentTransactions, setRecentTransactions] = useState<LedgerTransaction[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadOverview = useCallback(async () => {
    if (!activeWorkspace) {
      return;
    }
    setLoading(true);
    setErrorMsg(null);
    try {
      const [accountsRes, cardsRes, forecastRes, txRes, bucketsRes, goalsRes] = await Promise.all([
        api.listAccounts({ workspace_id: activeWorkspace.id }),
        api.listCards({ workspace_id: activeWorkspace.id }),
        api.getCashflowForecast({ workspace_id: activeWorkspace.id, months: 6 }),
        api.listTransactions({ workspace_id: activeWorkspace.id, limit: 8, offset: 0 }),
        api.listBuckets({ workspace_id: activeWorkspace.id }),
        api.listGoals({ workspace_id: activeWorkspace.id }),
      ]);

      setAccounts(accountsRes.accounts);
      setCards(cardsRes.cards);
      setForecast(forecastRes);
      setRecentTransactions(txRes.transactions);
      setBucketsData(bucketsRes);
      setGoalsData(goalsRes);

      const quickAccounts = accountsRes.accounts.filter(
        (a) => a.type === 'ASSET' || a.type === 'LIABILITY',
      );
      const balancePairs = await Promise.all(
        quickAccounts.map(async (acct) => {
          const bal = await api.getAccountBalance(acct.id);
          return [acct.id, bal] as const;
        }),
      );
      setBalancesByAccountId(Object.fromEntries(balancePairs));
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setLoading(false);
    }
  }, [activeWorkspace]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const currency = forecast?.currency ?? activeWorkspace?.default_currency ?? 'BRL';

  const accountNameMap = useMemo(() => {
    const map = new Map<string, Account>();
    for (const acct of accounts) {
      map.set(acct.id, acct);
    }
    return map;
  }, [accounts]);

  const totalOpenCardBillsCents = useMemo(
    () => cards.reduce((acc, card) => acc + card.used_limit_cents, 0),
    [cards],
  );

  const totalCardLimitCents = useMemo(
    () => cards.reduce((acc, card) => acc + card.credit_limit_cents, 0),
    [cards],
  );

  const nextDueInfo = useMemo(() => {
    const unpaid = cards.filter(
      (c) => c.next_statement_due_date !== null && c.next_statement_remaining_cents > 0,
    );
    if (unpaid.length === 0) {
      return null;
    }
    const sorted = [...unpaid].sort((a, b) =>
      (a.next_statement_due_date ?? '').localeCompare(b.next_statement_due_date ?? ''),
    );
    const earliest = sorted[0];
    if (!earliest) {
      return null;
    }
    const totalNext30Cents = unpaid.reduce(
      (acc, card) => acc + card.next_statement_remaining_cents,
      0,
    );
    return {
      earliestCard: earliest,
      unpaidCardsCount: unpaid.length,
      totalNextStatementsCents: totalNext30Cents,
    };
  }, [cards]);

  const assetAccounts = useMemo(
    () => accounts.filter((a) => a.type === 'ASSET'),
    [accounts],
  );

  const quickSummaryAccounts = useMemo(
    () =>
      accounts
        .filter((a) => a.type === 'ASSET' || a.type === 'LIABILITY')
        .slice(0, 6),
    [accounts],
  );

  const maxForecastMagnitude = useMemo(() => {
    if (!forecast || forecast.months.length === 0) {
      return 1;
    }
    let maxVal = 1;
    for (const m of forecast.months) {
      const absEnd = Math.abs(m.projected_ending_balance_cents);
      if (absEnd > maxVal) maxVal = absEnd;
      if (m.card_statements_due_cents > maxVal) maxVal = m.card_statements_due_cents;
    }
    return maxVal;
  }, [forecast]);

  if (!activeWorkspace) {
    return null;
  }

  return (
    <div className="space-y-6">
      {/* Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-100">HQ Overview</h1>
          <p className="mt-0.5 text-xs text-slate-400">
            Authoritative ledger balances, open credit card bills, and 6-month liquidity outlook for{' '}
            <span className="font-medium text-slate-200">{activeWorkspace.name}</span>.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadOverview()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-[#111827] px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:border-slate-600 hover:bg-slate-800/80 disabled:opacity-60"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      {errorMsg ? (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-rose-500/35 bg-rose-500/10 px-4 py-3 text-xs text-rose-200"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
          <span>{errorMsg}</span>
        </div>
      ) : null}

      {/* 4 Executive KPI Cards */}
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {/* KPI 1: Liquid Balance */}
        <div className="bank-surface rounded-2xl p-5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium uppercase tracking-wider text-slate-400">
              Liquid Balance
            </span>
            <div className="rounded-lg bg-emerald-500/10 p-1.5 text-emerald-400">
              <Landmark className="h-4 w-4" />
            </div>
          </div>
          <div className="mt-3 text-2xl font-semibold text-slate-100">
            {loading && !forecast ? (
              <span className="text-slate-500">Loading...</span>
            ) : (
              <MoneyAmount
                cents={forecast?.starting_liquid_balance_cents ?? 0}
                currency={currency}
                colorize={(forecast?.starting_liquid_balance_cents ?? 0) < 0}
              />
            )}
          </div>
          <p className="mt-2 text-xs text-slate-400">
            Across <span className="font-num text-slate-200">{assetAccounts.length}</span> active
            ASSET {assetAccounts.length === 1 ? 'account' : 'accounts'}
          </p>
        </div>

        {/* KPI 2: Total Open Credit Card Bills */}
        <div className="bank-surface rounded-2xl p-5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium uppercase tracking-wider text-slate-400">
              Open Card Bills
            </span>
            <div className="rounded-lg bg-amber-500/10 p-1.5 text-amber-400">
              <CreditCard className="h-4 w-4" />
            </div>
          </div>
          <div className="mt-3 text-2xl font-semibold text-slate-100">
            {loading && cards.length === 0 ? (
              <span className="text-slate-500">Loading...</span>
            ) : (
              <MoneyAmount cents={totalOpenCardBillsCents} currency={currency} />
            )}
          </div>
          <div className="mt-2 flex items-center justify-between text-xs text-slate-400">
            <span>
              <span className="font-num text-slate-200">{cards.length}</span>{' '}
              {cards.length === 1 ? 'card' : 'cards'}
            </span>
            <span className="font-num text-slate-300">
              {computePercentInt(totalOpenCardBillsCents, totalCardLimitCents)}% limit used
            </span>
          </div>
        </div>

        {/* KPI 3: Next Bill Due */}
        <div className="bank-surface rounded-2xl p-5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium uppercase tracking-wider text-slate-400">
              Next Bill Due
            </span>
            <div className="rounded-lg bg-sky-500/10 p-1.5 text-sky-400">
              <CalendarClock className="h-4 w-4" />
            </div>
          </div>
          <div className="mt-3 text-2xl font-semibold text-slate-100">
            {loading && cards.length === 0 ? (
              <span className="text-slate-500">Loading...</span>
            ) : nextDueInfo ? (
              <MoneyAmount
                cents={nextDueInfo.earliestCard.next_statement_remaining_cents}
                currency={nextDueInfo.earliestCard.currency}
              />
            ) : (
              <MoneyAmount cents={0} currency={currency} />
            )}
          </div>
          <p className="mt-2 truncate text-xs text-slate-400">
            {nextDueInfo && nextDueInfo.earliestCard.next_statement_due_date ? (
              <>
                <span className="font-num text-slate-200">
                  {formatIsoDateShort(nextDueInfo.earliestCard.next_statement_due_date)}
                </span>{' '}
                · {nextDueInfo.earliestCard.name}
              </>
            ) : (
              'No unpaid card statements due'
            )}
          </p>
        </div>

        {/* KPI 4: Forecast Status */}
        <div className="bank-surface rounded-2xl p-5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium uppercase tracking-wider text-slate-400">
              6-Month Forecast
            </span>
            <div
              className={`rounded-lg p-1.5 ${
                (forecast?.summary.deficit_months_count ?? 0) > 0
                  ? 'bg-rose-500/15 text-rose-400'
                  : 'bg-teal-500/10 text-teal-400'
              }`}
            >
              {(forecast?.summary.deficit_months_count ?? 0) > 0 ? (
                <ShieldAlert className="h-4 w-4" />
              ) : (
                <TrendingUp className="h-4 w-4" />
              )}
            </div>
          </div>
          <div className="mt-3">
            {loading && !forecast ? (
              <span className="text-sm text-slate-500">Computing...</span>
            ) : forecast && forecast.summary.deficit_months_count > 0 ? (
              <div className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/35 bg-rose-500/15 px-2.5 py-1 text-sm font-semibold text-rose-200">
                <AlertTriangle className="h-4 w-4 text-rose-400" />
                <span>
                  Deficit Alert in {forecast.summary.first_deficit_month ?? 'Upcoming'}
                </span>
              </div>
            ) : (
              <div className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/35 bg-emerald-500/15 px-2.5 py-1 text-sm font-semibold text-emerald-200">
                <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                <span>Healthy</span>
              </div>
            )}
          </div>
          <p className="mt-2.5 text-xs text-slate-400">
            Min projected:{' '}
            <MoneyAmount
              cents={forecast?.summary.min_projected_balance_cents ?? 0}
              currency={currency}
              colorize
              className="font-semibold"
            />
          </p>
        </div>
      </div>

      {/* Middle Section: Mini 6M Forecast + Quick Cards */}
      <div className="grid gap-6 lg:grid-cols-12">
        {/* Mini 6-Month Forecast Bars */}
        <section className="bank-surface rounded-2xl p-5 lg:col-span-7">
          <div className="mb-4 flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">
                6-Month Liquidity &amp; Committed Card Bills
              </h2>
              <p className="text-xs text-slate-400">
                Projected ending balance (bars) vs. committed card bills due each month.
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('forecast')}
              className="inline-flex items-center gap-1 text-xs font-medium text-emerald-400 hover:text-emerald-300"
            >
              <span>Full Forecast</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>

          {forecast && forecast.months.length > 0 ? (
            <div className="bank-well rounded-xl p-4">
              <div className="grid grid-cols-6 gap-3">
                {forecast.months.map((m) => {
                  const balancePct = Math.max(
                    6,
                    Math.min(
                      100,
                      Math.round(
                        (Math.abs(m.projected_ending_balance_cents) / maxForecastMagnitude) * 100,
                      ),
                    ),
                  );
                  const cardPct =
                    m.card_statements_due_cents > 0
                      ? Math.max(
                          6,
                          Math.min(
                            100,
                            Math.round(
                              (m.card_statements_due_cents / maxForecastMagnitude) * 100,
                            ),
                          ),
                        )
                      : 0;

                  return (
                    <div key={m.month} className="flex flex-col items-center">
                      <div className="flex h-36 w-full items-end justify-center gap-1.5 px-1">
                        <div
                          className={`w-3.5 rounded-t-md transition-all sm:w-4 ${
                            m.is_deficit ? 'bg-rose-500/85' : 'bg-emerald-500/80'
                          }`}
                          style={{ height: `${balancePct}%` }}
                          title={`Projected ending balance (${m.month})`}
                        />
                        <div
                          className="w-3.5 rounded-t-md bg-amber-400/75 transition-all sm:w-4"
                          style={{ height: `${cardPct}%` }}
                          title={`Committed card bills (${m.month})`}
                        />
                      </div>
                      <span className="font-num mt-2 text-[11px] font-medium text-slate-300">
                        {formatYearMonthLabel(m.month).split(' ')[0]}
                      </span>
                      <span className="mt-0.5 text-[10px] text-slate-400">
                        <MoneyAmount
                          cents={m.projected_ending_balance_cents}
                          currency={currency}
                          compact
                          colorize={m.is_deficit}
                        />
                      </span>
                      {m.is_deficit ? (
                        <span className="mt-1 rounded bg-rose-500/20 px-1 py-0.5 text-[9px] font-semibold uppercase text-rose-300">
                          Deficit
                        </span>
                      ) : null}
                    </div>
                  );
                })}
              </div>
              <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 pt-3 text-[11px] text-slate-400">
                <div className="flex items-center gap-4">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-2.5 w-2.5 rounded-sm bg-emerald-500/80" />
                    Ending Balance
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-2.5 w-2.5 rounded-sm bg-amber-400/75" />
                    Card Bills Due
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-2.5 w-2.5 rounded-sm bg-rose-500/85" />
                    Deficit Balance
                  </span>
                </div>
                <span>
                  6M Card Commitments:{' '}
                  <MoneyAmount
                    cents={forecast.summary.total_committed_card_cents}
                    currency={currency}
                    className="font-semibold text-slate-200"
                  />
                </span>
              </div>
            </div>
          ) : (
            <div className="bank-well flex h-48 items-center justify-center rounded-xl text-xs text-slate-400">
              {loading ? 'Loading 6-month cash-flow forecast...' : 'No forecast data available.'}
            </div>
          )}
        </section>

        {/* Quick Credit Cards Overview */}
        <section className="bank-surface rounded-2xl p-5 lg:col-span-5">
          <div className="mb-4 flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">Credit Cards Summary</h2>
              <p className="text-xs text-slate-400">Live ledger utilization &amp; upcoming bills.</p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('cards')}
              className="inline-flex items-center gap-1 text-xs font-medium text-emerald-400 hover:text-emerald-300"
            >
              <span>Manage Cards</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>

          {cards.length === 0 ? (
            <div className="bank-well flex h-48 flex-col items-center justify-center rounded-xl px-4 text-center">
              <CreditCard className="mb-2 h-6 w-6 text-slate-500" />
              <p className="text-xs font-medium text-slate-300">No credit cards registered yet</p>
              <p className="mt-1 text-[11px] text-slate-500">
                Add a card in Credit Cards &amp; Parcelas to track limits and installments.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {cards.slice(0, 4).map((card) => {
                const pct = computePercentInt(card.used_limit_cents, card.credit_limit_cents);
                const barWidth = Math.min(100, pct);
                const barColor =
                  pct >= 85
                    ? 'bg-rose-500'
                    : pct >= 60
                      ? 'bg-amber-400'
                      : 'bg-emerald-500';
                return (
                  <div key={card.id} className="bank-well rounded-xl p-3.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-xs font-semibold text-slate-100">
                            {card.name}
                          </span>
                          {card.last_four ? (
                            <span className="font-num text-[11px] text-slate-400">
                              •••• {card.last_four}
                            </span>
                          ) : null}
                        </div>
                        <p className="font-num mt-0.5 text-[11px] text-slate-400">
                          Closes day {card.closing_day} · Due day {card.due_day}
                        </p>
                      </div>
                      <VisibilityBadge visibility={card.visibility} />
                    </div>
                    <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                      <div
                        className={`h-full rounded-full transition-all ${barColor}`}
                        style={{ width: `${barWidth}%` }}
                      />
                    </div>
                    <div className="mt-2 flex items-center justify-between text-[11px]">
                      <span className="text-slate-400">
                        Used:{' '}
                        <MoneyAmount
                          cents={card.used_limit_cents}
                          currency={card.currency}
                          className="font-medium text-slate-200"
                        />
                      </span>
                      <span className="text-slate-400">
                        Next bill:{' '}
                        <MoneyAmount
                          cents={card.next_statement_remaining_cents}
                          currency={card.currency}
                          className="font-semibold text-amber-300"
                        />
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {/* Allocation Health & Top Goals Summary Card */}
      <section className="bank-surface rounded-2xl p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <PieChart className="h-4 w-4 text-emerald-400" />
            <div>
              <h2 className="text-sm font-semibold text-slate-100">
                Allocation Health &amp; Top Goals
              </h2>
              <p className="text-xs text-slate-400">
                10,000-bps portfolio drift status and active savings milestones.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('buckets')}
            className="inline-flex items-center gap-1 text-xs font-medium text-emerald-400 hover:text-emerald-300"
          >
            <span>Buckets &amp; Goals</span>
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="grid gap-5 lg:grid-cols-12">
          {/* Left: Allocation Health */}
          <div className="bank-well rounded-xl p-4 lg:col-span-6">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-3">
              <div>
                <span className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
                  Allocated Assets
                </span>
                <div className="mt-0.5 text-base font-semibold text-slate-100">
                  <MoneyAmount
                    cents={bucketsData?.summary.total_allocated_assets_cents ?? 0}
                    currency={bucketsData?.currency ?? currency}
                  />
                </div>
              </div>
              {bucketsData?.summary.is_configured ? (
                <Badge
                  tone={
                    bucketsData.summary.max_abs_drift_bps <= 300
                      ? 'emerald'
                      : bucketsData.summary.max_abs_drift_bps <= 1000
                        ? 'amber'
                        : 'rose'
                  }
                  className="font-num"
                >
                  {bucketsData.summary.max_abs_drift_bps === 0
                    ? 'On Target'
                    : `Max Drift ±${formatBpsPercent(bucketsData.summary.max_abs_drift_bps)}`}
                </Badge>
              ) : (
                <Badge tone="slate">Not Configured</Badge>
              )}
            </div>

            {bucketsData?.summary.is_configured && bucketsData.buckets.length > 0 ? (
              <div className="mt-3 space-y-2.5">
                {bucketsData.buckets.slice(0, 3).map((b) => {
                  const targetW = Math.min(100, (b.target_bps / BASIS_POINTS_TOTAL) * 100);
                  const actualW = Math.min(100, (b.actual_bps / BASIS_POINTS_TOTAL) * 100);
                  const driftTone =
                    b.drift_bps === 0
                      ? 'emerald'
                      : Math.abs(b.drift_bps) <= 300
                        ? 'sky'
                        : 'amber';
                  return (
                    <div key={b.id} className="space-y-1">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="truncate font-medium text-slate-200">{b.name}</span>
                        <div className="flex items-center gap-1.5">
                          <span className="font-num text-[11px] text-slate-400">
                            {formatBpsPercent(b.actual_bps, { trimTrailingZeros: true })} /{' '}
                            {formatBpsPercent(b.target_bps, { trimTrailingZeros: true })}
                          </span>
                          <Badge tone={driftTone} className="font-num">
                            {b.drift_bps === 0
                              ? '0%'
                              : formatBpsPercent(b.drift_bps, {
                                  showSign: true,
                                  trimTrailingZeros: true,
                                })}
                          </Badge>
                        </div>
                      </div>
                      <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                        <div
                          className="absolute inset-y-0 left-0 rounded-full bg-slate-600/60"
                          style={{ width: `${targetW}%` }}
                        />
                        <div
                          className="absolute inset-y-0 left-0 rounded-full bg-emerald-500/85"
                          style={{ width: `${actualW}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="flex h-28 flex-col items-center justify-center text-center text-xs text-slate-400">
                <p>Configure your 100.00% allocation rules to monitor drift &amp; split paychecks.</p>
                <button
                  type="button"
                  onClick={() => onNavigate('buckets')}
                  className="mt-2 text-xs font-semibold text-emerald-400 hover:text-emerald-300"
                >
                  Configure Buckets →
                </button>
              </div>
            )}
          </div>

          {/* Right: Top Active Goals */}
          <div className="bank-well rounded-xl p-4 lg:col-span-6">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-3">
              <div>
                <span className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
                  Savings Goals Progress
                </span>
                <div className="mt-0.5 text-base font-semibold text-slate-100">
                  <MoneyAmount
                    cents={goalsData?.summary.total_current_cents ?? 0}
                    currency={currency}
                  />
                  <span className="mx-1 text-xs font-normal text-slate-500">/</span>
                  <MoneyAmount
                    cents={goalsData?.summary.total_target_cents ?? 0}
                    currency={currency}
                    className="text-xs font-normal text-slate-400"
                  />
                </div>
              </div>
              <Badge tone="teal" className="font-num">
                <Target className="h-3 w-3" />
                {goalsData?.summary.completed_count ?? 0}/{goalsData?.summary.active_count ?? 0}{' '}
                done
              </Badge>
            </div>

            {goalsData && goalsData.goals.length > 0 ? (
              <div className="mt-3 space-y-2.5">
                {goalsData.goals.slice(0, 3).map((goal) => (
                  <div key={goal.id} className="space-y-1">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="truncate font-medium text-slate-200">{goal.name}</span>
                      <div className="flex items-center gap-1.5">
                        <GoalProjectionBadge status={goal.projection_status} />
                        <span className="font-num text-[11px] font-semibold text-emerald-300">
                          {formatBpsPercent(goal.progress_bps, { trimTrailingZeros: true })}
                        </span>
                      </div>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                      <div
                        className={`h-full rounded-full ${
                          goal.projection_status === 'COMPLETED'
                            ? 'bg-emerald-500'
                            : goal.projection_status === 'BEHIND'
                              ? 'bg-amber-400'
                              : 'bg-sky-400'
                        }`}
                        style={{ width: `${Math.min(100, goal.progress_bps / 100)}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="flex h-28 flex-col items-center justify-center text-center text-xs text-slate-400">
                <p>No active savings goals yet. Set a target date &amp; pace to track ETAs.</p>
                <button
                  type="button"
                  onClick={() => onNavigate('buckets')}
                  className="mt-2 text-xs font-semibold text-emerald-400 hover:text-emerald-300"
                >
                  Create a Goal →
                </button>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Bottom Section: Quick Accounts + Recent Ledger Transactions */}
      <div className="grid gap-6 lg:grid-cols-12">
        {/* Quick Accounts Summary */}
        <section className="bank-surface rounded-2xl p-5 lg:col-span-5">
          <div className="mb-4 flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">Quick Accounts Summary</h2>
              <p className="text-xs text-slate-400">Active ASSET &amp; LIABILITY balances.</p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('ledger')}
              className="inline-flex items-center gap-1 text-xs font-medium text-emerald-400 hover:text-emerald-300"
            >
              <span>All Accounts</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>

          {quickSummaryAccounts.length === 0 ? (
            <div className="bank-well flex h-40 items-center justify-center rounded-xl text-xs text-slate-400">
              No asset or liability accounts yet.
            </div>
          ) : (
            <div className="divide-y divide-slate-800/80 rounded-xl border border-slate-800/80 bg-[#0c1322]">
              {quickSummaryAccounts.map((acct) => {
                const bal = balancesByAccountId[acct.id];
                return (
                  <div
                    key={acct.id}
                    className="flex items-center justify-between gap-3 px-3.5 py-3"
                  >
                    <div className="min-w-0">
                      <p className="truncate text-xs font-medium text-slate-100">{acct.name}</p>
                      <div className="mt-1 flex items-center gap-1.5">
                        <AccountTypeBadge type={acct.type} />
                        <VisibilityBadge visibility={acct.visibility} />
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="text-xs font-semibold text-slate-100">
                        <MoneyAmount
                          cents={bal?.balance_cents ?? 0}
                          currency={acct.currency}
                          colorize={acct.type === 'ASSET' && (bal?.balance_cents ?? 0) < 0}
                        />
                      </div>
                      <p className="text-[10px] text-slate-500">
                        {acct.type === 'LIABILITY'
                          ? (bal?.balance_cents ?? 0) >= 0
                            ? 'Owed'
                            : 'Credit'
                          : acct.subtype}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Recent Double-Entry Transactions */}
        <section className="bank-surface rounded-2xl p-5 lg:col-span-7">
          <div className="mb-4 flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">Recent Ledger Transactions</h2>
              <p className="text-xs text-slate-400">
                Latest immutable double-entry postings in this workspace.
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('ledger')}
              className="inline-flex items-center gap-1 text-xs font-medium text-emerald-400 hover:text-emerald-300"
            >
              <span>Full Ledger</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>

          {recentTransactions.length === 0 ? (
            <div className="bank-well flex h-40 items-center justify-center rounded-xl text-xs text-slate-400">
              No transactions posted in this workspace yet.
            </div>
          ) : (
            <div className="overflow-x-auto rounded-xl border border-slate-800/80 bg-[#0c1322]">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-800/90 text-[11px] uppercase tracking-wider text-slate-400">
                    <th className="px-3.5 py-2.5 font-medium">Date</th>
                    <th className="px-3.5 py-2.5 font-medium">Description</th>
                    <th className="px-3.5 py-2.5 font-medium">Legs</th>
                    <th className="px-3.5 py-2.5 text-right font-medium">Volume</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {recentTransactions.map((tx) => {
                    const debitVolumeCents = tx.entries
                      .filter((entry) => entry.amount_cents > 0)
                      .reduce((sum, entry) => sum + entry.amount_cents, 0);

                    const primaryLegs = tx.entries.slice(0, 2).map((entry) => {
                      const acct = accountNameMap.get(entry.account_id);
                      return `${entry.amount_cents > 0 ? 'DR' : 'CR'} ${acct?.name ?? 'Account'}`;
                    });

                    return (
                      <tr key={tx.id} className="hover:bg-slate-800/30">
                        <td className="font-num whitespace-nowrap px-3.5 py-3 text-slate-300">
                          {tx.effective_date}
                        </td>
                        <td className="px-3.5 py-3">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium text-slate-100">{tx.description}</span>
                            {tx.reversal_of_transaction_id ? (
                              <Badge tone="amber">REVERSAL</Badge>
                            ) : null}
                            <VisibilityBadge visibility={tx.visibility} />
                          </div>
                        </td>
                        <td className="max-w-[210px] truncate px-3.5 py-3 text-[11px] text-slate-400">
                          {primaryLegs.join(' · ')}
                          {tx.entries.length > 2 ? ` +${tx.entries.length - 2}` : ''}
                        </td>
                        <td className="whitespace-nowrap px-3.5 py-3 text-right font-semibold text-slate-100">
                          <MoneyAmount cents={debitVolumeCents} currency={tx.currency} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
