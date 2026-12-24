import {
  AlertTriangle,
  PiggyBank,
  RefreshCw,
  Sparkles,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { api } from '../../api/client';
import type {
  AllocationBucketItem,
  NoteHorizon,
  NoteItem,
  OpenFinanceLinkedAccount,
} from '../../api/types';
import { Badge } from '../../components/Badge';
import { MoneyAmount } from '../../components/MoneyAmount';
import { useI18n } from '../../i18n/I18nContext';
import { formatYieldCdiPercent } from './helpers';

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

const HORIZON_OPTIONS: readonly NoteHorizon[] = ['1y', '5y', '10y'];

export interface ReserveMappingModalProps {
  isOpen: boolean;
  onClose: () => void;
  workspaceId: string;
  linkedAccount: OpenFinanceLinkedAccount | null;
  institutionName: string;
  onSaved: (updated: OpenFinanceLinkedAccount) => void;
}

export function ReserveMappingModal({
  isOpen,
  onClose,
  workspaceId,
  linkedAccount,
  institutionName,
  onSaved,
}: ReserveMappingModalProps) {
  const { locale, t, formatApiError } = useI18n();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  const [buckets, setBuckets] = useState<AllocationBucketItem[]>([]);
  const [planNotes, setPlanNotes] = useState<NoteItem[]>([]);
  const [loadingOptions, setLoadingOptions] = useState(false);

  const [selectedBucketId, setSelectedBucketId] = useState<string>('');
  const [selectedHorizon, setSelectedHorizon] = useState<NoteHorizon | ''>('');
  const [selectedPlanNoteId, setSelectedPlanNoteId] = useState<string>('');
  const [autoSyncEnabled, setAutoSyncEnabled] = useState<boolean>(true);

  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Load workspace allocation buckets and 1/5/10y plan notes whenever opened
  useEffect(() => {
    if (!isOpen || !linkedAccount) {
      return undefined;
    }

    let cancelled = false;
    setErrorMsg(null);
    setSaving(false);
    setLoadingOptions(true);

    // Pre-fill immediate values before async options return
    setSelectedBucketId(linkedAccount.mapped_bucket_id ?? '');
    setSelectedHorizon(
      linkedAccount.mapped_plan_horizon ?? linkedAccount.recommended_plan_horizon ?? '',
    );
    setSelectedPlanNoteId(linkedAccount.mapped_plan_note_id ?? '');
    setAutoSyncEnabled(linkedAccount.auto_sync_enabled);

    async function loadOptions() {
      try {
        const [bucketsRes, notesRes] = await Promise.all([
          api.listBuckets({ workspace_id: workspaceId }),
          api.listNotes({
            workspace_id: workspaceId,
            source_type: 'plan',
            limit: 100,
          }),
        ]);
        if (cancelled) {
          return;
        }
        setBuckets(bucketsRes.buckets);
        setPlanNotes(notesRes.items);

        // Pre-fill recommended bucket if not yet mapped
        if (
          !linkedAccount?.mapped_bucket_id &&
          linkedAccount?.recommended_bucket_category
        ) {
          const matchingBucket = bucketsRes.buckets.find(
            (b) => b.category === linkedAccount.recommended_bucket_category,
          );
          if (matchingBucket) {
            setSelectedBucketId(matchingBucket.id);
          }
        }
      } catch (err) {
        if (!cancelled) {
          setErrorMsg(formatApiError(err));
        }
      } finally {
        if (!cancelled) {
          setLoadingOptions(false);
        }
      }
    }

    void loadOptions();
    return () => {
      cancelled = true;
    };
  }, [isOpen, linkedAccount, workspaceId, formatApiError]);

  const handleCloseSafe = useCallback(() => {
    if (saving) {
      return;
    }
    onClose();
  }, [saving, onClose]);

  // Accessible Esc + Tab focus trap
  useEffect(() => {
    if (!isOpen) {
      return undefined;
    }

    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const frame = requestAnimationFrame(() => {
      closeBtnRef.current?.focus();
    });

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (!saving) {
          e.preventDefault();
          handleCloseSafe();
        }
        return;
      }

      if (e.key === 'Tab' && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((el) => el.offsetParent !== null);

        if (focusables.length === 0) {
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;

        if (e.shiftKey) {
          if (
            document.activeElement === first ||
            !dialogRef.current.contains(document.activeElement)
          ) {
            e.preventDefault();
            last.focus();
          }
        } else if (document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('keydown', handleKeyDown);
      previouslyFocused?.focus();
    };
  }, [isOpen, saving, handleCloseSafe]);

  const filteredPlanNotes = useMemo(() => {
    if (!selectedHorizon) {
      return planNotes;
    }
    return planNotes.filter(
      (n) => n.horizon === selectedHorizon || n.id === selectedPlanNoteId,
    );
  }, [planNotes, selectedHorizon, selectedPlanNoteId]);

  if (!isOpen || !linkedAccount) {
    return null;
  }

  const handleSelectHorizon = (next: NoteHorizon | '') => {
    setSelectedHorizon(next);
    if (next && selectedPlanNoteId) {
      const currentNote = planNotes.find((n) => n.id === selectedPlanNoteId);
      if (currentNote && currentNote.horizon && currentNote.horizon !== next) {
        setSelectedPlanNoteId('');
      }
    }
  };

  const handleSelectPlanNote = (noteId: string) => {
    setSelectedPlanNoteId(noteId);
    if (noteId) {
      const note = planNotes.find((n) => n.id === noteId);
      if (note?.horizon && !selectedHorizon) {
        setSelectedHorizon(note.horizon);
      }
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (saving) {
      return;
    }
    setErrorMsg(null);
    setSaving(true);
    try {
      const res = await api.updateOpenFinanceLinkedAccountMapping(linkedAccount.id, {
        mapped_bucket_id: selectedBucketId || null,
        mapped_plan_horizon: selectedHorizon || null,
        mapped_plan_note_id: selectedPlanNoteId || null,
        auto_sync_enabled: autoSyncEnabled,
      });
      onSaved(res.linked_account);
      onClose();
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setSaving(false);
    }
  };

  const recommendedBucketLabel = linkedAccount.recommended_bucket_category
    ? t.enums.bucketCategory[linkedAccount.recommended_bucket_category]
    : null;
  const recommendedHorizonLabel = linkedAccount.recommended_plan_horizon
    ? t.enums.noteHorizon[linkedAccount.recommended_plan_horizon]
    : null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#111317]/35 p-4 backdrop-blur-[2px]"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !saving) {
          handleCloseSafe();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="reserve-mapping-modal-title"
        className="qg-card-elevated qg-modal-enter flex max-h-[90vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-[#E2E8F0] bg-white"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-[#E2E8F0] px-6 py-4">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] text-[#FF5500]">
              <PiggyBank className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <h2
                id="reserve-mapping-modal-title"
                className="font-display text-base font-semibold text-[#111317]"
              >
                {t.openFinance.reserveModalTitle}
              </h2>
              <p className="mt-0.5 text-xs text-[#64748B]">
                {t.openFinance.reserveModalSubtitle(institutionName)}
              </p>
            </div>
          </div>

          <button
            ref={closeBtnRef}
            type="button"
            disabled={saving}
            onClick={handleCloseSafe}
            aria-label={t.common.closeModalAria}
            className="rounded-lg p-1.5 text-[#64748B] transition-colors hover:bg-[#F1F5F9] hover:text-[#111317] disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <form onSubmit={handleSubmit} className="space-y-4 overflow-y-auto px-6 py-5">
          {/* Reserve Summary Card */}
          <div className="rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] p-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-[#111317]">
                  {linkedAccount.product_name}
                </p>
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                  {linkedAccount.yield_rate_bps !== null ? (
                    <Badge tone="orange">
                      {t.openFinance.cdiYieldBadge(
                        formatYieldCdiPercent(linkedAccount.yield_rate_bps, locale),
                      )}
                    </Badge>
                  ) : null}
                  {linkedAccount.liquidity_type !== 'NONE' ? (
                    <Badge tone="neutral">
                      {t.openFinance.liquidityType[linkedAccount.liquidity_type]}
                    </Badge>
                  ) : null}
                </div>
              </div>
              <div className="text-right">
                <p className="text-[11px] text-[#64748B]">
                  {t.openFinance.currentBalanceLabel}
                </p>
                <p className="mt-0.5 text-base font-bold text-[#111317]">
                  <MoneyAmount
                    cents={linkedAccount.external_balance_cents}
                    currency={linkedAccount.currency}
                  />
                </p>
              </div>
            </div>

            {recommendedBucketLabel && recommendedHorizonLabel ? (
              <div className="mt-3 flex items-center gap-1.5 border-t border-[#E2E8F0] pt-2.5 text-[11px] font-medium text-[#D9480F]">
                <Sparkles className="h-3.5 w-3.5 shrink-0" />
                <span>
                  {t.openFinance.recommendedHint(
                    recommendedBucketLabel,
                    recommendedHorizonLabel,
                  )}
                </span>
              </div>
            ) : null}
          </div>

          {errorMsg ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-red-200 bg-[#FEF2F2] px-3.5 py-2.5 text-xs text-[#DC2626]"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          ) : null}

          {loadingOptions ? (
            <div className="flex items-center justify-center gap-2 py-6 text-xs text-[#64748B]">
              <RefreshCw className="h-3.5 w-3.5 animate-spin text-[#FF5500]" />
              <span>{t.openFinance.loadingMappingOptions}</span>
            </div>
          ) : (
            <>
              {/* Allocation Bucket Select */}
              <div>
                <label
                  htmlFor="reserve-mapping-bucket"
                  className="mb-1.5 block text-xs font-semibold text-[#111317]"
                >
                  {t.openFinance.bucketSelectLabel}
                </label>
                <select
                  id="reserve-mapping-bucket"
                  disabled={saving}
                  value={selectedBucketId}
                  onChange={(e) => setSelectedBucketId(e.target.value)}
                  className="qg-input w-full rounded-xl px-3 py-2.5 text-xs"
                >
                  <option value="">{t.openFinance.bucketNoneOption}</option>
                  {buckets.map((bucket) => {
                    const isRecommended =
                      linkedAccount.recommended_bucket_category === bucket.category;
                    return (
                      <option key={bucket.id} value={bucket.id}>
                        {bucket.name} ({t.enums.bucketCategory[bucket.category]})
                        {isRecommended ? ` — ${t.openFinance.recommendedBadge}` : ''}
                      </option>
                    );
                  })}
                </select>
                {buckets.length === 0 ? (
                  <p className="mt-1 text-[11px] text-[#64748B]">
                    {t.openFinance.noBucketsAvailableHint}
                  </p>
                ) : null}
              </div>

              {/* Plan Horizon Selector */}
              <div>
                <span className="mb-1.5 block text-xs font-semibold text-[#111317]">
                  {t.openFinance.planHorizonLabel}
                </span>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => handleSelectHorizon('')}
                    aria-pressed={selectedHorizon === ''}
                    className={`rounded-xl border px-3 py-2 text-xs font-semibold transition-colors ${
                      selectedHorizon === ''
                        ? 'border-[#111317] bg-[#F1F5F9] text-[#111317]'
                        : 'border-[#E2E8F0] bg-white text-[#64748B] hover:bg-[#F9FAFC]'
                    }`}
                  >
                    {t.common.none}
                  </button>
                  {HORIZON_OPTIONS.map((horizon) => {
                    const active = selectedHorizon === horizon;
                    const isRec = linkedAccount.recommended_plan_horizon === horizon;
                    return (
                      <button
                        key={horizon}
                        type="button"
                        disabled={saving}
                        onClick={() => handleSelectHorizon(horizon)}
                        aria-pressed={active}
                        className={`flex flex-col items-center justify-center rounded-xl border px-2.5 py-2 text-xs font-semibold transition-colors ${
                          active
                            ? 'border-[#FF5500] bg-[#FFF0E6] text-[#D9480F]'
                            : 'border-[#E2E8F0] bg-white text-[#475569] hover:bg-[#F9FAFC]'
                        }`}
                      >
                        <span>{t.enums.noteHorizonShort[horizon]}</span>
                        {isRec ? (
                          <span className="mt-0.5 text-[9px] font-medium uppercase tracking-wide opacity-80">
                            {t.openFinance.recommendedBadge}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Plan Note Select */}
              <div>
                <label
                  htmlFor="reserve-mapping-plan-note"
                  className="mb-1.5 block text-xs font-semibold text-[#111317]"
                >
                  {t.openFinance.planNoteSelectLabel}
                </label>
                <select
                  id="reserve-mapping-plan-note"
                  disabled={saving}
                  value={selectedPlanNoteId}
                  onChange={(e) => handleSelectPlanNote(e.target.value)}
                  className="qg-input w-full rounded-xl px-3 py-2.5 text-xs"
                >
                  <option value="">{t.openFinance.planNoteNoneOption}</option>
                  {filteredPlanNotes.map((note) => (
                    <option key={note.id} value={note.id}>
                      {note.horizon ? `[${t.enums.noteHorizonShort[note.horizon]}] ` : ''}
                      {note.title}
                    </option>
                  ))}
                </select>
                {filteredPlanNotes.length === 0 ? (
                  <p className="mt-1 text-[11px] text-[#64748B]">
                    {t.openFinance.noPlanNotesHint}
                  </p>
                ) : null}
              </div>

              {/* Auto-Sync Switch */}
              <div className="flex items-center justify-between gap-4 rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] px-4 py-3">
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-[#111317]">
                    {t.openFinance.autoSyncLabel}
                  </p>
                  <p className="mt-0.5 text-[11px] text-[#64748B]">
                    {t.openFinance.autoSyncHint}
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={autoSyncEnabled}
                  aria-label={t.openFinance.autoSyncLabel}
                  disabled={saving}
                  onClick={() => setAutoSyncEnabled((prev) => !prev)}
                  className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus:outline-none focus:ring-3 focus:ring-[#FF5500]/25 ${
                    autoSyncEnabled ? 'bg-[#FF5500]' : 'bg-[#CBD5E1]'
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform rounded-full bg-white shadow-xs transition-transform ${
                      autoSyncEnabled ? 'translate-x-6' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>
            </>
          )}

          {/* Footer */}
          <div className="flex items-center justify-end gap-2 border-t border-[#E2E8F0] pt-4">
            <button
              type="button"
              disabled={saving}
              onClick={handleCloseSafe}
              className="rounded-xl border border-[#E2E8F0] bg-white px-4 py-2 text-xs font-semibold text-[#475569] transition-colors hover:bg-[#F1F5F9] hover:text-[#111317] disabled:opacity-50"
            >
              {t.common.cancel}
            </button>
            <button
              type="submit"
              disabled={saving || loadingOptions}
              className="inline-flex items-center gap-2 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#E64D00] disabled:cursor-not-allowed disabled:opacity-60"
            >
              {saving ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : null}
              <span>
                {saving
                  ? t.openFinance.savingMappingCta
                  : t.openFinance.saveMappingCta}
              </span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
