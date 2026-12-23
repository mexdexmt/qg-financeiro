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
import { useI18n } from '../i18n/I18nContext';
import { computePercentInt } from '../lib/money';
import { NewCardModal } from './cards/NewCardModal';
import { NewPurchaseModal } from './cards/NewPurchaseModal';
import { PayStatementModal } from './cards/PayStatementModal';

export function CardsView() {
  const { activeWorkspace, canWrite } = useAuth();
  const { t, formatDate, formatMonthLabel, formatApiError } = useI18n();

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
  }, [activeWorkspace, formatApiError]);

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
    [formatApiError],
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
        <div className="min-w-0">
          <h1 className="font-display text-2xl font-bold tracking-tight text-[#111317]">
            {t.cards.title}
          </h1>
          <p className="mt-0.5 text-xs text-[#64748B]">{t.cards.subtitle}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void handleRefreshAll()}
            disabled={loadingDeck || loadingDetails}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[#E2E8F0] bg-white px-3 py-2 text-xs font-medium text-[#475569] transition-colors hover:bg-[#F9FAFC] hover:text-[#111317] disabled:opacity-60"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${
                loadingDeck || loadingDetails ? 'animate-spin text-[#FF5500]' : ''
              }`}
            />
            <span>{t.common.refresh}</span>
          </button>

          <button
            type="button"
            disabled={!canWrite}
            onClick={() => setShowNewCardModal(true)}
            title={canWrite ? t.cards.newCardCta : t.common.readOnlyHint}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[#FFD8BF] bg-white px-3.5 py-2 text-xs font-semibold text-[#D9480F] transition-colors hover:bg-[#FFF0E6] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{t.cards.newCardCta.replace(/^\+\s*/, '')}</span>
          </button>

          <button
            type="button"
            disabled={!canWrite || cards.length === 0}
            onClick={() => setShowPurchaseModal(true)}
            title={!canWrite ? t.common.readOnlyHint : t.cards.newPurchaseCta}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-3.5 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#E64D00] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <ShoppingBag className="h-3.5 w-3.5" />
            <span>{t.cards.newPurchaseCta.replace(/^\+\s*/, '')}</span>
          </button>
        </div>
      </div>

      {errorMsg ? (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-red-200 bg-[#FEF2F2] px-4 py-3 text-xs text-[#DC2626]"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      ) : null}

      {/* Visual Credit Card Deck */}
      {loadingDeck && cards.length === 0 ? (
        <div className="qg-card flex h-44 items-center justify-center rounded-2xl text-xs text-[#64748B]">
          {t.cards.loadingDeck}
        </div>
      ) : cards.length === 0 ? (
        <div className="qg-card flex flex-col items-center justify-center rounded-2xl px-6 py-14 text-center">
          <div className="mb-3 rounded-2xl bg-[#FFF0E6] p-3 text-[#FF5500]">
            <CreditCard className="h-6 w-6" />
          </div>
          <h2 className="font-display text-sm font-semibold text-[#111317]">
            {t.cards.emptyTitle}
          </h2>
          <p className="mt-1 max-w-md text-xs text-[#64748B]">{t.cards.emptyBody}</p>
          {canWrite ? (
            <button
              type="button"
              onClick={() => setShowNewCardModal(true)}
              className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white hover:bg-[#E64D00]"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t.cards.newCardCta.replace(/^\+\s*/, '')}</span>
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
                  ? 'bg-[#DC2626]'
                  : usedPct >= 60
                    ? 'bg-[#FF8533]'
                    : 'bg-[#FF5500]';

              return (
                <button
                  key={card.id}
                  type="button"
                  onClick={() => setSelectedCardId(card.id)}
                  className={`relative overflow-hidden rounded-2xl border p-5 text-left transition-all ${
                    isSelected
                      ? 'border-[#FF5500] bg-white shadow-md shadow-[#FF5500]/10 ring-1 ring-[#FF5500]/25'
                      : 'border-[#E2E8F0] bg-white hover:border-[#CBD5E1] hover:shadow-sm'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <div
                          className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${
                            isSelected
                              ? 'bg-[#FFF0E6] text-[#FF5500]'
                              : 'bg-[#F1F5F9] text-[#475569]'
                          }`}
                        >
                          <CreditCard className="h-4 w-4" />
                        </div>
                        <h3 className="truncate text-sm font-semibold text-[#111317]">
                          {card.name}
                        </h3>
                      </div>
                      <p className="font-num mt-1.5 text-xs text-[#64748B]">
                        {card.last_four
                          ? `•••• •••• •••• ${card.last_four}`
                          : t.cards.virtualCardLabel}
                      </p>
                    </div>
                    <VisibilityBadge visibility={card.visibility} />
                  </div>

                  {/* Limit Progress Bar */}
                  <div className="mt-5 space-y-1.5">
                    <div className="flex items-baseline justify-between text-xs">
                      <span className="text-[#64748B]">{t.cards.usedLimit}</span>
                      <span className="font-num font-semibold text-[#111317]">{usedPct}%</span>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-[#F1F5F9]">
                      <div
                        className={`h-full rounded-full transition-all ${barColor}`}
                        style={{ width: `${clampedPct}%` }}
                      />
                    </div>
                    <div className="flex items-center justify-between text-[11px]">
                      <MoneyAmount
                        cents={card.used_limit_cents}
                        currency={card.currency}
                        className="font-semibold text-[#111317]"
                      />
                      <span className="text-[#64748B]">
                        {t.cards.availableLabel}:{' '}
                        <MoneyAmount
                          cents={card.available_limit_cents}
                          currency={card.currency}
                          colorize={isOverLimit}
                          className="font-medium text-[#111317]"
                        />
                      </span>
                    </div>
                  </div>

                  {/* Cycle & Next Statement Footer */}
                  <div className="mt-4 flex items-center justify-between border-t border-[#F1F5F9] pt-3 text-[11px]">
                    <div className="font-num text-[#64748B]">
                      {t.cards.closesDay(card.closing_day)} · {t.cards.dueDay(card.due_day)}
                    </div>
                    <div className="text-right">
                      <span className="text-[#64748B]">{t.cards.nextBillLabel}: </span>
                      <MoneyAmount
                        cents={card.next_statement_remaining_cents}
                        currency={card.currency}
                        className="font-semibold text-[#D9480F]"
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
              {/* Statements Panel */}
              <section className="qg-card rounded-2xl p-5 lg:col-span-5">
                <div className="mb-4 flex items-center gap-2.5">
                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#FFF0E6] text-[#FF5500]">
                    <Receipt className="h-4 w-4" />
                  </div>
                  <div className="min-w-0">
                    <h2 className="font-display text-sm font-semibold text-[#111317]">
                      {t.cards.statementsTitle}
                    </h2>
                    <p className="truncate text-xs text-[#64748B]">
                      {t.cards.statementsSubtitle(
                        selectedCard.name,
                        selectedCard.closing_day,
                        selectedCard.due_day,
                      )}
                    </p>
                  </div>
                </div>

                {loadingDetails ? (
                  <div className="qg-well flex h-44 items-center justify-center rounded-xl text-xs text-[#64748B]">
                    {t.cards.loadingStatements}
                  </div>
                ) : statements.length === 0 ? (
                  <div className="qg-well flex h-44 flex-col items-center justify-center rounded-xl px-4 text-center text-xs text-[#64748B]">
                    <CalendarDays className="mb-2 h-5 w-5 text-[#94A3B8]" />
                    <p className="font-medium text-[#111317]">{t.cards.noStatementsTitle}</p>
                    <p className="mt-1 text-[11px]">{t.cards.noStatementsBody}</p>
                  </div>
                ) : (
                  <div className="space-y-3">
                    {statements.map((stmt) => {
                      const canPay = canWrite && stmt.remaining_cents > 0 && stmt.status !== 'PAID';
                      return (
                        <div key={stmt.id} className="qg-well rounded-xl p-3.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <div className="flex items-center gap-2">
                                <span className="text-sm font-semibold text-[#111317]">
                                  {formatMonthLabel(stmt.statement_month)}
                                </span>
                                <StatementStatusBadge status={stmt.status} />
                              </div>
                              <p className="font-num mt-0.5 text-[11px] text-[#64748B]">
                                {t.cards.closesOn(formatDate(stmt.closing_date))} ·{' '}
                                {t.cards.dueOn(formatDate(stmt.due_date))}
                              </p>
                            </div>

                            {canPay ? (
                              <button
                                type="button"
                                onClick={() => setPayingStatement(stmt)}
                                className="rounded-lg bg-[#FF5500] px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#E64D00]"
                              >
                                {t.cards.payStatementCta}
                              </button>
                            ) : null}
                          </div>

                          <div className="mt-3 grid grid-cols-3 gap-2 border-t border-[#E2E8F0] pt-2.5 text-[11px]">
                            <div>
                              <span className="text-[#64748B]">{t.cards.totalLabel}</span>
                              <div className="font-medium text-[#111317]">
                                <MoneyAmount
                                  cents={stmt.total_cents}
                                  currency={selectedCard.currency}
                                />
                              </div>
                            </div>
                            <div>
                              <span className="text-[#64748B]">{t.cards.paidLabel}</span>
                              <div className="font-medium text-[#475569]">
                                <MoneyAmount
                                  cents={stmt.paid_cents}
                                  currency={selectedCard.currency}
                                />
                              </div>
                            </div>
                            <div className="text-right">
                              <span className="text-[#64748B]">{t.cards.remainingLabel}</span>
                              <div
                                className={`font-semibold ${
                                  stmt.remaining_cents > 0 ? 'text-[#D9480F]' : 'text-[#475569]'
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

              {/* Installments Panel */}
              <section className="qg-card rounded-2xl p-5 lg:col-span-7">
                <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#FFF0E6] text-[#FF5500]">
                      <Layers className="h-4 w-4" />
                    </div>
                    <div>
                      <h2 className="font-display text-sm font-semibold text-[#111317]">
                        {t.cards.installmentsTitle}
                      </h2>
                      <p className="text-xs text-[#64748B]">{t.cards.installmentsSubtitle}</p>
                    </div>
                  </div>

                  <div className="inline-flex rounded-lg border border-[#E2E8F0] bg-[#F1F5F9] p-0.5 text-xs">
                    <button
                      type="button"
                      onClick={() => setPlanFilter('ACTIVE')}
                      className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                        planFilter === 'ACTIVE'
                          ? 'bg-white text-[#111317] shadow-xs'
                          : 'text-[#64748B] hover:text-[#111317]'
                      }`}
                    >
                      {t.cards.filterActive}
                    </button>
                    <button
                      type="button"
                      onClick={() => setPlanFilter('ALL')}
                      className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                        planFilter === 'ALL'
                          ? 'bg-white text-[#111317] shadow-xs'
                          : 'text-[#64748B] hover:text-[#111317]'
                      }`}
                    >
                      {t.cards.filterAll}
                    </button>
                  </div>
                </div>

                {loadingDetails ? (
                  <div className="qg-well flex h-44 items-center justify-center rounded-xl text-xs text-[#64748B]">
                    {t.cards.loadingInstallments}
                  </div>
                ) : installmentPlans.length === 0 ? (
                  <div className="qg-well flex h-44 flex-col items-center justify-center rounded-xl px-4 text-center text-xs text-[#64748B]">
                    <Layers className="mb-2 h-5 w-5 text-[#94A3B8]" />
                    <p>
                      {planFilter === 'ACTIVE'
                        ? t.cards.noInstallmentsActive
                        : t.cards.noInstallmentsAll}
                    </p>
                  </div>
                ) : (
                  <div className="overflow-x-auto rounded-xl border border-[#E2E8F0] bg-white">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead>
                        <tr className="border-b border-[#E2E8F0] bg-[#F9FAFC] text-[11px] font-semibold text-[#64748B]">
                          <th className="px-3.5 py-2.5">{t.cards.colPurchase}</th>
                          <th className="px-3.5 py-2.5">{t.cards.colProgress}</th>
                          <th className="px-3.5 py-2.5 text-right">{t.cards.colMonthly}</th>
                          <th className="px-3.5 py-2.5 text-right">{t.cards.colRemaining}</th>
                          <th className="px-3.5 py-2.5 text-right">{t.cards.colEndMonth}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#F1F5F9]">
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
                            <InstallmentPlanRow
                              key={plan.id}
                              plan={plan}
                              currency={selectedCard.currency}
                              isExpanded={isExpanded}
                              onToggle={() => toggleExpandPlan(plan.id)}
                              monthlyCents={firstUnpaidItem?.amount_cents ?? 0}
                              endMonth={lastItem?.statement_month ?? null}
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

function InstallmentPlanRow({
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
  endMonth: string | null;
  progressPct: number;
}) {
  const { t, formatDate, formatMonthLabel } = useI18n();

  return (
    <>
      <tr
        onClick={onToggle}
        className="cursor-pointer transition-colors hover:bg-[#F9FAFC]"
      >
        <td className="px-3.5 py-3">
          <div className="flex items-start gap-2">
            <span className="mt-0.5 text-[#94A3B8]">
              {isExpanded ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )}
            </span>
            <div className="min-w-0">
              <p className="font-medium text-[#111317]">{plan.description}</p>
              <p className="font-num mt-0.5 text-[11px] text-[#64748B]">
                {formatDate(plan.purchase_date)} · {t.cards.totalLabel}{' '}
                <MoneyAmount cents={plan.total_cents} currency={currency} />
              </p>
            </div>
          </div>
        </td>

        <td className="px-3.5 py-3">
          <div className="flex items-center gap-2">
            <span className="font-num rounded-full border border-[#FFD8BF] bg-[#FFF0E6] px-2 py-0.5 text-[11px] font-semibold text-[#D9480F]">
              {plan.paid_installments_count}/{plan.installment_count}
            </span>
            <InstallmentStatusBadge status={plan.status} />
          </div>
          <div className="mt-1.5 h-1.5 w-24 overflow-hidden rounded-full bg-[#F1F5F9]">
            <div
              className="h-full rounded-full bg-[#FF5500] transition-all"
              style={{ width: `${progressPct}%` }}
            />
          </div>
        </td>

        <td className="whitespace-nowrap px-3.5 py-3 text-right font-medium text-[#111317]">
          <MoneyAmount cents={monthlyCents} currency={currency} />
        </td>

        <td className="whitespace-nowrap px-3.5 py-3 text-right font-semibold text-[#D9480F]">
          <MoneyAmount cents={plan.remaining_cents} currency={currency} />
        </td>

        <td className="font-num whitespace-nowrap px-3.5 py-3 text-right text-[#475569]">
          {endMonth ? formatMonthLabel(endMonth) : '—'}
        </td>
      </tr>

      {isExpanded ? (
        <tr className="bg-[#F9FAFC]">
          <td colSpan={5} className="px-4 py-3">
            <div className="grid gap-1.5 sm:grid-cols-2">
              {plan.items.map((item) => (
                <div
                  key={item.id}
                  className="flex items-center justify-between gap-2 rounded-lg border border-[#E2E8F0] bg-white px-3 py-2 text-[11px]"
                >
                  <div className="flex items-center gap-2">
                    <span className="font-num rounded bg-[#F1F5F9] px-1.5 py-0.5 font-semibold text-[#111317]">
                      {item.installment_number}/{item.total_installments}
                    </span>
                    <span className="font-medium text-[#111317]">
                      {formatMonthLabel(item.statement_month)}
                    </span>
                    <span className="font-num text-[#64748B]">
                      ({t.cards.dueShort(formatDate(item.due_date))})
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <MoneyAmount
                      cents={item.amount_cents}
                      currency={currency}
                      className="font-semibold text-[#111317]"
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
