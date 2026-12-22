import {
  AlertTriangle,
  CalendarDays,
  ChevronDown,
  ChevronRight,
  CreditCard,
  Layers,
  Plus,
  Receipt,
  RefreshCw,
  ShoppingBag,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';
import type {
  Account,
  AccountBalanceResponse,
  CardStatement,
  CreditCardSummary,
  InstallmentPlanDetail,
} from '../api/types';
import {
  InstallmentStatusBadge,
  StatementStatusBadge,
  VisibilityBadge,
} from '../components/Badge';
import { MoneyAmount } from '../components/MoneyAmount';
import { useAuth } from '../context/AuthContext';
import { formatIsoDateShort, formatYearMonthLabel } from '../lib/dates';
import { formatApiError } from '../lib/errors';
import { computePercentInt } from '../lib/money';
import { NewCardModal } from './cards/NewCardModal';
import { NewPurchaseModal } from './cards/NewPurchaseModal';
import { PayStatementModal } from './cards/PayStatementModal';

export function CardsView() {
  const { activeWorkspace, canWrite } = useAuth();

  const [cards, setCards] = useState<CreditCardSummary[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [assetBalances, setAssetBalances] = useState<Record<string, AccountBalanceResponse>>({});
  const [selectedCardId, setSelectedCardId] = useState<string | null>(null);

  const [statements, setStatements] = useState<CardStatement[]>([]);
  const [installmentPlans, setInstallmentPlans] = useState<InstallmentPlanDetail[]>([]);
  const [planFilter, setPlanFilter] = useState<'ACTIVE' | 'ALL'>('ACTIVE');
  const [expandedPlanIds, setExpandedPlanIds] = useState<Record<string, boolean>>({});

  const [loadingDeck, setLoadingDeck] = useState(true);
  const [loadingDetails, setLoadingDetails] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [showNewCardModal, setShowNewCardModal] = useState(false);
  const [showPurchaseModal, setShowPurchaseModal] = useState(false);
  const [payingStatement, setPayingStatement] = useState<CardStatement | null>(null);

  const loadCardsAndAccounts = useCallback(async () => {
    if (!activeWorkspace) {
      return;
    }
    setLoadingDeck(true);
    setErrorMsg(null);
    try {
      const [cardsRes, accountsRes] = await Promise.all([
        api.listCards({ workspace_id: activeWorkspace.id }),
        api.listAccounts({ workspace_id: activeWorkspace.id }),
      ]);
      setCards(cardsRes.cards);
      setAccounts(accountsRes.accounts);

      setSelectedCardId((prev) => {
        if (prev && cardsRes.cards.some((c) => c.id === prev)) {
          return prev;
        }
        return cardsRes.cards[0]?.id ?? null;
      });

      const activeAssets = accountsRes.accounts.filter(
        (a) => a.type === 'ASSET' && !a.is_archived,
      );
      const balancePairs = await Promise.all(
        activeAssets.map(async (acct) => {
          const bal = await api.getAccountBalance(acct.id);
          return [acct.id, bal] as const;
        }),
      );
      setAssetBalances(Object.fromEntries(balancePairs));
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setLoadingDeck(false);
    }
  }, [activeWorkspace]);

  const loadCardDetails = useCallback(
    async (cardId: string, status: 'ACTIVE' | 'ALL') => {
      setLoadingDetails(true);
      setErrorMsg(null);
      try {
        const [stmtRes, instRes] = await Promise.all([
          api.listCardStatements(cardId),
          api.listCardInstallments(cardId, status),
        ]);
        setStatements(stmtRes.statements);
        setInstallmentPlans(instRes.installment_plans);
      } catch (err) {
        setErrorMsg(formatApiError(err));
      } finally {
        setLoadingDetails(false);
      }
    },
    [],
  );

  useEffect(() => {
    void loadCardsAndAccounts();
  }, [loadCardsAndAccounts]);

  useEffect(() => {
    if (selectedCardId) {
      void loadCardDetails(selectedCardId, planFilter);
    } else {
      setStatements([]);
      setInstallmentPlans([]);
    }
  }, [selectedCardId, planFilter, loadCardDetails]);

  const selectedCard = useMemo(
    () => cards.find((c) => c.id === selectedCardId) ?? null,
    [cards, selectedCardId],
  );

  const linkedLiabilityAccountIds = useMemo(
    () => new Set(cards.map((c) => c.liability_account_id)),
    [cards],
  );

  const assetAccounts = useMemo(
    () => accounts.filter((a) => a.type === 'ASSET' && !a.is_archived),
    [accounts],
  );

  const handleRefreshAll = async () => {
    await loadCardsAndAccounts();
    if (selectedCardId) {
      await loadCardDetails(selectedCardId, planFilter);
    }
  };

  const toggleExpandPlan = (planId: string) => {
    setExpandedPlanIds((prev) => ({ ...prev, [planId]: !prev[planId] }));
  };

  if (!activeWorkspace) {
    return null;
  }

  return (
    <div className="space-y-6">
      {/* Header & Actions */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-100">
            Credit Cards &amp; Parcelas
          </h1>
          <p className="mt-0.5 text-xs text-slate-400">
            Monitor real-time credit limit utilization, monthly statements (faturas), and active
            installment schedules.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void handleRefreshAll()}
            disabled={loadingDeck || loadingDetails}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-[#111827] px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800/80 disabled:opacity-60"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${loadingDeck || loadingDetails ? 'animate-spin' : ''}`}
            />
            <span>Refresh</span>
          </button>

          <button
            type="button"
            disabled={!canWrite}
            onClick={() => setShowNewCardModal(true)}
            title={canWrite ? 'Register a new credit card' : 'VIEWER role is read-only'}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-[#151e31] px-3.5 py-2 text-xs font-semibold text-slate-100 transition-colors hover:border-emerald-500/50 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5 text-emerald-400" />
            <span>+ New Card</span>
          </button>

          <button
            type="button"
            disabled={!canWrite || cards.length === 0}
            onClick={() => setShowPurchaseModal(true)}
            title={
              !canWrite
                ? 'VIEWER role is read-only'
                : cards.length === 0
                  ? 'Register a card first'
                  : 'Log a single or installment card purchase'
            }
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <ShoppingBag className="h-3.5 w-3.5" />
            <span>+ New Card Purchase</span>
          </button>
        </div>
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

      {/* Visual Credit Card Deck */}
      {loadingDeck && cards.length === 0 ? (
        <div className="bank-surface flex h-44 items-center justify-center rounded-2xl text-xs text-slate-400">
          Loading credit card deck...
        </div>
      ) : cards.length === 0 ? (
        <div className="bank-surface flex flex-col items-center justify-center rounded-2xl px-6 py-14 text-center">
          <div className="mb-3 rounded-2xl border border-slate-700/80 bg-slate-800/60 p-3 text-slate-400">
            <CreditCard className="h-6 w-6" />
          </div>
          <h2 className="text-sm font-semibold text-slate-100">No credit cards registered</h2>
          <p className="mt-1 max-w-md text-xs text-slate-400">
            Create your first credit card with closing &amp; due dates to automatically track
            faturas, parcelas, and committed cash-flow projections.
          </p>
          {canWrite ? (
            <button
              type="button"
              onClick={() => setShowNewCardModal(true)}
              className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>+ New Card</span>
            </button>
          ) : null}
        </div>
      ) : (
        <>
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {cards.map((card) => {
              const isSelected = card.id === selectedCardId;
              const usedPct = computePercentInt(card.used_limit_cents, card.credit_limit_cents);
              const clampedPct = Math.min(100, usedPct);
              const isOverLimit = card.available_limit_cents < 0;
              const barColor =
                isOverLimit || usedPct >= 85
                  ? 'bg-rose-500'
                  : usedPct >= 60
                    ? 'bg-amber-400'
                    : 'bg-emerald-500';

              return (
                <button
                  key={card.id}
                  type="button"
                  onClick={() => setSelectedCardId(card.id)}
                  className={`group relative overflow-hidden rounded-2xl border p-5 text-left transition-all ${
                    isSelected
                      ? 'border-emerald-500/60 bg-gradient-to-br from-[#162238] via-[#111a2e] to-[#0d1525] shadow-lg shadow-emerald-950/30 ring-1 ring-emerald-500/30'
                      : 'border-slate-800/90 bg-gradient-to-br from-[#131b2c] to-[#0d1320] hover:border-slate-700'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <CreditCard
                          className={`h-4 w-4 shrink-0 ${
                            isSelected ? 'text-emerald-400' : 'text-slate-400'
                          }`}
                        />
                        <h3 className="truncate text-sm font-semibold text-slate-100">
                          {card.name}
                        </h3>
                      </div>
                      <p className="font-num mt-1 text-xs text-slate-400">
                        {card.last_four ? `•••• •••• •••• ${card.last_four}` : 'Virtual / No PAN'}
                      </p>
                    </div>
                    <VisibilityBadge visibility={card.visibility} />
                  </div>

                  {/* Limit Progress Bar */}
                  <div className="mt-5 space-y-1.5">
                    <div className="flex items-baseline justify-between text-xs">
                      <span className="text-slate-400">Used Limit</span>
                      <span className="font-num font-semibold text-slate-200">{usedPct}%</span>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800/90">
                      <div
                        className={`h-full rounded-full transition-all ${barColor}`}
                        style={{ width: `${clampedPct}%` }}
                      />
                    </div>
                    <div className="flex items-center justify-between text-[11px]">
                      <MoneyAmount
                        cents={card.used_limit_cents}
                        currency={card.currency}
                        className="font-semibold text-slate-100"
                      />
                      <span className="text-slate-400">
                        Avail:{' '}
                        <MoneyAmount
                          cents={card.available_limit_cents}
                          currency={card.currency}
                          colorize={isOverLimit}
                          className="font-medium text-slate-200"
                        />
                      </span>
                    </div>
                  </div>

                  {/* Cycle & Next Statement Footer */}
                  <div className="mt-4 flex items-center justify-between border-t border-slate-800/80 pt-3 text-[11px]">
                    <div className="font-num text-slate-400">
                      Closes <span className="text-slate-200">D{card.closing_day}</span> · Due{' '}
                      <span className="text-slate-200">D{card.due_day}</span>
                    </div>
                    <div className="text-right">
                      <span className="text-slate-400">Next bill: </span>
                      <MoneyAmount
                        cents={card.next_statement_remaining_cents}
                        currency={card.currency}
                        className="font-semibold text-amber-300"
                      />
                    </div>
                  </div>
                </button>
              );
            })}
          </div>

          {/* Selected Card Detail Panels */}
          {selectedCard ? (
            <div className="grid gap-6 lg:grid-cols-12">
              {/* Statements (Faturas) Panel */}
              <section className="bank-surface rounded-2xl p-5 lg:col-span-5">
                <div className="mb-4 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Receipt className="h-4 w-4 text-emerald-400" />
                    <div>
                      <h2 className="text-sm font-semibold text-slate-100">
                        Monthly Statements (Faturas)
                      </h2>
                      <p className="text-xs text-slate-400">
                        {selectedCard.name} · Closes day {selectedCard.closing_day}, due day{' '}
                        {selectedCard.due_day}
                      </p>
                    </div>
                  </div>
                </div>

                {loadingDetails ? (
                  <div className="bank-well flex h-44 items-center justify-center rounded-xl text-xs text-slate-400">
                    Loading statements...
                  </div>
                ) : statements.length === 0 ? (
                  <div className="bank-well flex h-44 flex-col items-center justify-center rounded-xl px-4 text-center text-xs text-slate-400">
                    <CalendarDays className="mb-2 h-5 w-5 text-slate-500" />
                    <p>No statements generated yet for this card.</p>
                    <p className="mt-1 text-[11px] text-slate-500">
                      Statements are created automatically when you log a card purchase.
                    </p>
                  </div>
                ) : (
                  <div className="space-y-3">
                    {statements.map((stmt) => {
                      const canPay = canWrite && stmt.remaining_cents > 0 && stmt.status !== 'PAID';
                      return (
                        <div key={stmt.id} className="bank-well rounded-xl p-3.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <div className="flex items-center gap-2">
                                <span className="text-sm font-semibold text-slate-100">
                                  {formatYearMonthLabel(stmt.statement_month)}
                                </span>
                                <StatementStatusBadge status={stmt.status} />
                              </div>
                              <p className="font-num mt-0.5 text-[11px] text-slate-400">
                                Closes {formatIsoDateShort(stmt.closing_date)} · Due{' '}
                                {formatIsoDateShort(stmt.due_date)}
                              </p>
                            </div>

                            {canPay ? (
                              <button
                                type="button"
                                onClick={() => setPayingStatement(stmt)}
                                className="rounded-lg bg-emerald-600/90 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-500"
                              >
                                Pay Statement
                              </button>
                            ) : null}
                          </div>

                          <div className="mt-3 grid grid-cols-3 gap-2 border-t border-slate-800/80 pt-2.5 text-[11px]">
                            <div>
                              <span className="text-slate-500">Total</span>
                              <div className="font-medium text-slate-200">
                                <MoneyAmount
                                  cents={stmt.total_cents}
                                  currency={selectedCard.currency}
                                />
                              </div>
                            </div>
                            <div>
                              <span className="text-slate-500">Paid</span>
                              <div className="font-medium text-emerald-300">
                                <MoneyAmount
                                  cents={stmt.paid_cents}
                                  currency={selectedCard.currency}
                                />
                              </div>
                            </div>
                            <div className="text-right">
                              <span className="text-slate-500">Remaining</span>
                              <div
                                className={`font-semibold ${
                                  stmt.remaining_cents > 0
                                    ? 'text-amber-300'
                                    : 'text-emerald-400'
                                }`}
                              >
                                <MoneyAmount
                                  cents={stmt.remaining_cents}
                                  currency={selectedCard.currency}
                                />
                              </div>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              {/* Active Parcelas (Installment Plans) Panel */}
              <section className="bank-surface rounded-2xl p-5 lg:col-span-7">
                <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Layers className="h-4 w-4 text-teal-400" />
                    <div>
                      <h2 className="text-sm font-semibold text-slate-100">
                        Installment Plans (Parcelas)
                      </h2>
                      <p className="text-xs text-slate-400">
                        Track progress, monthly parcela amount, and final billing month.
                      </p>
                    </div>
                  </div>

                  <div className="inline-flex rounded-lg border border-slate-800 bg-[#0b1120] p-0.5 text-xs">
                    <button
                      type="button"
                      onClick={() => setPlanFilter('ACTIVE')}
                      className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                        planFilter === 'ACTIVE'
                          ? 'bg-slate-800 text-slate-100'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      Active
                    </button>
                    <button
                      type="button"
                      onClick={() => setPlanFilter('ALL')}
                      className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                        planFilter === 'ALL'
                          ? 'bg-slate-800 text-slate-100'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      All Plans
                    </button>
                  </div>
                </div>

                {loadingDetails ? (
                  <div className="bank-well flex h-44 items-center justify-center rounded-xl text-xs text-slate-400">
                    Loading installment plans...
                  </div>
                ) : installmentPlans.length === 0 ? (
                  <div className="bank-well flex h-44 flex-col items-center justify-center rounded-xl px-4 text-center text-xs text-slate-400">
                    <Layers className="mb-2 h-5 w-5 text-slate-500" />
                    <p>
                      No {planFilter === 'ACTIVE' ? 'active' : ''} installment plans on this card.
                    </p>
                  </div>
                ) : (
                  <div className="overflow-x-auto rounded-xl border border-slate-800/80 bg-[#0c1322]">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead>
                        <tr className="border-b border-slate-800/90 text-[11px] uppercase tracking-wider text-slate-400">
                          <th className="px-3.5 py-2.5 font-medium">Purchase</th>
                          <th className="px-3.5 py-2.5 font-medium">Parcelas Progress</th>
                          <th className="px-3.5 py-2.5 text-right font-medium">Monthly</th>
                          <th className="px-3.5 py-2.5 text-right font-medium">Remaining</th>
                          <th className="px-3.5 py-2.5 text-right font-medium">End Month</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/70">
                        {installmentPlans.map((plan) => {
                          const isExpanded = Boolean(expandedPlanIds[plan.id]);
                          const firstUnpaidItem =
                            plan.items.find((it) => it.status !== 'PAID') ?? plan.items[0];
                          const lastItem = plan.items[plan.items.length - 1];
                          const progressPct =
                            plan.installment_count > 0
                              ? Math.min(
                                  100,
                                  Math.round(
                                    (plan.paid_installments_count / plan.installment_count) * 100,
                                  ),
                                )
                              : 0;

                          return (
                            <FragmentRow
                              key={plan.id}
                              plan={plan}
                              currency={selectedCard.currency}
                              isExpanded={isExpanded}
                              onToggle={() => toggleExpandPlan(plan.id)}
                              monthlyCents={firstUnpaidItem?.amount_cents ?? 0}
                              endMonth={lastItem?.statement_month ?? '—'}
                              progressPct={progressPct}
                            />
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </div>
          ) : null}
        </>
      )}

      {/* Modals */}
      <NewCardModal
        isOpen={showNewCardModal}
        onClose={() => setShowNewCardModal(false)}
        workspaceId={activeWorkspace.id}
        defaultCurrency={activeWorkspace.default_currency}
        accounts={accounts}
        linkedLiabilityAccountIds={linkedLiabilityAccountIds}
        onCreated={(newCardId) => {
          setSelectedCardId(newCardId);
          void loadCardsAndAccounts();
        }}
      />

      <NewPurchaseModal
        isOpen={showPurchaseModal}
        onClose={() => setShowPurchaseModal(false)}
        cards={cards}
        initialCardId={selectedCardId}
        accounts={accounts}
        onPurchased={(purchasedCardId) => {
          setSelectedCardId(purchasedCardId);
          void loadCardsAndAccounts();
          void loadCardDetails(purchasedCardId, planFilter);
        }}
      />

      <PayStatementModal
        isOpen={Boolean(payingStatement)}
        onClose={() => setPayingStatement(null)}
        card={selectedCard}
        statement={payingStatement}
        assetAccounts={assetAccounts}
        balancesByAccountId={assetBalances}
        onPaid={() => {
          void handleRefreshAll();
        }}
      />
    </div>
  );
}

function FragmentRow({
  plan,
  currency,
  isExpanded,
  onToggle,
  monthlyCents,
  endMonth,
  progressPct,
}: {
  plan: InstallmentPlanDetail;
  currency: string;
  isExpanded: boolean;
  onToggle: () => void;
  monthlyCents: number;
  endMonth: string;
  progressPct: number;
}) {
  return (
    <>
      <tr
        onClick={onToggle}
        className="cursor-pointer transition-colors hover:bg-slate-800/35"
      >
        <td className="px-3.5 py-3">
          <div className="flex items-start gap-2">
            <span className="mt-0.5 text-slate-400">
              {isExpanded ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )}
            </span>
            <div>
              <p className="font-medium text-slate-100">{plan.description}</p>
              <p className="font-num mt-0.5 text-[11px] text-slate-400">
                {formatIsoDateShort(plan.purchase_date)} · Total{' '}
                <MoneyAmount cents={plan.total_cents} currency={currency} />
              </p>
            </div>
          </div>
        </td>

        <td className="px-3.5 py-3">
          <div className="flex items-center gap-2">
            <span className="font-num rounded-full border border-teal-500/30 bg-teal-500/10 px-2 py-0.5 text-[11px] font-semibold text-teal-300">
              {plan.paid_installments_count}/{plan.installment_count}
            </span>
            <InstallmentStatusBadge status={plan.status} />
          </div>
          <div className="mt-1.5 h-1.5 w-28 overflow-hidden rounded-full bg-slate-800">
            <div
              className="h-full rounded-full bg-emerald-500 transition-all"
              style={{ width: `${progressPct}%` }}
            />
          </div>
        </td>

        <td className="whitespace-nowrap px-3.5 py-3 text-right font-medium text-slate-200">
          <MoneyAmount cents={monthlyCents} currency={currency} />
        </td>

        <td className="whitespace-nowrap px-3.5 py-3 text-right font-semibold text-amber-300">
          <MoneyAmount cents={plan.remaining_cents} currency={currency} />
        </td>

        <td className="font-num whitespace-nowrap px-3.5 py-3 text-right text-slate-300">
          {endMonth === '—' ? '—' : formatYearMonthLabel(endMonth)}
        </td>
      </tr>

      {isExpanded ? (
        <tr className="bg-[#090f1c]">
          <td colSpan={5} className="px-4 py-3">
            <div className="grid gap-1.5 sm:grid-cols-2">
              {plan.items.map((item) => (
                <div
                  key={item.id}
                  className="flex items-center justify-between gap-2 rounded-lg border border-slate-800/80 bg-[#0d1424] px-3 py-2 text-[11px]"
                >
                  <div className="flex items-center gap-2">
                    <span className="font-num rounded bg-slate-800 px-1.5 py-0.5 font-semibold text-slate-200">
                      {item.installment_number}/{item.total_installments}
                    </span>
                    <span className="text-slate-300">
                      {formatYearMonthLabel(item.statement_month)}
                    </span>
                    <span className="font-num text-slate-500">
                      (due {item.due_date})
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <MoneyAmount
                      cents={item.amount_cents}
                      currency={currency}
                      className="font-semibold text-slate-100"
                    />
                    <InstallmentStatusBadge status={item.status} />
                  </div>
                </div>
              ))}
            </div>
          </td>
        </tr>
      ) : null}
    </>
  );
}
