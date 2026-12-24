import {
  AlertTriangle,
  CheckCircle2,
  NotebookPen,
  Pencil,
  Plus,
  ShieldAlert,
  SlidersHorizontal,
  Trash2,
  TrendingDown,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { api } from '../../api/client';
import type {
  ContainmentAlertStatus,
  ContainmentPlanResponse,
  CreditCardSummary,
  CreditExitPlanResponse,
  ExitPlanMonthPoint,
  NoteItem,
  Visibility,
  Workspace,
} from '../../api/types';
import { Badge, type BadgeTone } from '../../components/Badge';
import { ConfirmDeleteModal } from '../../components/ConfirmDeleteModal';
import { MoneyAmount } from '../../components/MoneyAmount';
import { MoneyInput } from '../../components/MoneyInput';
import { usePrivacy } from '../../context/PrivacyContext';
import { useI18n } from '../../i18n/I18nContext';
import { getTodayIsoDate } from '../../lib/dates';

export interface CreditPlansPanelProps {
  workspace: Workspace;
  canWrite: boolean;
  cards: CreditCardSummary[];
  selectedCard: CreditCardSummary | null;
  targetMonth: string;
  refreshTrigger: number;
  onPlansChanged: () => void;
}

function containmentBarHex(status: ContainmentAlertStatus): string {
  switch (status) {
    case 'SAFE':
      return '#FF8533';
    case 'WARNING':
      return '#FF5500';
    case 'EXCEEDED':
      return '#D9480F';
  }
}

function containmentBadgeTone(status: ContainmentAlertStatus): BadgeTone {
  switch (status) {
    case 'SAFE':
      return 'warm';
    case 'WARNING':
      return 'orange';
    case 'EXCEEDED':
      return 'danger';
  }
}

export function CreditPlansPanel({
  workspace,
  canWrite,
  cards,
  selectedCard,
  targetMonth,
  refreshTrigger,
  onPlansChanged,
}: CreditPlansPanelProps) {
  const { isPrivacyMasked } = usePrivacy();
  const { t, formatCurrency, formatDate, formatMonthLabel, formatPercentFromBps, formatApiError } =
    useI18n();

  const currency = selectedCard?.currency ?? workspace.default_currency;
  const defaultVis: Visibility = workspace.type === 'FAMILY' ? 'SHARED' : 'PRIVATE';

  // Containment state
  const [containment, setContainment] = useState<ContainmentPlanResponse | null>(null);
  const [editingContainment, setEditingContainment] = useState(false);
  const [globalCeilingCents, setGlobalCeilingCents] = useState(0);
  const [cardCeilingsDraft, setCardCeilingsDraft] = useState<Record<string, number>>({});
  const [containmentVis, setContainmentVis] = useState<Visibility>(defaultVis);
  const [savingContainment, setSavingContainment] = useState(false);
  const [containmentFeedback, setContainmentFeedback] = useState<{
    tone: 'ok' | 'err';
    text: string;
  } | null>(null);

  // Credit Exit Plan state
  const [exitPlan, setExitPlan] = useState<CreditExitPlanResponse | null>(null);
  const [editingExit, setEditingExit] = useState(false);
  const [monthlyCapCents, setMonthlyCapCents] = useState(0);
  const [targetMonths, setTargetMonths] = useState(6);
  const [startMonth, setStartMonth] = useState(targetMonth);
  const [exitVis, setExitVis] = useState<Visibility>(defaultVis);
  const [savingExit, setSavingExit] = useState(false);
  const [exitFeedback, setExitFeedback] = useState<{
    tone: 'ok' | 'err';
    text: string;
  } | null>(null);

  // Synced Card Notes state (source_type: 'card')
  const [cardNotes, setCardNotes] = useState<NoteItem[]>([]);
  const [loadingNotes, setLoadingNotes] = useState(false);
  const [notesError, setNotesError] = useState<string | null>(null);
  const [newNoteTitle, setNewNoteTitle] = useState('');
  const [newNoteContent, setNewNoteContent] = useState('');
  const [addingNote, setAddingNote] = useState(false);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [editNoteTitle, setEditNoteTitle] = useState('');
  const [editNoteContent, setEditNoteContent] = useState('');
  const [savingEditNote, setSavingEditNote] = useState(false);
  const [deleteNoteTarget, setDeleteNoteTarget] = useState<NoteItem | null>(null);
  const [deletingNote, setDeletingNote] = useState(false);
  const [deleteNoteError, setDeleteNoteError] = useState<string | null>(null);

  const sameCurrencyCards = useMemo(
    () => cards.filter((c) => !c.is_archived && c.currency === currency),
    [cards, currency],
  );

  const loadPlans = useCallback(async () => {
    try {
      const [contRes, exitRes] = await Promise.all([
        api.getContainmentPlan({
          workspace_id: workspace.id,
          month: targetMonth,
          currency,
        }),
        api.getCreditExitPlan({
          workspace_id: workspace.id,
          currency,
        }),
      ]);
      setContainment(contRes);
      setExitPlan(exitRes);
    } catch {
      // Non-blocking secondary cards
    }
  }, [workspace.id, targetMonth, currency]);

  const loadCardNotes = useCallback(async () => {
    if (!selectedCard) {
      setCardNotes([]);
      return;
    }
    setLoadingNotes(true);
    setNotesError(null);
    try {
      const res = await api.listNotes({
        workspace_id: workspace.id,
        source_type: 'card',
        source_id: selectedCard.id,
        limit: 50,
      });
      setCardNotes(res.items);
    } catch (err) {
      setNotesError(formatApiError(err));
    } finally {
      setLoadingNotes(false);
    }
  }, [workspace.id, selectedCard, formatApiError]);

  useEffect(() => {
    void loadPlans();
  }, [loadPlans, refreshTrigger]);

  useEffect(() => {
    setEditingNoteId(null);
    setNewNoteTitle('');
    setNewNoteContent('');
    void loadCardNotes();
  }, [loadCardNotes]);

  const openContainmentEditor = () => {
    setContainmentFeedback(null);
    setContainmentVis(containment?.plan?.visibility ?? defaultVis);
    setGlobalCeilingCents(
      isPrivacyMasked ? 0 : (containment?.plan?.global_monthly_ceiling_cents ?? 0),
    );
    const nextMap: Record<string, number> = {};
    for (const c of sameCurrencyCards) {
      nextMap[c.id] = isPrivacyMasked ? 0 : (c.monthly_ceiling_cents ?? 0);
    }
    setCardCeilingsDraft(nextMap);
    setEditingContainment(true);
  };

  const handleSaveContainment = async (e: FormEvent) => {
    e.preventDefault();
    setContainmentFeedback(null);
    if (globalCeilingCents <= 0) {
      setContainmentFeedback({ tone: 'err', text: t.cardsPhase3b.errGlobalCeilingPositive });
      return;
    }

    const eligibleCards = sameCurrencyCards.filter(
      (c) => !(containmentVis === 'SHARED' && c.visibility === 'PRIVATE'),
    );

    setSavingContainment(true);
    try {
      const res = await api.putContainmentPlan({
        workspace_id: workspace.id,
        visibility: containmentVis,
        currency,
        month: targetMonth,
        global_monthly_ceiling_cents: globalCeilingCents,
        card_ceilings: eligibleCards.map((c) => {
          const val = cardCeilingsDraft[c.id] ?? 0;
          return {
            card_id: c.id,
            monthly_ceiling_cents: val > 0 ? val : null,
          };
        }),
      });
      setContainment(res);
      setEditingContainment(false);
      setContainmentFeedback({ tone: 'ok', text: t.cardsPhase3b.containmentSavedToast });
      onPlansChanged();
    } catch (err) {
      setContainmentFeedback({ tone: 'err', text: formatApiError(err) });
    } finally {
      setSavingContainment(false);
    }
  };

  const openExitEditor = () => {
    setExitFeedback(null);
    setExitVis(exitPlan?.plan?.visibility ?? defaultVis);
    setMonthlyCapCents(
      isPrivacyMasked ? 0 : (exitPlan?.plan?.monthly_credit_cap_cents ?? 0),
    );
    setTargetMonths(exitPlan?.plan?.target_months ?? 6);
    setStartMonth(exitPlan?.plan?.start_month ?? targetMonth);
    setEditingExit(true);
  };

  const handleSaveExitPlan = async (e: FormEvent) => {
    e.preventDefault();
    setExitFeedback(null);
    if (targetMonths < 1 || targetMonths > 60) {
      setExitFeedback({ tone: 'err', text: t.cardsPhase3b.errTargetMonthsRange });
      return;
    }

    setSavingExit(true);
    try {
      const res = await api.putCreditExitPlan({
        workspace_id: workspace.id,
        visibility: exitVis,
        currency,
        monthly_credit_cap_cents: monthlyCapCents,
        target_months: targetMonths,
        start_month: startMonth,
      });
      setExitPlan(res);
      setEditingExit(false);
      setExitFeedback({ tone: 'ok', text: t.cardsPhase3b.exitPlanSavedToast });
    } catch (err) {
      setExitFeedback({ tone: 'err', text: formatApiError(err) });
    } finally {
      setSavingExit(false);
    }
  };

  const handleAddCardNote = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedCard) return;
    setNotesError(null);
    const trimmedTitle = newNoteTitle.trim();
    const trimmedContent = newNoteContent.trim();
    if (!trimmedTitle) {
      setNotesError(t.ledgerInteractive.errNoteTitleRequired);
      return;
    }
    if (!trimmedContent) {
      setNotesError(t.ledgerInteractive.errNoteContentRequired);
      return;
    }
    setAddingNote(true);
    try {
      const scope =
        workspace.type === 'FAMILY' && selectedCard.visibility === 'SHARED'
          ? 'family'
          : 'personal';
      const created = await api.createNote({
        workspace_id: workspace.id,
        scope,
        source_type: 'card',
        source_id: selectedCard.id,
        note_date: getTodayIsoDate(),
        title: trimmedTitle,
        content: trimmedContent,
      });
      setCardNotes((prev) => [created, ...prev]);
      setNewNoteTitle('');
      setNewNoteContent('');
    } catch (err) {
      setNotesError(formatApiError(err));
    } finally {
      setAddingNote(false);
    }
  };

  const handleSaveEditNote = async (noteId: string) => {
    setNotesError(null);
    if (!editNoteTitle.trim() || !editNoteContent.trim()) {
      setNotesError(t.ledgerInteractive.errNoteContentRequired);
      return;
    }
    setSavingEditNote(true);
    try {
      const updated = await api.updateNote(noteId, {
        title: editNoteTitle.trim(),
        content: editNoteContent.trim(),
      });
      setCardNotes((prev) => prev.map((n) => (n.id === noteId ? updated : n)));
      setEditingNoteId(null);
    } catch (err) {
      setNotesError(formatApiError(err));
    } finally {
      setSavingEditNote(false);
    }
  };

  const handleConfirmDeleteNote = async () => {
    if (!deleteNoteTarget) return;
    setDeleteNoteError(null);
    setDeletingNote(true);
    try {
      await api.deleteNote(deleteNoteTarget.id);
      const removedId = deleteNoteTarget.id;
      setDeleteNoteTarget(null);
      setCardNotes((prev) => prev.filter((n) => n.id !== removedId));
    } catch (err) {
      setDeleteNoteError(formatApiError(err));
    } finally {
      setDeletingNote(false);
    }
  };

  const contEval = containment?.evaluation ?? null;
  const exitEval = exitPlan?.evaluation ?? null;

  return (
    <div className="space-y-6">
      <div className="grid gap-6 xl:grid-cols-2">
        {/* CARD A — CREDIT CONTAINMENT PLAN */}
        <section className="qg-card flex flex-col justify-between rounded-2xl p-5">
          <div className="space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex items-start gap-2.5">
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#FFF0E6] text-[#FF5500]">
                  <ShieldAlert className="h-4 w-4" />
                </div>
                <div>
                  <h2 className="font-display text-sm font-semibold text-[#111317]">
                    {t.cardsPhase3b.containmentTitle}
                  </h2>
                  <p className="text-xs text-[#64748B]">
                    {t.cardsPhase3b.containmentSubtitle}
                  </p>
                </div>
              </div>

              {canWrite ? (
                <button
                  type="button"
                  onClick={() =>
                    editingContainment ? setEditingContainment(false) : openContainmentEditor()
                  }
                  className="inline-flex items-center gap-1 rounded-xl border border-[#FFD8BF] bg-white px-3 py-1.5 text-xs font-semibold text-[#D9480F] hover:bg-[#FFF0E6]"
                >
                  <SlidersHorizontal className="h-3.5 w-3.5" />
                  <span>
                    {containment?.is_configured
                      ? t.cardsPhase3b.editContainmentCta
                      : t.cardsPhase3b.configureContainmentCta}
                  </span>
                </button>
              ) : null}
            </div>

            {containmentFeedback ? (
              <div
                role={containmentFeedback.tone === 'err' ? 'alert' : 'status'}
                className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-xs ${
                  containmentFeedback.tone === 'ok'
                    ? 'border-[#FFD8BF] bg-[#FFF0E6] text-[#D9480F]'
                    : 'border-red-200 bg-[#FEF2F2] text-[#DC2626]'
                }`}
              >
                {containmentFeedback.tone === 'ok' ? (
                  <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                ) : (
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                )}
                <span>{containmentFeedback.text}</span>
              </div>
            ) : null}

            {editingContainment ? (
              <form
                onSubmit={(e) => void handleSaveContainment(e)}
                className="qg-well space-y-3 rounded-xl p-4"
              >
                {workspace.type === 'FAMILY' ? (
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-[#111317]">
                      {t.cards.visibilityLabel}
                    </span>
                    <div className="inline-flex rounded-lg border border-[#E2E8F0] bg-white p-0.5">
                      {(['PRIVATE', 'SHARED'] as const).map((v) => (
                        <button
                          key={v}
                          type="button"
                          onClick={() => setContainmentVis(v)}
                          className={`rounded-md px-2.5 py-1 text-[11px] font-semibold ${
                            containmentVis === v
                              ? 'bg-[#FF5500] text-white'
                              : 'text-[#64748B]'
                          }`}
                        >
                          {t.enums.visibility[v]}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}

                <MoneyInput
                  id="containment-global-ceiling"
                  label={t.cardsPhase3b.globalCeilingLabel}
                  valueCents={globalCeilingCents}
                  onChangeCents={setGlobalCeilingCents}
                  currency={currency}
                  masked={isPrivacyMasked}
                  required
                />

                {sameCurrencyCards.length > 0 ? (
                  <div className="space-y-2 border-t border-[#E2E8F0] pt-3">
                    <p className="text-[11px] font-semibold text-[#64748B]">
                      {t.cardsPhase3b.perCardCeilingsTitle}
                    </p>
                    <div className="grid gap-2.5 sm:grid-cols-2">
                      {sameCurrencyCards
                        .filter(
                          (c) => !(containmentVis === 'SHARED' && c.visibility === 'PRIVATE'),
                        )
                        .map((card) => (
                          <MoneyInput
                            key={card.id}
                            id={`containment-card-${card.id}`}
                            label={card.name}
                            valueCents={cardCeilingsDraft[card.id] ?? 0}
                            onChangeCents={(next) =>
                              setCardCeilingsDraft((prev) => ({ ...prev, [card.id]: next }))
                            }
                            currency={currency}
                            masked={isPrivacyMasked}
                            helperText={t.cardsPhase3b.uncappedPlaceholder}
                          />
                        ))}
                    </div>
                  </div>
                ) : null}

                <div className="flex justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setEditingContainment(false)}
                    className="rounded-xl border border-[#E2E8F0] bg-white px-3 py-1.5 text-xs font-medium text-[#475569]"
                  >
                    {t.common.cancel}
                  </button>
                  <button
                    type="submit"
                    disabled={savingContainment}
                    className="rounded-xl bg-[#FF5500] px-4 py-1.5 text-xs font-semibold text-white hover:bg-[#E64D00] disabled:opacity-60"
                  >
                    {savingContainment
                      ? t.cardsPhase3b.savingContainmentCta
                      : t.cardsPhase3b.saveContainmentCta}
                  </button>
                </div>
              </form>
            ) : !contEval ? (
              <div className="qg-well rounded-xl px-4 py-7 text-center text-xs text-[#64748B]">
                {t.cardsPhase3b.containmentEmptyBody}
              </div>
            ) : (
              <div className="space-y-4">
                {/* Global Ceiling Bar */}
                <div className="qg-well space-y-2 rounded-xl p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-semibold text-[#111317]">
                        {formatMonthLabel(contEval.month)}
                      </span>
                      <Badge tone={containmentBadgeTone(contEval.global_status)}>
                        {t.enums.containmentStatus[contEval.global_status]}
                      </Badge>
                    </div>
                    <span className="font-num text-xs font-bold text-[#111317]">
                      {formatPercentFromBps(contEval.global_utilization_bps)}
                    </span>
                  </div>

                  <div className="h-2.5 w-full overflow-hidden rounded-full bg-[#E2E8F0]">
                    <div
                      className="h-full rounded-full transition-all duration-300"
                      style={{
                        width: `${Math.min(100, contEval.global_utilization_bps / 100)}%`,
                        backgroundColor: containmentBarHex(contEval.global_status),
                      }}
                    />
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span>
                      <MoneyAmount
                        cents={contEval.total_month_cents}
                        currency={currency}
                        className="font-bold text-[#111317]"
                      />
                      <span className="mx-1 text-[#94A3B8]">/</span>
                      <MoneyAmount
                        cents={contEval.global_monthly_ceiling_cents}
                        currency={currency}
                        className="text-[#64748B]"
                      />
                    </span>

                    <span className="font-semibold text-[#D9480F]">
                      {contEval.remaining_global_cents >= 0
                        ? t.cardsPhase3b.remainingHeadroomLabel
                        : t.cardsPhase3b.exceededByLabel}
                      :{' '}
                      <MoneyAmount
                        cents={Math.abs(contEval.remaining_global_cents)}
                        currency={currency}
                      />
                    </span>
                  </div>
                </div>

                {/* Per-Card Containment Bars */}
                {contEval.cards.length > 0 ? (
                  <div className="space-y-2">
                    {contEval.cards.map((c) => (
                      <div
                        key={c.card_id}
                        className="rounded-xl border border-[#E2E8F0] bg-white px-3.5 py-2.5 text-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate font-semibold text-[#111317]">
                            {c.card_name}
                          </span>
                          {c.monthly_ceiling_cents !== null && c.utilization_bps !== null ? (
                            <span className="font-num font-semibold text-[#475569]">
                              {formatPercentFromBps(c.utilization_bps)}
                            </span>
                          ) : (
                            <Badge tone="neutral">{t.cardsPhase3b.uncappedBadge}</Badge>
                          )}
                        </div>

                        {c.monthly_ceiling_cents !== null && c.utilization_bps !== null ? (
                          <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-[#F1F5F9]">
                            <div
                              className="h-full rounded-full transition-all"
                              style={{
                                width: `${Math.min(100, c.utilization_bps / 100)}%`,
                                backgroundColor: containmentBarHex(c.status),
                              }}
                            />
                          </div>
                        ) : null}

                        <div className="mt-1.5 flex items-center justify-between text-[11px] text-[#64748B]">
                          <MoneyAmount
                            cents={c.month_total_cents}
                            currency={currency}
                            className="font-semibold text-[#111317]"
                          />
                          {c.monthly_ceiling_cents !== null ? (
                            <MoneyAmount
                              cents={c.monthly_ceiling_cents}
                              currency={currency}
                            />
                          ) : null}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            )}
          </div>
        </section>

        {/* CARD B — CREDIT EXIT PLAN */}
        <section className="qg-card flex flex-col justify-between rounded-2xl p-5">
          <div className="space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex items-start gap-2.5">
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#FFF0E6] text-[#FF5500]">
                  <TrendingDown className="h-4 w-4" />
                </div>
                <div>
                  <h2 className="font-display text-sm font-semibold text-[#111317]">
                    {t.cardsPhase3b.exitPlanTitle}
                  </h2>
                  <p className="text-xs text-[#64748B]">{t.cardsPhase3b.exitPlanSubtitle}</p>
                </div>
              </div>

              {canWrite ? (
                <button
                  type="button"
                  onClick={() => (editingExit ? setEditingExit(false) : openExitEditor())}
                  className="inline-flex items-center gap-1 rounded-xl border border-[#FFD8BF] bg-white px-3 py-1.5 text-xs font-semibold text-[#D9480F] hover:bg-[#FFF0E6]"
                >
                  <SlidersHorizontal className="h-3.5 w-3.5" />
                  <span>
                    {exitPlan?.is_configured
                      ? t.cardsPhase3b.editExitCta
                      : t.cardsPhase3b.configureExitCta}
                  </span>
                </button>
              ) : null}
            </div>

            {exitFeedback ? (
              <div
                role={exitFeedback.tone === 'err' ? 'alert' : 'status'}
                className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-xs ${
                  exitFeedback.tone === 'ok'
                    ? 'border-[#FFD8BF] bg-[#FFF0E6] text-[#D9480F]'
                    : 'border-red-200 bg-[#FEF2F2] text-[#DC2626]'
                }`}
              >
                {exitFeedback.tone === 'ok' ? (
                  <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                ) : (
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                )}
                <span>{exitFeedback.text}</span>
              </div>
            ) : null}

            {editingExit ? (
              <form
                onSubmit={(e) => void handleSaveExitPlan(e)}
                className="qg-well space-y-3 rounded-xl p-4"
              >
                {workspace.type === 'FAMILY' ? (
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-[#111317]">
                      {t.cards.visibilityLabel}
                    </span>
                    <div className="inline-flex rounded-lg border border-[#E2E8F0] bg-white p-0.5">
                      {(['PRIVATE', 'SHARED'] as const).map((v) => (
                        <button
                          key={v}
                          type="button"
                          onClick={() => setExitVis(v)}
                          className={`rounded-md px-2.5 py-1 text-[11px] font-semibold ${
                            exitVis === v ? 'bg-[#FF5500] text-white' : 'text-[#64748B]'
                          }`}
                        >
                          {t.enums.visibility[v]}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}

                <MoneyInput
                  id="exit-monthly-cap"
                  label={t.cardsPhase3b.monthlyCapLabel}
                  helperText={t.cardsPhase3b.monthlyCapHelper}
                  valueCents={monthlyCapCents}
                  onChangeCents={setMonthlyCapCents}
                  currency={currency}
                  masked={isPrivacyMasked}
                />

                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <label
                      htmlFor="exit-target-months"
                      className="mb-1 block text-xs font-medium text-[#475569]"
                    >
                      {t.cardsPhase3b.targetMonthsLabel}
                    </label>
                    <input
                      id="exit-target-months"
                      type="number"
                      min={1}
                      max={60}
                      required
                      value={targetMonths}
                      onChange={(e) =>
                        setTargetMonths(
                          Math.max(1, Math.min(60, Number.parseInt(e.target.value, 10) || 1)),
                        )
                      }
                      className="qg-input font-num w-full rounded-xl px-3 py-2 text-xs"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="exit-start-month"
                      className="mb-1 block text-xs font-medium text-[#475569]"
                    >
                      {t.cardsPhase3b.startMonthLabel}
                    </label>
                    <input
                      id="exit-start-month"
                      type="month"
                      required
                      value={startMonth}
                      onChange={(e) => setStartMonth(e.target.value)}
                      className="qg-input font-num w-full rounded-xl px-3 py-2 text-xs"
                    />
                  </div>
                </div>

                <div className="flex justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setEditingExit(false)}
                    className="rounded-xl border border-[#E2E8F0] bg-white px-3 py-1.5 text-xs font-medium text-[#475569]"
                  >
                    {t.common.cancel}
                  </button>
                  <button
                    type="submit"
                    disabled={savingExit}
                    className="rounded-xl bg-[#FF5500] px-4 py-1.5 text-xs font-semibold text-white hover:bg-[#E64D00] disabled:opacity-60"
                  >
                    {savingExit
                      ? t.cardsPhase3b.savingExitPlanCta
                      : t.cardsPhase3b.saveExitPlanCta}
                  </button>
                </div>
              </form>
            ) : !exitEval ? (
              <div className="qg-well rounded-xl px-4 py-7 text-center text-xs text-[#64748B]">
                {t.cardsPhase3b.exitEmptyBody}
              </div>
            ) : (
              <div className="space-y-3.5">
                {/* Didactic Status Banner */}
                {exitEval.summary.plan_status === 'COMPROMISED' &&
                exitEval.summary.first_compromised_month ? (
                  <div
                    role="status"
                    className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900"
                  >
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#D9480F]" />
                    <div className="space-y-1">
                      <p>
                        {t.cardsPhase3b.didacticCompromisedAlert(
                          exitEval.summary.compromised_months_count,
                          formatMonthLabel(exitEval.summary.first_compromised_month),
                          formatCurrency(exitEval.summary.total_excess_cents, currency, {
                            masked: isPrivacyMasked,
                          }),
                        )}
                      </p>
                      {exitEval.summary.beyond_horizon_committed_cents > 0 ? (
                        <p className="text-[11px] text-amber-800">
                          {t.cardsPhase3b.didacticBeyondHorizonNote(
                            formatCurrency(
                              exitEval.summary.beyond_horizon_committed_cents,
                              currency,
                              { masked: isPrivacyMasked },
                            ),
                          )}
                        </p>
                      ) : null}
                    </div>
                  </div>
                ) : (
                  <div
                    role="status"
                    className="flex items-start gap-2 rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] px-3.5 py-2.5 text-xs text-[#D9480F]"
                  >
                    <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[#FF5500]" />
                    <span>
                      {exitEval.summary.plan_status === 'DEBT_FREE'
                        ? t.cardsPhase3b.didacticDebtFreeAlert
                        : t.cardsPhase3b.didacticOnTrackAlert}
                    </span>
                  </div>
                )}

                {/* Metrics Strip */}
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                  <div className="qg-well rounded-xl p-2.5">
                    <p className="text-[10px] text-[#64748B]">
                      {t.cardsPhase3b.projectedZeroLabel}
                    </p>
                    <p className="font-num mt-0.5 text-xs font-bold text-[#111317]">
                      {exitEval.summary.projected_zero_month
                        ? formatMonthLabel(exitEval.summary.projected_zero_month)
                        : '—'}
                    </p>
                  </div>
                  <div className="qg-well rounded-xl p-2.5">
                    <p className="text-[10px] text-[#64748B]">
                      {t.cardsPhase3b.committedHorizonLabel}
                    </p>
                    <div className="mt-0.5 text-xs font-bold text-[#111317]">
                      <MoneyAmount
                        cents={exitEval.summary.total_committed_horizon_cents}
                        currency={currency}
                      />
                    </div>
                  </div>
                  <div className="qg-well rounded-xl p-2.5">
                    <p className="text-[10px] text-[#64748B]">
                      {t.cardsPhase3b.compromisedMonthsLabel}
                    </p>
                    <p className="font-num mt-0.5 text-xs font-bold text-[#D9480F]">
                      {exitEval.summary.compromised_months_count} / {exitEval.target_months}
                    </p>
                  </div>
                  <div className="qg-well rounded-xl p-2.5">
                    <p className="text-[10px] text-[#64748B]">
                      {t.cardsPhase3b.totalExcessLabel}
                    </p>
                    <div className="mt-0.5 text-xs font-bold text-[#D9480F]">
                      <MoneyAmount
                        cents={exitEval.summary.total_excess_cents}
                        currency={currency}
                      />
                    </div>
                  </div>
                </div>

                {/* Pure SVG Glidepath Curve */}
                <ExitPlanGlidepathChart
                  months={exitEval.months}
                  capCents={exitEval.monthly_credit_cap_cents}
                  currency={currency}
                  masked={isPrivacyMasked}
                />
              </div>
            )}
          </div>
        </section>
      </div>

      {/* CARD C — SYNCED CARD NOTES (source_type: 'card') */}
      {selectedCard ? (
        <section className="qg-card rounded-2xl p-5">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#FFF0E6] text-[#FF5500]">
                <NotebookPen className="h-4 w-4" />
              </div>
              <div>
                <h2 className="font-display text-sm font-semibold text-[#111317]">
                  {t.cardsPhase3b.cardNotesTitle(selectedCard.name, cardNotes.length)}
                </h2>
                <p className="text-xs text-[#64748B]">{t.cardsPhase3b.cardNotesSubtitle}</p>
              </div>
            </div>
          </div>

          {notesError ? (
            <div
              role="alert"
              className="mb-3 flex items-start gap-2 rounded-xl border border-red-200 bg-[#FEF2F2] px-3 py-2 text-xs text-[#DC2626]"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{notesError}</span>
            </div>
          ) : null}

          <div className="grid gap-4 lg:grid-cols-12">
            {canWrite ? (
              <form
                onSubmit={(e) => void handleAddCardNote(e)}
                className="qg-well space-y-2.5 rounded-xl p-3.5 lg:col-span-5"
              >
                <input
                  type="text"
                  maxLength={140}
                  value={newNoteTitle}
                  onChange={(e) => setNewNoteTitle(e.target.value)}
                  placeholder={t.cardsPhase3b.cardNoteTitlePlaceholder}
                  aria-label={t.ledgerInteractive.newNoteTitleLabel}
                  className="qg-input w-full rounded-xl px-3 py-2 text-xs"
                />
                <textarea
                  rows={3}
                  maxLength={20000}
                  value={newNoteContent}
                  onChange={(e) => setNewNoteContent(e.target.value)}
                  placeholder={t.cardsPhase3b.cardNoteContentPlaceholder}
                  aria-label={t.ledgerInteractive.newNoteContentLabel}
                  className="qg-input w-full rounded-xl px-3 py-2 text-xs"
                />
                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={addingNote}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#E64D00] disabled:opacity-60"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>
                      {addingNote
                        ? t.cardsPhase3b.addingCardNoteCta
                        : t.cardsPhase3b.addCardNoteCta}
                    </span>
                  </button>
                </div>
              </form>
            ) : null}

            <div className={canWrite ? 'space-y-2 lg:col-span-7' : 'space-y-2 lg:col-span-12'}>
              {loadingNotes && cardNotes.length === 0 ? (
                <div className="qg-well flex h-28 items-center justify-center rounded-xl text-xs text-[#64748B]">
                  {t.common.loading}
                </div>
              ) : cardNotes.length === 0 ? (
                <div className="qg-well flex h-28 items-center justify-center rounded-xl px-4 text-center text-xs text-[#64748B]">
                  {t.cardsPhase3b.noCardNotes}
                </div>
              ) : (
                cardNotes.map((note) => {
                  const isEditing = editingNoteId === note.id;
                  return (
                    <div
                      key={note.id}
                      className="rounded-xl border border-[#E2E8F0] bg-white p-3.5"
                    >
                      {isEditing ? (
                        <div className="space-y-2">
                          <input
                            type="text"
                            maxLength={140}
                            value={editNoteTitle}
                            onChange={(e) => setEditNoteTitle(e.target.value)}
                            className="qg-input w-full rounded-lg px-2.5 py-1.5 text-xs"
                          />
                          <textarea
                            rows={2}
                            maxLength={20000}
                            value={editNoteContent}
                            onChange={(e) => setEditNoteContent(e.target.value)}
                            className="qg-input w-full rounded-lg px-2.5 py-1.5 text-xs"
                          />
                          <div className="flex justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => setEditingNoteId(null)}
                              className="rounded-lg border border-[#E2E8F0] px-2.5 py-1 text-[11px] font-medium text-[#475569]"
                            >
                              {t.common.cancel}
                            </button>
                            <button
                              type="button"
                              disabled={savingEditNote}
                              onClick={() => void handleSaveEditNote(note.id)}
                              className="rounded-lg bg-[#FF5500] px-2.5 py-1 text-[11px] font-semibold text-white"
                            >
                              {t.common.save}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <p className="text-xs font-bold text-[#111317]">{note.title}</p>
                              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                <Badge tone={note.scope === 'family' ? 'orange' : 'neutral'}>
                                  {t.enums.noteScope[note.scope]}
                                </Badge>
                                <span className="font-num text-[10px] text-[#64748B]">
                                  {formatDate(note.note_date)} · {note.author_display_name}
                                </span>
                              </div>
                            </div>
                            {canWrite ? (
                              <div className="flex shrink-0 items-center gap-0.5">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingNoteId(note.id);
                                    setEditNoteTitle(note.title);
                                    setEditNoteContent(note.content);
                                  }}
                                  aria-label={t.ledgerInteractive.editNoteCta}
                                  className="rounded-lg p-1 text-[#64748B] hover:bg-[#F1F5F9] hover:text-[#111317]"
                                >
                                  <Pencil className="h-3.5 w-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setDeleteNoteError(null);
                                    setDeleteNoteTarget(note);
                                  }}
                                  aria-label={t.ledgerInteractive.deleteNoteAria(note.title)}
                                  className="rounded-lg p-1 text-[#64748B] hover:bg-[#FEF2F2] hover:text-[#DC2626]"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            ) : null}
                          </div>
                          <p className="mt-2 whitespace-pre-line text-xs leading-relaxed text-[#475569]">
                            {note.content}
                          </p>
                        </>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </section>
      ) : null}

      <ConfirmDeleteModal
        isOpen={Boolean(deleteNoteTarget)}
        onClose={() => {
          setDeleteNoteTarget(null);
          setDeleteNoteError(null);
        }}
        onConfirm={handleConfirmDeleteNote}
        title={t.confirmDelete.noteTitle}
        itemSummary={deleteNoteTarget ? deleteNoteTarget.title : null}
        impactWarning={t.confirmDelete.noteImpact}
        errorMessage={deleteNoteError}
        isBusy={deletingNote}
      />
    </div>
  );
}

function ExitPlanGlidepathChart({
  months,
  capCents,
  currency,
  masked,
}: {
  months: ExitPlanMonthPoint[];
  capCents: number;
  currency: string;
  masked: boolean;
}) {
  const { t, formatCurrency, formatMonthLabel } = useI18n();
  const visible = months.slice(0, 12);
  if (visible.length === 0) return null;

  const width = 520;
  const height = 148;
  const padTop = 14;
  const padBottom = 26;
  const padX = 12;
  const plotW = width - padX * 2;
  const plotH = height - padTop - padBottom;

  let maxVal = Math.max(capCents, 100);
  for (const m of visible) {
    if (m.committed_cents > maxVal) maxVal = m.committed_cents;
  }

  const slotW = plotW / visible.length;
  const barW = Math.min(28, Math.max(10, slotW * 0.56));
  const capY = padTop + plotH - (capCents / maxVal) * plotH;

  return (
    <div className="space-y-2">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-36 w-full"
        role="img"
        aria-label={t.cardsPhase3b.glidepathChartAria}
      >
        <line
          x1={padX}
          y1={padTop + plotH}
          x2={width - padX}
          y2={padTop + plotH}
          stroke="var(--border-subtle)"
          strokeWidth="1"
        />

        {visible.map((m, idx) => {
          const barH = Math.max(
            m.committed_cents > 0 ? 4 : 0,
            (m.committed_cents / maxVal) * plotH,
          );
          const x = padX + idx * slotW + (slotW - barW) / 2;
          const y = padTop + plotH - barH;
          const fill = m.is_compromised ? '#D9480F' : '#FF8533';
          const label = formatMonthLabel(m.month, true);
          return (
            <g key={m.month}>
              <rect x={x} y={y} width={barW} height={barH} rx={4} fill={fill}>
                <title>
                  {formatMonthLabel(m.month)}:{' '}
                  {formatCurrency(m.committed_cents, currency, { masked })}
                </title>
              </rect>
              <text
                x={x + barW / 2}
                y={height - 8}
                textAnchor="middle"
                fontSize="10"
                fill="var(--text-secondary)"
              >
                {label}
              </text>
            </g>
          );
        })}

        {/* Dashed Monthly Cap Target Line */}
        <line
          x1={padX}
          y1={capY}
          x2={width - padX}
          y2={capY}
          stroke="#FF5500"
          strokeWidth="1.5"
          strokeDasharray="4 3"
        />
      </svg>

      <div className="flex flex-wrap items-center gap-4 text-[11px] text-[#64748B]">
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block h-0.5 w-3.5 border-t-2 border-dashed border-[#FF5500]" />
          <span>{t.cardsPhase3b.legendTargetCap}</span>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block h-2.5 w-2.5 rounded-xs bg-[#FF8533]" />
          <span>{t.cardsPhase3b.legendCommittedOk}</span>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block h-2.5 w-2.5 rounded-xs bg-[#D9480F]" />
          <span>{t.cardsPhase3b.legendCommittedOver}</span>
        </span>
      </div>
    </div>
  );
}
