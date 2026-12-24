import {
  AlertTriangle,
  CalendarDays,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CreditCard,
  Layers,
  Palette,
  Plus,
  Receipt,
  RefreshCw,
  Repeat,
  ShoppingBag,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { api } from '../api/client';
import {
  CARD_SKINS,
  type Account,
  type AccountBalanceResponse,
  type CardSkin,
  type CardStatement,
  type CreditCardSummary,
  type InstallmentPlanDetail,
  type MonthlyInvoiceCardEntry,
  type MonthlyInvoiceSummary,
  type RecurringCashflowItem,
} from '../api/types';
import {
  Badge,
  InstallmentStatusBadge,
  VisibilityBadge,
} from '../components/Badge';
import { CardDeck } from '../components/CardDeck';
import { CARD_SKIN_THEMES, resolveCardSkin } from '../components/GraphicalCreditCard';
import { MoneyAmount } from '../components/MoneyAmount';
import { useAuth } from '../context/AuthContext';
import { useI18n } from '../i18n/I18nContext';
import { getTodayIsoDate } from '../lib/dates';
import { CreditPlansPanel } from './cards/CreditPlansPanel';
import { InvoiceDetailModal, invoiceStatusTone } from './cards/InvoiceDetailModal';
import { NewCardModal } from './cards/NewCardModal';
import { NewPurchaseModal } from './cards/NewPurchaseModal';
import { PayStatementModal } from './cards/PayStatementModal';

export function CardsView() {
  const { activeWorkspace, canWrite } = useAuth();
  const { t, formatDate, formatMonthLabel, formatApiError } = useI18n();

  const currentYearMonth = getTodayIsoDate().slice(0, 7);

  const [cards, setCards] = useState<CreditCardSummary[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [assetBalances, setAssetBalances] = useState<Record<string, AccountBalanceResponse>>({});
  const [selectedCardId, setSelectedCardId] = useState<string | null>(null);

  // Horizontal Monthly Invoices Carousel
  const [invoiceScope, setInvoiceScope] = useState<'ALL' | 'SELECTED'>('ALL');
  const [invoices, setInvoices] = useState<MonthlyInvoiceSummary[]>([]);
  const [invoicesCurrency, setInvoicesCurrency] = useState('BRL');
  const [loadingInvoices, setLoadingInvoices] = useState(false);
  const [selectedInvoiceMonth, setSelectedInvoiceMonth] = useState<string>(currentYearMonth);
  const [detailInvoice, setDetailInvoice] = useState<MonthlyInvoiceSummary | null>(null);

  // Selected card details & recurring commitments
  const [installmentPlans, setInstallmentPlans] = useState<InstallmentPlanDetail[]>([]);
  const [planFilter, setPlanFilter] = useState<'ACTIVE' | 'ALL'>('ACTIVE');
  const [expandedPlanIds, setExpandedPlanIds] = useState<Record<string, boolean>>({});
  const [recurringExpenses, setRecurringExpenses] = useState<RecurringCashflowItem[]>([]);

  // Appearance customization state
  const [skinDraft, setSkinDraft] = useState<CardSkin>('black');
  const [lastFourDraft, setLastFourDraft] = useState('');
  const [savingAppearance, setSavingAppearance] = useState(false);
  const [appearanceFeedback, setAppearanceFeedback] = useState<{
    tone: 'ok' | 'err';
    text: string;
  } | null>(null);

  const [loadingDeck, setLoadingDeck] = useState(true);
  const [loadingDetails, setLoadingDetails] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [plansRefreshTick, setPlansRefreshTick] = useState(0);

  // Modals
  const [showNewCardModal, setShowNewCardModal] = useState(false);
  const [showPurchaseModal, setShowPurchaseModal] = useState(false);
  const [payingTarget, setPayingTarget] = useState<{
    card: CreditCardSummary;
    statement: CardStatement;
  } | null>(null);

  const loadCardsAndAccounts = useCallback(async () => {
    if (!activeWorkspace) {
      return;
    }
    setLoadingDeck(true);
    setErrorMsg(null);
    try {
      const [cardsRes, accountsRes, recurringRes] = await Promise.all([
        api.listCards({ workspace_id: activeWorkspace.id }),
        api.listAccounts({ workspace_id: activeWorkspace.id }),
        api.listRecurringCashflows({ workspace_id: activeWorkspace.id }),
      ]);
      setCards(cardsRes.cards);
      setAccounts(accountsRes.accounts);
      setRecurringExpenses(
        recurringRes.items.filter((item) => item.direction === 'EXPENSE'),
      );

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

  const loadInvoicesCarousel = useCallback(async () => {
    if (!activeWorkspace) {
      return;
    }
    setLoadingInvoices(true);
    try {
      const res = await api.getCardInvoices({
        workspace_id: activeWorkspace.id,
        card_id: invoiceScope === 'SELECTED' && selectedCardId ? selectedCardId : undefined,
        months: 6,
      });
      setInvoices(res.invoices);
      setInvoicesCurrency(res.currency);
      setSelectedInvoiceMonth((prev) => {
        if (res.invoices.some((inv) => inv.month === prev)) {
          return prev;
        }
        return res.invoices[0]?.month ?? currentYearMonth;
      });
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setLoadingInvoices(false);
    }
  }, [activeWorkspace, invoiceScope, selectedCardId, currentYearMonth, formatApiError]);

  const loadCardInstallments = useCallback(
    async (cardId: string, status: 'ACTIVE' | 'ALL') => {
      setLoadingDetails(true);
      setErrorMsg(null);
      try {
        const instRes = await api.listCardInstallments(cardId, status);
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
    void loadInvoicesCarousel();
  }, [loadInvoicesCarousel]);

  useEffect(() => {
    if (selectedCardId) {
      void loadCardInstallments(selectedCardId, planFilter);
    } else {
      setInstallmentPlans([]);
    }
  }, [selectedCardId, planFilter, loadCardInstallments]);

  const selectedCard = useMemo(
    () => cards.find((c) => c.id === selectedCardId) ?? null,
    [cards, selectedCardId],
  );

  // Keep appearance draft synced with active card in deck
  useEffect(() => {
    if (selectedCard) {
      setSkinDraft(resolveCardSkin(selectedCard.skin));
      setLastFourDraft(selectedCard.last_four ?? '');
      setAppearanceFeedback(null);
    }
  }, [selectedCard]);

  const linkedLiabilityAccountIds = useMemo(
    () => new Set(cards.map((c) => c.liability_account_id)),
    [cards],
  );

  const assetAccounts = useMemo(
    () => accounts.filter((a) => a.type === 'ASSET' && !a.is_archived),
    [accounts],
  );

  const handleRefreshAll = async () => {
    await Promise.all([loadCardsAndAccounts(), loadInvoicesCarousel()]);
    if (selectedCardId) {
      await loadCardInstallments(selectedCardId, planFilter);
    }
    setPlansRefreshTick((n) => n + 1);
  };

  const handleSaveAppearance = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedCard) return;
    setAppearanceFeedback(null);

    const cleanedDigits = lastFourDraft.replace(/\D/g, '');
    if (cleanedDigits.length > 0 && cleanedDigits.length !== 4) {
      setAppearanceFeedback({ tone: 'err', text: t.cardsPhase3b.errLastFourInvalid });
      return;
    }

    setSavingAppearance(true);
    try {
      const updated = await api.updateCardAppearance(selectedCard.id, {
        skin: skinDraft,
        last_four: cleanedDigits.length === 4 ? cleanedDigits : null,
      });
      setCards((prev) =>
        prev.map((c) =>
          c.id === selectedCard.id
            ? {
                ...c,
                skin: updated.skin,
                last_four: updated.last_four,
                monthly_ceiling_cents: updated.monthly_ceiling_cents,
              }
            : c,
        ),
      );
      setAppearanceFeedback({ tone: 'ok', text: t.cardsPhase3b.appearanceSavedToast });
      void loadInvoicesCarousel();
    } catch (err) {
      setAppearanceFeedback({ tone: 'err', text: formatApiError(err) });
    } finally {
      setSavingAppearance(false);
    }
  };

  const handleQuickSkinClick = async (nextSkin: CardSkin) => {
    setSkinDraft(nextSkin);
    if (!selectedCard || !canWrite || savingAppearance) return;
    setAppearanceFeedback(null);
    // Instant optimistic preview on the card deck
    const prevSkin = selectedCard.skin;
    setCards((prev) =>
      prev.map((c) => (c.id === selectedCard.id ? { ...c, skin: nextSkin } : c)),
    );
    try {
      const updated = await api.updateCardAppearance(selectedCard.id, { skin: nextSkin });
      setCards((prev) =>
        prev.map((c) =>
          c.id === selectedCard.id ? { ...c, skin: updated.skin } : c,
        ),
      );
      void loadInvoicesCarousel();
    } catch (err) {
      setCards((prev) =>
        prev.map((c) => (c.id === selectedCard.id ? { ...c, skin: prevSkin } : c)),
      );
      setAppearanceFeedback({ tone: 'err', text: formatApiError(err) });
    }
  };

  const handlePayFromInvoiceModal = (entry: MonthlyInvoiceCardEntry, month: string) => {
    const cardObj = cards.find((c) => c.id === entry.card_id);
    if (!cardObj) return;
    const stmt: CardStatement = {
      id: entry.statement_id,
      statement_month: month,
      period_start_date: entry.closing_date,
      closing_date: entry.closing_date,
      due_date: entry.due_date,
      status: entry.status,
      total_cents: entry.total_cents,
      paid_cents: entry.paid_cents,
      remaining_cents: entry.remaining_cents,
      installment_count: 0,
    };
    setDetailInvoice(null);
    setPayingTarget({ card: cardObj, statement: stmt });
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
            disabled={loadingDeck || loadingDetails || loadingInvoices}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[#E2E8F0] bg-white px-3 py-2 text-xs font-medium text-[#475569] transition-colors hover:bg-[#F9FAFC] hover:text-[#111317] disabled:opacity-60"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${
                loadingDeck || loadingDetails || loadingInvoices
                  ? 'animate-spin text-[#FF5500]'
                  : ''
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

      {/* Card Deck & Customization Hero */}
      {loadingDeck && cards.length === 0 ? (
        <div className="qg-card flex h-56 items-center justify-center rounded-2xl text-xs text-[#64748B]">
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
          <section className="qg-card grid items-center gap-6 rounded-2xl p-6 lg:grid-cols-12">
            {/* Left: GPU-Accelerated Stacked Card Deck */}
            <div className="lg:col-span-6">
              <CardDeck
                cards={cards}
                selectedCardId={selectedCardId}
                onSelectCard={setSelectedCardId}
              />
              {cards.length > 1 ? (
                <p className="mt-2 text-center text-[11px] text-[#94A3B8]">
                  {t.cardsPhase3b.swipeOrArrowHint}
                </p>
              ) : null}
            </div>

            {/* Right: Selected Card Metrics & Skin Customizer */}
            {selectedCard ? (
              <div className="space-y-4 lg:col-span-6">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="font-display text-lg font-bold text-[#111317]">
                        {selectedCard.name}
                      </h2>
                      <VisibilityBadge visibility={selectedCard.visibility} />
                    </div>
                    <p className="font-num mt-0.5 text-xs text-[#64748B]">
                      {t.cards.closesDay(selectedCard.closing_day)} ·{' '}
                      {t.cards.dueDay(selectedCard.due_day)} · {selectedCard.currency}
                    </p>
                  </div>

                  <div className="text-right">
                    <span className="text-[11px] text-[#64748B]">
                      {t.cards.nextBillLabel}
                    </span>
                    <div className="font-display text-lg font-bold text-[#D9480F]">
                      <MoneyAmount
                        cents={selectedCard.next_statement_remaining_cents}
                        currency={selectedCard.currency}
                      />
                    </div>
                  </div>
                </div>

                {/* Quick Limit Metrics */}
                <div className="grid grid-cols-3 gap-2.5">
                  <div className="qg-well rounded-xl p-3">
                    <p className="text-[10px] text-[#64748B]">{t.cards.creditLimitLabel}</p>
                    <div className="mt-0.5 text-xs font-bold text-[#111317]">
                      <MoneyAmount
                        cents={selectedCard.credit_limit_cents}
                        currency={selectedCard.currency}
                      />
                    </div>
                  </div>
                  <div className="qg-well rounded-xl p-3">
                    <p className="text-[10px] text-[#64748B]">{t.cards.usedLimit}</p>
                    <div className="mt-0.5 text-xs font-bold text-[#D9480F]">
                      <MoneyAmount
                        cents={selectedCard.used_limit_cents}
                        currency={selectedCard.currency}
                      />
                    </div>
                  </div>
                  <div className="qg-well rounded-xl p-3">
                    <p className="text-[10px] text-[#64748B]">{t.cards.availableLabel}</p>
                    <div className="mt-0.5 text-xs font-bold text-[#111317]">
                      <MoneyAmount
                        cents={selectedCard.available_limit_cents}
                        currency={selectedCard.currency}
                        colorize={selectedCard.available_limit_cents < 0}
                      />
                    </div>
                  </div>
                </div>

                {/* Interactive Skin & Last-4 Customizer */}
                {canWrite ? (
                  <form
                    onSubmit={(e) => void handleSaveAppearance(e)}
                    className="qg-well space-y-3 rounded-xl p-4"
                  >
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-[#111317]">
                      <Palette className="h-3.5 w-3.5 text-[#FF5500]" />
                      <span>{t.cardsPhase3b.customizeTitle}</span>
                    </div>

                    {appearanceFeedback ? (
                      <div
                        role={appearanceFeedback.tone === 'err' ? 'alert' : 'status'}
                        className={`flex items-start gap-1.5 rounded-xl border px-3 py-2 text-[11px] ${
                          appearanceFeedback.tone === 'ok'
                            ? 'border-[#FFD8BF] bg-[#FFF0E6] text-[#D9480F]'
                            : 'border-red-200 bg-[#FEF2F2] text-[#DC2626]'
                        }`}
                      >
                        {appearanceFeedback.tone === 'ok' ? (
                          <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        ) : (
                          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        )}
                        <span>{appearanceFeedback.text}</span>
                      </div>
                    ) : null}

                    <div>
                      <span className="mb-1.5 block text-[11px] font-medium text-[#64748B]">
                        {t.cardsPhase3b.skinPickerLabel}
                      </span>
                      <div className="flex flex-wrap gap-1.5">
                        {CARD_SKINS.map((skinKey) => {
                          const selected = skinDraft === skinKey;
                          const swatch = CARD_SKIN_THEMES[skinKey].swatchColor;
                          return (
                            <button
                              key={skinKey}
                              type="button"
                              onClick={() => void handleQuickSkinClick(skinKey)}
                              aria-pressed={selected}
                              className={`inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[11px] font-semibold transition-all ${
                                selected
                                  ? 'border-[#FF5500] bg-[#FFF0E6] text-[#D9480F]'
                                  : 'border-[#E2E8F0] bg-white text-[#475569] hover:border-[#CBD5E1]'
                              }`}
                            >
                              <span
                                aria-hidden="true"
                                className="flex h-3.5 w-3.5 items-center justify-center rounded-full border border-black/10"
                                style={{ backgroundColor: swatch }}
                              >
                                {selected ? (
                                  <Check
                                    className={`h-2.5 w-2.5 ${
                                      CARD_SKIN_THEMES[skinKey].isLightSurface
                                        ? 'text-[#111317]'
                                        : 'text-white'
                                    }`}
                                  />
                                ) : null}
                              </span>
                              <span>{t.enums.cardSkin[skinKey]}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-end gap-2">
                      <div className="min-w-[140px] flex-1">
                        <label
                          htmlFor="card-appearance-last-four"
                          className="mb-1 block text-[11px] font-medium text-[#64748B]"
                        >
                          {t.cardsPhase3b.lastFourLabel}
                        </label>
                        <input
                          id="card-appearance-last-four"
                          type="text"
                          inputMode="numeric"
                          maxLength={4}
                          value={lastFourDraft}
                          onChange={(e) =>
                            setLastFourDraft(e.target.value.replace(/\D/g, '').slice(0, 4))
                          }
                          placeholder={t.cardsPhase3b.lastFourPlaceholder}
                          className="qg-input font-num w-full rounded-lg px-2.5 py-1.5 text-xs"
                        />
                      </div>

                      <button
                        type="submit"
                        disabled={savingAppearance}
                        className="rounded-xl bg-[#FF5500] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#E64D00] disabled:opacity-60"
                      >
                        {savingAppearance
                          ? t.cardsPhase3b.savingAppearanceCta
                          : t.cardsPhase3b.saveAppearanceCta}
                      </button>
                    </div>
                  </form>
                ) : null}
              </div>
            ) : null}
          </section>

          {/* HORIZONTAL MONTHLY INVOICES CAROUSEL */}
          <section className="qg-card space-y-4 rounded-2xl p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#FFF0E6] text-[#FF5500]">
                  <Receipt className="h-4 w-4" />
                </div>
                <div>
                  <h2 className="font-display text-sm font-semibold text-[#111317]">
                    {t.cardsPhase3b.invoicesTitle}
                  </h2>
                  <p className="text-xs text-[#64748B]">{t.cardsPhase3b.invoicesSubtitle}</p>
                </div>
              </div>

              <div className="inline-flex rounded-xl border border-[#E2E8F0] bg-[#F1F5F9] p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setInvoiceScope('ALL')}
                  className={`rounded-lg px-3 py-1 font-semibold transition-colors ${
                    invoiceScope === 'ALL'
                      ? 'bg-white text-[#111317] shadow-xs'
                      : 'text-[#64748B] hover:text-[#111317]'
                  }`}
                >
                  {t.cardsPhase3b.scopeAllCards}
                </button>
                <button
                  type="button"
                  onClick={() => setInvoiceScope('SELECTED')}
                  className={`rounded-lg px-3 py-1 font-semibold transition-colors ${
                    invoiceScope === 'SELECTED'
                      ? 'bg-white text-[#111317] shadow-xs'
                      : 'text-[#64748B] hover:text-[#111317]'
                  }`}
                >
                  {t.cardsPhase3b.scopeSelectedCard}
                </button>
              </div>
            </div>

            {loadingInvoices && invoices.length === 0 ? (
              <div className="qg-well flex h-32 items-center justify-center rounded-xl text-xs text-[#64748B]">
                {t.cardsPhase3b.loadingInvoices}
              </div>
            ) : (
              <div className="flex snap-x snap-mandatory gap-3 overflow-x-auto pb-2">
                {invoices.map((inv) => {
                  const isActive = inv.month === selectedInvoiceMonth;
                  return (
                    <button
                      key={inv.month}
                      type="button"
                      onClick={() => {
                        setSelectedInvoiceMonth(inv.month);
                        setDetailInvoice(inv);
                      }}
                      className={`flex w-[220px] shrink-0 snap-start flex-col justify-between rounded-2xl border p-4 text-left transition-all ${
                        isActive
                          ? 'border-[#FF5500] bg-[#FFF8F3] shadow-xs ring-1 ring-[#FF5500]/20'
                          : 'border-[#E2E8F0] bg-[#F9FAFC] hover:border-[#FFD8BF] hover:bg-white'
                      }`}
                    >
                      <div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-display text-sm font-bold text-[#111317]">
                            {formatMonthLabel(inv.month)}
                          </span>
                          <Badge tone={invoiceStatusTone(inv.status)}>
                            {t.enums.invoiceStatus[inv.status]}
                          </Badge>
                        </div>

                        <div className="font-display mt-3 text-lg font-bold text-[#111317]">
                          <MoneyAmount cents={inv.total_cents} currency={invoicesCurrency} />
                        </div>

                        {inv.remaining_cents > 0 ? (
                          <p className="mt-0.5 text-[11px] font-semibold text-[#D9480F]">
                            {t.cards.remainingLabel}:{' '}
                            <MoneyAmount
                              cents={inv.remaining_cents}
                              currency={invoicesCurrency}
                            />
                          </p>
                        ) : inv.total_cents === 0 ? (
                          <p className="mt-0.5 text-[11px] text-[#94A3B8]">
                            {t.cardsPhase3b.emptyInvoiceLabel}
                          </p>
                        ) : null}
                      </div>

                      <div className="mt-3 flex items-center justify-between border-t border-[#E2E8F0] pt-2.5 text-[11px]">
                        <span className="font-num text-[#64748B]">
                          {inv.earliest_due_date
                            ? t.cardsPhase3b.duePrefix(formatDate(inv.earliest_due_date))
                            : '—'}
                        </span>
                        <span className="font-semibold text-[#FF5500]">
                          {t.cardsPhase3b.openInvoiceDetailCta} →
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          {/* HORIZONTAL ACTIVE PARCELAS STRIP */}
          {selectedCard ? (
            <section className="qg-card space-y-4 rounded-2xl p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#FFF0E6] text-[#FF5500]">
                    <Layers className="h-4 w-4" />
                  </div>
                  <div>
                    <h2 className="font-display text-sm font-semibold text-[#111317]">
                      {t.cards.installmentsTitle} · {selectedCard.name}
                    </h2>
                    <p className="text-xs text-[#64748B]">{t.cardsPhase3b.parcelasStripHint}</p>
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
                <div className="qg-well flex h-32 items-center justify-center rounded-xl text-xs text-[#64748B]">
                  {t.cards.loadingInstallments}
                </div>
              ) : installmentPlans.length === 0 ? (
                <div className="qg-well flex h-32 flex-col items-center justify-center rounded-xl px-4 text-center text-xs text-[#64748B]">
                  <Layers className="mb-1.5 h-5 w-5 text-[#94A3B8]" />
                  <p>
                    {planFilter === 'ACTIVE'
                      ? t.cards.noInstallmentsActive
                      : t.cards.noInstallmentsAll}
                  </p>
                </div>
              ) : (
                <div className="flex snap-x snap-mandatory gap-3 overflow-x-auto pb-2">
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
                      <article
                        key={plan.id}
                        className="qg-well flex w-[290px] shrink-0 snap-start flex-col justify-between rounded-2xl p-4"
                      >
                        <div>
                          <div className="flex items-start justify-between gap-2">
                            <p className="truncate text-xs font-bold text-[#111317]">
                              {plan.description}
                            </p>
                            <InstallmentStatusBadge status={plan.status} />
                          </div>

                          <p className="font-num mt-0.5 text-[11px] text-[#64748B]">
                            {formatDate(plan.purchase_date)} ·{' '}
                            <MoneyAmount
                              cents={plan.total_cents}
                              currency={selectedCard.currency}
                            />
                          </p>

                          <div className="mt-3 space-y-1.5">
                            <div className="flex items-center justify-between text-xs">
                              <span className="font-num rounded-full border border-[#FFD8BF] bg-[#FFF0E6] px-2 py-0.5 text-[11px] font-semibold text-[#D9480F]">
                                {plan.paid_installments_count}/{plan.installment_count}
                              </span>
                              <span className="font-semibold text-[#111317]">
                                <MoneyAmount
                                  cents={firstUnpaidItem?.amount_cents ?? 0}
                                  currency={selectedCard.currency}
                                />
                                <span className="font-normal text-[#64748B]">/m</span>
                              </span>
                            </div>
                            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#E2E8F0]">
                              <div
                                className="h-full rounded-full bg-[#FF5500] transition-all"
                                style={{ width: `${progressPct}%` }}
                              />
                            </div>
                          </div>

                          <div className="mt-3 flex items-center justify-between text-[11px]">
                            <span className="text-[#64748B]">
                              {t.cards.colRemaining}:{' '}
                              <MoneyAmount
                                cents={plan.remaining_cents}
                                currency={selectedCard.currency}
                                className="font-semibold text-[#D9480F]"
                              />
                            </span>
                            <span className="font-num text-[#475569]">
                              {lastItem?.statement_month
                                ? formatMonthLabel(lastItem.statement_month)
                                : '—'}
                            </span>
                          </div>
                        </div>

                        <div className="mt-3 border-t border-[#E2E8F0] pt-2.5">
                          <button
                            type="button"
                            onClick={() => toggleExpandPlan(plan.id)}
                            className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#FF5500] hover:text-[#D9480F]"
                          >
                            {isExpanded ? (
                              <ChevronDown className="h-3.5 w-3.5" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5" />
                            )}
                            <span>
                              {isExpanded
                                ? t.cardsPhase3b.hideScheduleCta
                                : t.cardsPhase3b.expandScheduleCta}
                            </span>
                          </button>

                          {isExpanded ? (
                            <div className="mt-2 max-h-40 space-y-1 overflow-y-auto pr-1">
                              {plan.items.map((item) => (
                                <div
                                  key={item.id}
                                  className="flex items-center justify-between gap-2 rounded-lg bg-white px-2.5 py-1.5 text-[10px]"
                                >
                                  <span className="font-num font-medium text-[#475569]">
                                    {item.installment_number}/{item.total_installments} ·{' '}
                                    {formatMonthLabel(item.statement_month, true)}
                                  </span>
                                  <MoneyAmount
                                    cents={item.amount_cents}
                                    currency={selectedCard.currency}
                                    className="font-semibold text-[#111317]"
                                  />
                                </div>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </section>
          ) : null}

          {/* HORIZONTAL MONTHLY RECURRING COMMITMENTS STRIP */}
          <section className="qg-card space-y-3 rounded-2xl p-5">
            <div className="flex items-center gap-2.5">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#FFF0E6] text-[#FF5500]">
                <Repeat className="h-4 w-4" />
              </div>
              <div>
                <h2 className="font-display text-sm font-semibold text-[#111317]">
                  {t.cardsPhase3b.recurringStripTitle}
                </h2>
                <p className="text-xs text-[#64748B]">
                  {t.cardsPhase3b.recurringStripSubtitle}
                </p>
              </div>
            </div>

            {recurringExpenses.length === 0 ? (
              <div className="qg-well flex h-20 items-center justify-center rounded-xl px-4 text-center text-xs text-[#64748B]">
                {t.cardsPhase3b.noRecurringStrip}
              </div>
            ) : (
              <div className="flex snap-x snap-mandatory gap-3 overflow-x-auto pb-1">
                {recurringExpenses.map((item) => (
                  <div
                    key={item.id}
                    className="qg-well flex w-[220px] shrink-0 snap-start flex-col justify-between rounded-xl p-3.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <p className="truncate text-xs font-semibold text-[#111317]">
                        {item.name}
                      </p>
                      <VisibilityBadge visibility={item.visibility} />
                    </div>
                    <div className="mt-3 flex items-baseline justify-between gap-2">
                      <span className="inline-flex items-center gap-1 font-num text-[11px] text-[#64748B]">
                        <CalendarDays className="h-3 w-3 text-[#94A3B8]" />
                        {t.forecast.dayOfMonthShort(item.day_of_month)}
                      </span>
                      <MoneyAmount
                        cents={item.amount_cents}
                        currency={item.currency}
                        className="text-xs font-bold text-[#111317]"
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* CREDIT CONTAINMENT PLAN, CREDIT EXIT PLAN & SYNCED CARD NOTES */}
          <CreditPlansPanel
            workspace={activeWorkspace}
            canWrite={canWrite}
            cards={cards}
            selectedCard={selectedCard}
            targetMonth={selectedInvoiceMonth}
            refreshTrigger={plansRefreshTick}
            onPlansChanged={() => void loadCardsAndAccounts()}
          />
        </>
      )}

      {/* Modals */}
      <InvoiceDetailModal
        invoice={detailInvoice}
        currency={invoicesCurrency}
        canWrite={canWrite}
        onClose={() => setDetailInvoice(null)}
        onPayCardStatement={handlePayFromInvoiceModal}
      />

      <NewCardModal
        isOpen={showNewCardModal}
        onClose={() => setShowNewCardModal(false)}
        workspaceId={activeWorkspace.id}
        defaultCurrency={activeWorkspace.default_currency}
        accounts={accounts}
        linkedLiabilityAccountIds={linkedLiabilityAccountIds}
        onCreated={(newCardId) => {
          setSelectedCardId(newCardId);
          void handleRefreshAll();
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
          void handleRefreshAll();
        }}
      />

      <PayStatementModal
        isOpen={Boolean(payingTarget)}
        onClose={() => setPayingTarget(null)}
        card={payingTarget?.card ?? selectedCard}
        statement={payingTarget?.statement ?? null}
        assetAccounts={assetAccounts}
        balancesByAccountId={assetBalances}
        onPaid={() => {
          void handleRefreshAll();
        }}
      />
    </div>
  );
}
