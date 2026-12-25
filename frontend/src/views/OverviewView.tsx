import {
  AlertTriangle,
  ArrowRight,
  BellRing,
  Calculator,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CreditCard,
  Inbox,
  LayoutGrid,
  Plus,
  RefreshCw,
  ShoppingBag,
  Target,
  Wallet,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api } from '../api/client';
import type {
  Account,
  AccountBalanceResponse,
  ApplyPaydaySuggestionResponse,
  CashflowForecastResponse,
  CreditCardSummary,
  HomeModuleId,
  LedgerTransaction,
  ListBucketsResponse,
  ListGoalsResponse,
  ListPaydaySuggestionsResponse,
  PaydaySuggestionItem,
  ReconciliationOverviewResponse,
  ReviewInboxSummary,
} from '../api/types';
import { Badge, VisibilityBadge } from '../components/Badge';
import { CardDeck } from '../components/CardDeck';
import { MoneyAmount } from '../components/MoneyAmount';
import type { AppTab } from '../components/TabNav';
import { YieldSimulatorCard } from '../components/YieldSimulatorCard';
import { useAuth } from '../context/AuthContext';
import { usePrivacy } from '../context/PrivacyContext';
import { useI18n } from '../i18n/I18nContext';
import { computePercentInt } from '../lib/money';
import {
  alertSeverityTone,
  formatProactiveAlert,
  safeToSpendStatusTone,
} from './reconciliation/helpers';
import {
  PaydaySorterModal,
  PaydaySuggestionBanner,
} from './reconciliation/PaydaySorterModal';

export function OverviewView({
  onNavigate,
  onOpenProfile,
}: {
  onNavigate: (tab: AppTab) => void;
  onOpenProfile: () => void;
}) {
  const { activeWorkspace, canWrite, homeModules } = useAuth();
  const { isPrivacyMasked } = usePrivacy();
  const {
    locale,
    t,
    formatCurrency,
    formatDate,
    formatMonthLabel,
    formatPercentFromBps,
    formatApiError,
  } = useI18n();

  const [accounts, setAccounts] = useState<Account[]>([]);
  const [balancesByAccountId, setBalancesByAccountId] = useState<
    Record<string, AccountBalanceResponse>
  >({});
  const [cards, setCards] = useState<CreditCardSummary[]>([]);
  const [selectedHomeCardId, setSelectedHomeCardId] = useState<string | null>(null);
  const [forecast, setForecast] = useState<CashflowForecastResponse | null>(null);
  const [bucketsData, setBucketsData] = useState<ListBucketsResponse | null>(null);
  const [goalsData, setGoalsData] = useState<ListGoalsResponse | null>(null);
  const [recentTransactions, setRecentTransactions] = useState<LedgerTransaction[]>([]);
  const [reconciliationOverview, setReconciliationOverview] =
    useState<ReconciliationOverviewResponse | null>(null);
  const [paydayData, setPaydayData] = useState<ListPaydaySuggestionsResponse | null>(null);
  const [reviewInboxSummary, setReviewInboxSummary] = useState<ReviewInboxSummary | null>(null);
  const [activePaydaySuggestion, setActivePaydaySuggestion] =
    useState<PaydaySuggestionItem | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [safeBreakdownExpanded, setSafeBreakdownExpanded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!toastMsg) return undefined;
    const timer = window.setTimeout(() => setToastMsg(null), 7_000);
    return () => window.clearTimeout(timer);
  }, [toastMsg]);

  const loadOverview = useCallback(async () => {
    if (!activeWorkspace) {
      return;
    }
    setLoading(true);
    setErrorMsg(null);
    try {
      const [
        accountsRes,
        cardsRes,
        forecastRes,
        txRes,
        bucketsRes,
        goalsRes,
        reconRes,
        paydayRes,
        inboxRes,
      ] = await Promise.all([
        api.listAccounts({ workspace_id: activeWorkspace.id }),
        api.listCards({ workspace_id: activeWorkspace.id }),
        api.getCashflowForecast({ workspace_id: activeWorkspace.id, months: 6 }),
        api.listTransactions({ workspace_id: activeWorkspace.id, limit: 6, offset: 0 }),
        api.listBuckets({ workspace_id: activeWorkspace.id }),
        api.listGoals({ workspace_id: activeWorkspace.id }),
        api.getReconciliationOverview(activeWorkspace.id).catch(() => null),
        api.listPaydaySuggestions(activeWorkspace.id).catch(() => null),
        activeWorkspace.type === 'FAMILY'
          ? api
              .listReviewInbox({
                workspace_id: activeWorkspace.id,
                status: 'ALL',
                limit: 1,
                offset: 0,
              })
              .catch(() => null)
          : Promise.resolve(null),
      ]);

      setAccounts(accountsRes.accounts);
      setCards(cardsRes.cards);
      setSelectedHomeCardId((prev) =>
        prev && cardsRes.cards.some((c) => c.id === prev)
          ? prev
          : cardsRes.cards[0]?.id ?? null,
      );
      setForecast(forecastRes);
      setRecentTransactions(txRes.transactions);
      setBucketsData(bucketsRes);
      setGoalsData(goalsRes);
      setReviewInboxSummary(inboxRes?.summary ?? null);
      setReconciliationOverview(reconRes);
      setPaydayData(paydayRes);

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
  }, [activeWorkspace, formatApiError]);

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

  const assetAccounts = useMemo(() => accounts.filter((a) => a.type === 'ASSET'), [accounts]);

  const displayAccounts = useMemo(
    () => accounts.filter((a) => a.type === 'ASSET' || a.type === 'LIABILITY').slice(0, 6),
    [accounts],
  );

  const totalOpenCardBillsCents = useMemo(
    () => cards.reduce((acc, card) => acc + card.used_limit_cents, 0),
    [cards],
  );

  const totalCardLimitCents = useMemo(
    () => cards.reduce((acc, card) => acc + card.credit_limit_cents, 0),
    [cards],
  );

  const nextDueCard = useMemo(() => {
    const unpaid = cards.filter(
      (c) => c.next_statement_due_date !== null && c.next_statement_remaining_cents > 0,
    );
    if (unpaid.length === 0) return null;
    return (
      [...unpaid].sort((a, b) =>
        (a.next_statement_due_date ?? '').localeCompare(b.next_statement_due_date ?? ''),
      )[0] ?? null
    );
  }, [cards]);

  const startingBalanceCents = forecast?.starting_liquid_balance_cents ?? 0;

  const sixMonthDeltaCents = useMemo(() => {
    if (!forecast || forecast.months.length === 0) return 0;
    const last = forecast.months[forecast.months.length - 1];
    if (!last) return 0;
    return last.projected_ending_balance_cents - forecast.starting_liquid_balance_cents;
  }, [forecast]);

  const trendSeries = useMemo(() => {
    if (!forecast || forecast.months.length === 0) {
      return [startingBalanceCents, startingBalanceCents];
    }
    return [
      forecast.starting_liquid_balance_cents,
      ...forecast.months.map((m) => m.projected_ending_balance_cents),
    ];
  }, [forecast, startingBalanceCents]);

  const orderedVisibleIds = useMemo(
    () =>
      [...homeModules]
        .sort((a, b) => a.order - b.order)
        .filter((m) => m.visible)
        .map((m) => m.module_id),
    [homeModules],
  );

  const isSimulatorVisible = orderedVisibleIds.includes('yield_simulator');

  const scrollToSimulator = () => {
    const el = document.getElementById('yield-simulator');
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  if (!activeWorkspace) {
    return null;
  }

  const hasDeficit = (forecast?.summary.deficit_months_count ?? 0) > 0;
  const limitUsedPct = computePercentInt(totalOpenCardBillsCents, totalCardLimitCents);
  const topGoals = (goalsData?.goals ?? []).slice(0, 3);

  const renderModule = (id: HomeModuleId, colSpanClass = ''): ReactNode => {
    switch (id) {
      case 'wealth_hero':
        return (
          <section key="wealth_hero" className="qg-card overflow-hidden rounded-2xl p-6">
            <div className="grid items-center gap-6 lg:grid-cols-12">
              <div className="space-y-3 lg:col-span-6">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium text-[#64748B]">
                    {t.overview.consolidatedBalance}
                  </span>
                  <span className="text-xs text-[#94A3B8]">·</span>
                  <span className="text-xs text-[#64748B]">
                    {t.overview.activeAccountsCount(assetAccounts.length)}
                  </span>
                </div>

                {loading && !forecast ? (
                  <div className="qg-skeleton h-10 w-56 rounded-xl" />
                ) : (
                  <div className="font-display text-4xl font-bold tracking-tight text-[#111317]">
                    <MoneyAmount
                      cents={startingBalanceCents}
                      currency={currency}
                      colorize={startingBalanceCents < 0}
                    />
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2.5 pt-0.5">
                  {hasDeficit && forecast?.summary.first_deficit_month ? (
                    <button
                      type="button"
                      onClick={() => onNavigate('forecast')}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 bg-[#FEF2F2] px-2.5 py-1 text-xs font-semibold text-[#DC2626] transition-colors hover:bg-red-100/70"
                    >
                      <AlertTriangle className="h-3.5 w-3.5" />
                      <span>
                        {t.overview.deficitAlertIn(
                          formatMonthLabel(forecast.summary.first_deficit_month),
                        )}
                      </span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onNavigate('forecast')}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[#FFF0E6] px-2.5 py-1 text-xs font-semibold text-[#D9480F] transition-colors hover:bg-[#FFE3D1]"
                    >
                      <span className="font-num">
                        {sixMonthDeltaCents !== 0
                          ? t.overview.sixMonthPositiveTrend(
                              formatCurrency(sixMonthDeltaCents, currency, {
                                masked: isPrivacyMasked,
                                showSign: true,
                              }),
                            )
                          : t.overview.sixMonthNeutralTrend}
                      </span>
                    </button>
                  )}
                </div>
              </div>

              <div className="lg:col-span-6">
                <HeroTrendCurve
                  values={trendSeries}
                  masked={isPrivacyMasked}
                  isDeficit={hasDeficit}
                  ariaLabel={t.overview.forecastHealthy}
                />
              </div>
            </div>
          </section>
        );

      case 'accounts_assets':
        return (
          <section
            key="accounts_assets"
            className={`qg-card rounded-2xl p-6 ${colSpanClass}`}
          >
            <div className="mb-4 flex items-center justify-between gap-2">
              <h2 className="font-display text-base font-semibold text-[#111317]">
                {t.overview.accountsAndAssets}
              </h2>
              <button
                type="button"
                onClick={() => onNavigate('ledger')}
                className="inline-flex items-center gap-1 text-xs font-semibold text-[#FF5500] transition-colors hover:text-[#D9480F]"
              >
                <span>{t.overview.viewStatement}</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>

            {loading && displayAccounts.length === 0 ? (
              <div className="grid gap-3 sm:grid-cols-2">
                {[0, 1, 2, 3].map((k) => (
                  <div key={k} className="qg-skeleton h-12 rounded-xl" />
                ))}
              </div>
            ) : displayAccounts.length === 0 ? (
              <div className="qg-well flex h-32 items-center justify-center rounded-xl text-xs text-[#64748B]">
                {t.overview.noAccountsYet}
              </div>
            ) : (
              <div className="grid gap-x-8 sm:grid-cols-2">
                {displayAccounts.map((acct) => {
                  const bal = balancesByAccountId[acct.id];
                  const cents = bal?.balance_cents ?? 0;
                  return (
                    <div
                      key={acct.id}
                      className="flex items-center justify-between gap-3 border-b border-[#F1F5F9] py-3.5 last:border-b-0"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-[#111317]">
                          {acct.name}
                        </p>
                        <p className="text-[11px] text-[#64748B]">
                          {t.enums.accountSubtype[acct.subtype]}
                          {acct.type === 'LIABILITY'
                            ? ` · ${cents >= 0 ? t.overview.owedLabel : t.overview.creditFavorLabel}`
                            : ''}
                        </p>
                      </div>
                      <div className="shrink-0 text-right text-sm font-semibold text-[#111317]">
                        <MoneyAmount
                          cents={cents}
                          currency={acct.currency}
                          colorize={acct.type === 'ASSET' && cents < 0}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        );

      case 'cards_summary':
        return (
          <section
            key="cards_summary"
            className={`qg-card flex flex-col justify-between rounded-2xl p-6 ${colSpanClass}`}
          >
            <div>
              <div className="mb-4 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-[#FFF0E6] text-[#FF5500]">
                    <CreditCard className="h-4 w-4" />
                  </div>
                  <h2 className="font-display text-base font-semibold text-[#111317]">
                    {t.overview.cardsAndNextBill}
                  </h2>
                </div>
                <button
                  type="button"
                  onClick={() => onNavigate('cards')}
                  className="inline-flex items-center gap-1 text-xs font-semibold text-[#FF5500] transition-colors hover:text-[#D9480F]"
                >
                  <span>{t.overview.manageCards}</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              </div>

              {cards.length === 0 ? (
                <div className="qg-well flex h-32 items-center justify-center rounded-xl px-4 text-center text-xs text-[#64748B]">
                  {t.overview.noCardsYet}
                </div>
              ) : (
                <div className="space-y-4">
                  {/* Interactive GPU-Accelerated Stacked Card Deck on Home */}
                  <CardDeck
                    cards={cards}
                    selectedCardId={selectedHomeCardId}
                    onSelectCard={setSelectedHomeCardId}
                    compact
                  />

                  <div className="qg-well space-y-2 rounded-xl px-4 py-3">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-xs text-[#64748B]">{t.overview.openBills}</span>
                      <MoneyAmount
                        cents={totalOpenCardBillsCents}
                        currency={currency}
                        className="font-display text-base font-bold text-[#111317]"
                      />
                    </div>
                    <div className="flex items-center justify-between gap-2 border-t border-[#E2E8F0] pt-2 text-xs">
                      <span className="text-[#64748B]">{t.overview.nextBillDue}</span>
                      {nextDueCard?.next_statement_due_date ? (
                        <span className="font-num font-medium text-[#111317]">
                          {formatDate(nextDueCard.next_statement_due_date)}
                        </span>
                      ) : null}
                    </div>
                    {nextDueCard ? (
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="truncate text-xs font-medium text-[#111317]">
                          {nextDueCard.name}
                        </span>
                        <MoneyAmount
                          cents={nextDueCard.next_statement_remaining_cents}
                          currency={nextDueCard.currency}
                          className="text-sm font-bold text-[#D9480F]"
                        />
                      </div>
                    ) : (
                      <p className="text-xs font-medium text-[#64748B]">
                        {t.overview.noUnpaidBills}
                      </p>
                    )}
                    <p className="font-num text-[11px] text-[#64748B]">
                      {t.overview.limitUsed(limitUsedPct)}
                    </p>
                  </div>
                </div>
              )}
            </div>
          </section>
        );

      case 'long_term_planning':
        return (
          <section key="long_term_planning" className="qg-card rounded-2xl p-6">
            <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-3">
                <h2 className="font-display text-base font-semibold text-[#111317]">
                  {t.overview.longTermPlanning}
                </h2>
                {bucketsData?.summary.is_configured ? (
                  <Badge
                    tone={
                      bucketsData.summary.max_abs_drift_bps <= 300
                        ? 'orange'
                        : bucketsData.summary.max_abs_drift_bps <= 1000
                          ? 'amber'
                          : 'danger'
                    }
                    className="font-num"
                  >
                    {bucketsData.summary.max_abs_drift_bps === 0
                      ? t.overview.allocationStatusOnTarget
                      : t.overview.allocationStatusDrift(
                          `±${formatPercentFromBps(bucketsData.summary.max_abs_drift_bps)}`,
                        )}
                  </Badge>
                ) : (
                  <Badge tone="neutral">{t.overview.allocationNotConfigured}</Badge>
                )}
              </div>

              <button
                type="button"
                onClick={() => onNavigate('buckets')}
                className="inline-flex items-center gap-1 text-xs font-semibold text-[#FF5500] transition-colors hover:text-[#D9480F]"
              >
                <span>{t.overview.bucketsAndGoalsLink}</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>

            {topGoals.length === 0 ? (
              <div className="qg-well flex flex-col items-center justify-center rounded-xl px-4 py-8 text-center">
                <Target className="mb-2 h-5 w-5 text-[#FF5500]" />
                <p className="text-xs text-[#64748B]">{t.overview.noGoalsPlanningHint}</p>
                <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => onNavigate('buckets')}
                    className="rounded-xl bg-[#FF5500] px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-[#E64D00]"
                  >
                    {t.overview.createGoalCta}
                  </button>
                  {!bucketsData?.summary.is_configured ? (
                    <button
                      type="button"
                      onClick={() => onNavigate('buckets')}
                      className="rounded-xl bg-[#FFF0E6] px-3.5 py-1.5 text-xs font-semibold text-[#D9480F] hover:bg-[#FFE3D1]"
                    >
                      {t.overview.configureBucketsCta}
                    </button>
                  ) : null}
                </div>
              </div>
            ) : (
              <div className="relative">
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute top-[9px] right-8 left-8 hidden h-[2px] bg-[#E2E8F0] md:block"
                />
                <div className="grid gap-6 md:grid-cols-3">
                  {topGoals.map((goal) => {
                    const progressPct = Math.min(100, goal.progress_bps / 100);
                    const isComplete = goal.projection_status === 'COMPLETED';
                    const targetText = goal.estimated_completion_month
                      ? formatMonthLabel(goal.estimated_completion_month)
                      : goal.target_date
                        ? formatDate(goal.target_date)
                        : null;

                    return (
                      <div key={goal.id} className="relative flex flex-col">
                        <div className="mb-3 flex items-center gap-2">
                          <span
                            className={`relative z-10 h-5 w-5 rounded-full border-2 transition-colors ${
                              isComplete
                                ? 'border-[#FF5500] bg-[#FF5500]'
                                : progressPct > 0
                                  ? 'border-[#FF5500] bg-white ring-4 ring-[#FFF0E6]'
                                  : 'border-[#CBD5E1] bg-white'
                            }`}
                          />
                          <span className="font-num text-xs font-semibold text-[#D9480F]">
                            {formatPercentFromBps(goal.progress_bps, { trimTrailingZeros: true })}
                          </span>
                        </div>

                        <p className="truncate text-sm font-semibold text-[#111317]">
                          {goal.name}
                        </p>
                        <p className="mt-0.5 text-xs text-[#64748B]">
                          {isComplete
                            ? t.overview.completedLabel
                            : targetText
                              ? t.overview.completeBy(targetText)
                              : t.goals.noTargetDate}
                        </p>

                        <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-[#F1F5F9]">
                          <div
                            className="h-full rounded-full bg-[#FF5500] transition-all"
                            style={{ width: `${progressPct}%` }}
                          />
                        </div>
                        <div className="mt-1.5 flex items-center justify-between text-[11px] text-[#64748B]">
                          <MoneyAmount
                            cents={goal.current_cents}
                            currency={goal.currency}
                            className="font-medium text-[#111317]"
                          />
                          <MoneyAmount cents={goal.target_cents} currency={goal.currency} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </section>
        );

      case 'yield_simulator':
        return (
          <YieldSimulatorCard
            key="yield_simulator"
            startingBalanceCents={startingBalanceCents}
            currency={currency}
            onInvestNow={() => onNavigate('ledger')}
            onReviewPlan={() => onNavigate('buckets')}
          />
        );

      case 'recent_activity':
        return (
          <section key="recent_activity" className="qg-card rounded-2xl p-6">
            <div className="mb-4 flex items-center justify-between gap-2">
              <h2 className="font-display text-base font-semibold text-[#111317]">
                {t.overview.recentActivity}
              </h2>
              <button
                type="button"
                onClick={() => onNavigate('ledger')}
                className="inline-flex items-center gap-1 text-xs font-semibold text-[#FF5500] transition-colors hover:text-[#D9480F]"
              >
                <span>{t.overview.viewFullLedger}</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>

            {recentTransactions.length === 0 ? (
              <div className="qg-well flex h-24 items-center justify-center rounded-xl text-xs text-[#64748B]">
                {t.overview.noTransactionsYet}
              </div>
            ) : (
              <div className="divide-y divide-[#F1F5F9]">
                {recentTransactions.map((tx) => {
                  const volumeCents = tx.entries
                    .filter((entry) => entry.amount_cents > 0)
                    .reduce((sum, entry) => sum + entry.amount_cents, 0);
                  const legsSummary = tx.entries
                    .slice(0, 2)
                    .map((e) => accountNameMap.get(e.account_id)?.name ?? '')
                    .filter(Boolean)
                    .join(' → ');

                  return (
                    <div
                      key={tx.id}
                      className="flex flex-wrap items-center justify-between gap-3 py-3 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-[#111317]">{tx.description}</span>
                          {tx.reversal_of_transaction_id ? (
                            <Badge tone="amber">{t.overview.reversalBadge}</Badge>
                          ) : null}
                          <VisibilityBadge visibility={tx.visibility} />
                        </div>
                        <p className="mt-0.5 truncate text-[11px] text-[#64748B]">
                          <span className="font-num">{formatDate(tx.effective_date)}</span>
                          {legsSummary ? ` · ${legsSummary}` : ''}
                        </p>
                      </div>
                      <div className="shrink-0 font-semibold text-[#111317]">
                        <MoneyAmount cents={volumeCents} currency={tx.currency} />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        );
    }
  };

  // Build ordered dynamic layout nodes, pairing adjacent accounts_assets + cards_summary in a 12-col row
  const renderedBlocks: ReactNode[] = [];
  for (let i = 0; i < orderedVisibleIds.length; i += 1) {
    const curr = orderedVisibleIds[i]!;
    const next = orderedVisibleIds[i + 1];
    if (
      (curr === 'accounts_assets' && next === 'cards_summary') ||
      (curr === 'cards_summary' && next === 'accounts_assets')
    ) {
      renderedBlocks.push(
        <div key={`pair-${curr}-${next}`} className="grid gap-6 lg:grid-cols-12">
          {renderModule(curr, curr === 'accounts_assets' ? 'lg:col-span-7' : 'lg:col-span-5')}
          {renderModule(next, next === 'accounts_assets' ? 'lg:col-span-7' : 'lg:col-span-5')}
        </div>,
      );
      i += 1;
    } else {
      renderedBlocks.push(renderModule(curr));
    }
  }

  return (
    <div className="space-y-6">
      {/* Top Row: Calm Header + Clean Action Pills */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h1 className="font-display text-2xl font-bold tracking-tight text-[#111317]">
            {t.overview.title}
          </h1>
          <button
            type="button"
            onClick={() => void loadOverview()}
            disabled={loading}
            aria-label={t.common.refresh}
            title={t.common.refresh}
            className="rounded-lg p-1.5 text-[#64748B] transition-colors hover:bg-white hover:text-[#111317] disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin text-[#FF5500]' : ''}`} />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => onNavigate('ledger')}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#E64D00]"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{t.overview.newDepositCta.replace(/^\+\s*/, '')}</span>
          </button>

          {isSimulatorVisible ? (
            <button
              type="button"
              onClick={scrollToSimulator}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[#FFD8BF] bg-white px-3.5 py-2 text-xs font-semibold text-[#D9480F] transition-colors hover:bg-[#FFF0E6]"
            >
              <Calculator className="h-3.5 w-3.5" />
              <span>{t.overview.simulatorCta}</span>
            </button>
          ) : null}

          <button
            type="button"
            onClick={() => onNavigate('cards')}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[#FFD8BF] bg-white px-3.5 py-2 text-xs font-semibold text-[#D9480F] transition-colors hover:bg-[#FFF0E6]"
          >
            <ShoppingBag className="h-3.5 w-3.5" />
            <span>{t.overview.newPurchaseCta}</span>
          </button>
        </div>
      </div>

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

      {errorMsg ? (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-red-200 bg-[#FEF2F2] px-4 py-3 text-xs text-[#DC2626]"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      ) : null}

      {/* Phase 7A: Family Collaborative Review Inbox Strip (renders in FAMILY workspaces when items need review) */}
      {activeWorkspace.type === 'FAMILY' &&
      reviewInboxSummary &&
      reviewInboxSummary.needs_review_count + reviewInboxSummary.flagged_count > 0 ? (
        <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#FFD8BF] bg-[#FFF8F3] px-4 py-3.5 sm:px-5">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#FF5500] text-white shadow-xs">
              <Inbox className="h-4.5 w-4.5" />
            </div>
            <div className="min-w-0">
              <p className="font-display text-sm font-bold text-[#111317]">
                {t.familyInbox.overviewBannerTitle}
              </p>
              <p className="text-xs text-[#475569]">
                {t.familyInbox.overviewBannerCounts(
                  reviewInboxSummary.needs_review_count,
                  reviewInboxSummary.flagged_count,
                )}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => onNavigate('ledger')}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#E04B00]"
          >
            <span>{t.familyInbox.overviewBannerCta}</span>
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
        </section>
      ) : null}

      {/* Phase 6B: Contextual Salary Sorter Banner (renders ONLY when a PENDING salary deposit exists) */}
      {paydayData && paydayData.suggestions.length > 0 ? (
        <PaydaySuggestionBanner
          workspaceId={activeWorkspace.id}
          suggestions={paydayData.suggestions}
          canWrite={canWrite}
          onOpenModal={setActivePaydaySuggestion}
          onDismissed={() => {
            setToastMsg(t.intelligence.paydaySorter.dismissedToast);
            void loadOverview();
          }}
          onError={setErrorMsg}
        />
      ) : null}

      {/* Phase 6A: Calm Proactive Alerts Strip (renders ONLY when active alerts exist) */}
      {reconciliationOverview && reconciliationOverview.alerts.length > 0 ? (
        <section className="qg-card rounded-2xl p-4 sm:p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <BellRing className="h-4 w-4 text-[#FF5500]" />
              <h2 className="font-display text-sm font-semibold text-[#111317]">
                {t.intelligence.alertsStripTitle}
              </h2>
              <Badge tone="orange">
                {t.intelligence.alertsCountBadge(reconciliationOverview.alerts.length)}
              </Badge>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('intelligence')}
              className="inline-flex items-center gap-1 text-xs font-semibold text-[#FF5500] transition-colors hover:text-[#D9480F]"
            >
              <span>{t.intelligence.safeToSpendOpenHubCta}</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="grid gap-2.5 md:grid-cols-2">
            {reconciliationOverview.alerts.map((alert) => {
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
                  className={`flex items-start justify-between gap-3 rounded-xl border px-3.5 py-2.5 ${
                    alert.severity === 'HIGH'
                      ? 'border-red-200 bg-[#FEF2F2]'
                      : alert.severity === 'MEDIUM'
                        ? 'border-amber-200 bg-amber-50'
                        : 'border-[#FFD8BF] bg-[#FFF0E6]/50'
                  }`}
                >
                  <div className="min-w-0 space-y-0.5">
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
                    onClick={() => onNavigate(alert.target_tab)}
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

      {/* Phase 6A: Calm "Livre para Gastar" (Safe-to-Spend) Expandable Breakdown Card */}
      {reconciliationOverview?.safe_to_spend ? (
        <section className="qg-card rounded-2xl p-5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#FFF0E6] text-[#FF5500]">
                <Wallet className="h-5 w-5" />
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="font-display text-sm font-semibold text-[#111317]">
                    {t.intelligence.safeToSpendTitle}
                  </h2>
                  <Badge
                    tone={safeToSpendStatusTone(reconciliationOverview.safe_to_spend.status)}
                  >
                    {t.intelligence.safeToSpendStatus[
                      reconciliationOverview.safe_to_spend.status
                    ]}
                  </Badge>
                </div>
                <p className="text-xs text-[#64748B]">
                  {t.intelligence.safeToSpendSubtitle(
                    formatMonthLabel(reconciliationOverview.safe_to_spend.month),
                  )}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-4">
              <div className="font-display text-2xl font-bold tracking-tight text-[#111317]">
                <MoneyAmount
                  cents={reconciliationOverview.safe_to_spend.safe_to_spend_cents}
                  currency={reconciliationOverview.safe_to_spend.currency}
                  colorize={reconciliationOverview.safe_to_spend.safe_to_spend_cents < 0}
                />
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  aria-expanded={safeBreakdownExpanded}
                  onClick={() => setSafeBreakdownExpanded((prev) => !prev)}
                  className="inline-flex items-center gap-1 rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] px-3 py-1.5 text-xs font-semibold text-[#475569] transition-colors hover:border-[#FFD8BF] hover:bg-[#FFF0E6] hover:text-[#D9480F]"
                >
                  <span>
                    {safeBreakdownExpanded
                      ? t.intelligence.safeToSpendCollapseCta
                      : t.intelligence.safeToSpendExpandCta}
                  </span>
                  {safeBreakdownExpanded ? (
                    <ChevronUp className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5" />
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => onNavigate('intelligence')}
                  className="inline-flex items-center gap-1 text-xs font-semibold text-[#FF5500] transition-colors hover:text-[#D9480F]"
                >
                  <span>{t.intelligence.safeToSpendOpenHubCta}</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </div>

          {safeBreakdownExpanded ? (
            <div className="mt-4 grid gap-2.5 border-t border-[#F1F5F9] pt-4 sm:grid-cols-2 lg:grid-cols-6">
              <div className="qg-well rounded-xl px-3.5 py-2.5">
                <p className="text-[11px] text-[#64748B]">
                  {t.intelligence.safeToSpendFormulaLiquid}
                </p>
                <MoneyAmount
                  cents={reconciliationOverview.safe_to_spend.liquid_cash_cents}
                  currency={reconciliationOverview.safe_to_spend.currency}
                  className="mt-1 text-sm font-bold text-[#111317]"
                />
              </div>
              <div className="qg-well rounded-xl px-3.5 py-2.5">
                <p className="text-[11px] text-[#64748B]">
                  − {t.intelligence.safeToSpendFormulaRecurring}
                </p>
                <MoneyAmount
                  cents={reconciliationOverview.safe_to_spend.pending_recurring_bills_cents}
                  currency={reconciliationOverview.safe_to_spend.currency}
                  className="mt-1 text-sm font-semibold text-[#475569]"
                />
              </div>
              <div className="qg-well rounded-xl px-3.5 py-2.5">
                <p className="text-[11px] text-[#64748B]">
                  − {t.intelligence.safeToSpendFormulaSubscriptions}
                </p>
                <MoneyAmount
                  cents={reconciliationOverview.safe_to_spend.pending_subscriptions_cents}
                  currency={reconciliationOverview.safe_to_spend.currency}
                  className="mt-1 text-sm font-semibold text-[#475569]"
                />
              </div>
              <div className="qg-well rounded-xl px-3.5 py-2.5">
                <p className="text-[11px] text-[#64748B]">
                  − {t.intelligence.safeToSpendFormulaCards}
                </p>
                <MoneyAmount
                  cents={reconciliationOverview.safe_to_spend.open_card_statements_cents}
                  currency={reconciliationOverview.safe_to_spend.currency}
                  className="mt-1 text-sm font-semibold text-[#475569]"
                />
              </div>
              <div className="qg-well rounded-xl px-3.5 py-2.5">
                <p className="text-[11px] text-[#64748B]">
                  − {t.intelligence.safeToSpendFormulaBuckets}
                </p>
                <MoneyAmount
                  cents={reconciliationOverview.safe_to_spend.planned_bucket_contributions_cents}
                  currency={reconciliationOverview.safe_to_spend.currency}
                  className="mt-1 text-sm font-semibold text-[#475569]"
                />
              </div>
              <div
                className={`rounded-xl border px-3.5 py-2.5 ${
                  reconciliationOverview.safe_to_spend.safe_to_spend_cents < 0
                    ? 'border-red-200 bg-[#FEF2F2]'
                    : 'border-[#FFD8BF] bg-[#FFF0E6]'
                }`}
              >
                <p
                  className={`text-[11px] font-semibold ${
                    reconciliationOverview.safe_to_spend.safe_to_spend_cents < 0
                      ? 'text-[#DC2626]'
                      : 'text-[#D9480F]'
                  }`}
                >
                  = {t.intelligence.safeToSpendFormulaResult}
                </p>
                <MoneyAmount
                  cents={reconciliationOverview.safe_to_spend.safe_to_spend_cents}
                  currency={reconciliationOverview.safe_to_spend.currency}
                  colorize={reconciliationOverview.safe_to_spend.safe_to_spend_cents < 0}
                  className="mt-1 text-sm font-bold text-[#111317]"
                />
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      {renderedBlocks.length > 0 ? (
        renderedBlocks
      ) : (
        <div className="qg-card flex flex-col items-center justify-center rounded-2xl px-6 py-14 text-center">
          <div className="mb-3 rounded-2xl bg-[#FFF0E6] p-3 text-[#FF5500]">
            <LayoutGrid className="h-6 w-6" />
          </div>
          <h2 className="font-display text-sm font-semibold text-[#111317]">
            {t.overview.allModulesHiddenTitle}
          </h2>
          <p className="mt-1 max-w-md text-xs text-[#64748B]">{t.overview.allModulesHiddenBody}</p>
          <button
            type="button"
            onClick={onOpenProfile}
            className="mt-4 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white hover:bg-[#E64D00]"
          >
            {t.overview.customizeHomeCta}
          </button>
        </div>
      )}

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
          void loadOverview();
        }}
        onDismissed={() => {
          setToastMsg(t.intelligence.paydaySorter.dismissedToast);
          void loadOverview();
        }}
        onNavigateBuckets={() => onNavigate('buckets')}
      />
    </div>
  );
}

function HeroTrendCurve({
  values,
  masked,
  isDeficit,
  ariaLabel,
}: {
  values: number[];
  masked: boolean;
  isDeficit: boolean;
  ariaLabel: string;
}) {
  const width = 420;
  const height = 104;
  const padX = 12;
  const padTop = 14;
  const padBottom = 10;

  const series = masked ? [50, 54, 52, 58, 56, 63, 68] : values.length >= 2 ? values : [0, 0];
  const minVal = Math.min(...series);
  const maxVal = Math.max(...series);
  const span = Math.max(1, maxVal - minVal);

  const points = series.map((v, idx) => {
    const x = padX + (idx * (width - padX * 2)) / Math.max(1, series.length - 1);
    const norm = maxVal === minVal ? 0.5 : (v - minVal) / span;
    const y = padTop + (1 - norm) * (height - padTop - padBottom);
    return { x, y };
  });

  let linePath = '';
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i]!;
    if (i === 0) {
      linePath = `M ${p.x.toFixed(1)} ${p.y.toFixed(1)}`;
    } else {
      const prev = points[i - 1]!;
      const cpX = ((prev.x + p.x) / 2).toFixed(1);
      linePath += ` C ${cpX} ${prev.y.toFixed(1)}, ${cpX} ${p.y.toFixed(1)}, ${p.x.toFixed(1)} ${p.y.toFixed(1)}`;
    }
  }

  const firstPt = points[0]!;
  const lastPt = points[points.length - 1]!;
  const areaPath = `${linePath} L ${lastPt.x.toFixed(1)} ${height} L ${firstPt.x.toFixed(1)} ${height} Z`;
  const strokeColor = isDeficit && !masked ? '#DC2626' : '#FF5500';

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="h-24 w-full select-none"
      role="img"
      aria-label={ariaLabel}
    >
      <defs>
        <linearGradient id="qgHeroOrangeFill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={strokeColor} stopOpacity="0.22" />
          <stop offset="100%" stopColor={strokeColor} stopOpacity="0.01" />
        </linearGradient>
      </defs>
      <path d={areaPath} fill="url(#qgHeroOrangeFill)" />
      <path
        d={linePath}
        fill="none"
        stroke={strokeColor}
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle
        cx={lastPt.x}
        cy={lastPt.y}
        r={4.5}
        fill={strokeColor}
        stroke="var(--bg-surface)"
        strokeWidth="2"
      />
    </svg>
  );
}
