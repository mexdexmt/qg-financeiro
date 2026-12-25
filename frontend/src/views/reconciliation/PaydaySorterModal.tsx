import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Scale,
  Sparkles,
  Wallet,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, generateIdempotencyKey } from '../../api/client';
import type {
  ApplyPaydaySuggestionResponse,
  PaydayRuleItem,
  PaydaySuggestionItem,
} from '../../api/types';
import { Badge, BucketCategoryBadge } from '../../components/Badge';
import { MoneyAmount } from '../../components/MoneyAmount';
import { useI18n } from '../../i18n/I18nContext';
import { useModalFocusTrap } from './helpers';

export interface PaydaySuggestionBannerProps {
  workspaceId: string;
  suggestions: PaydaySuggestionItem[];
  canWrite: boolean;
  onOpenModal: (suggestion: PaydaySuggestionItem) => void;
  onDismissed: (suggestion: PaydaySuggestionItem) => void;
  onError?: (message: string) => void;
}

/**
 * Calm soft-orange contextual card surfaced on OverviewView & ReconciliationView
 * whenever a PENDING payday deposit is detected.
 */
export function PaydaySuggestionBanner({
  workspaceId,
  suggestions,
  canWrite,
  onOpenModal,
  onDismissed,
  onError,
}: PaydaySuggestionBannerProps) {
  const { t, formatDate, formatApiError } = useI18n();
  const [dismissingId, setDismissingId] = useState<string | null>(null);

  const pendingSuggestions = useMemo(
    () => suggestions.filter((s) => s.status === 'PENDING'),
    [suggestions],
  );

  const primary = pendingSuggestions[0] ?? null;
  if (!primary) {
    return null;
  }

  const extraCount = pendingSuggestions.length - 1;
  const isDismissing = dismissingId === primary.transaction_id;

  const handleDismiss = async () => {
    if (!canWrite || isDismissing) {
      return;
    }
    setDismissingId(primary.transaction_id);
    try {
      await api.dismissPaydaySuggestion(primary.transaction_id, workspaceId);
      onDismissed(primary);
    } catch (err) {
      onError?.(formatApiError(err));
    } finally {
      setDismissingId(null);
    }
  };

  return (
    <section
      aria-label={t.intelligence.paydaySorter.bannerBadge}
      className="rounded-2xl border border-[#FFD8BF] bg-[#FFF0E6]/75 p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#FF5500] text-white shadow-xs">
            <Sparkles className="h-5 w-5" />
          </div>

          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="orange">{t.intelligence.paydaySorter.bannerBadge}</Badge>
              {extraCount > 0 ? (
                <Badge tone="warm" className="font-num">
                  {t.intelligence.paydaySorter.bannerMoreCount(extraCount)}
                </Badge>
              ) : null}
            </div>

            <p className="font-display text-sm font-semibold leading-snug text-[#111317] sm:text-[15px]">
              {t.intelligence.paydaySorter.bannerHeadlinePrefix}{' '}
              <MoneyAmount
                cents={primary.amount_cents}
                currency={primary.currency}
                className="font-bold text-[#D9480F]"
              />{' '}
              {t.intelligence.paydaySorter.bannerHeadlineSuffix}
            </p>

            <p className="truncate text-xs text-[#475569]">
              {t.intelligence.paydaySorter.bannerSourceMeta(
                primary.source_account_name,
                formatDate(primary.payday_date),
              )}{' '}
              · {primary.description}
            </p>

            {!canWrite ? (
              <p className="text-[11px] font-medium text-[#92400E]">
                {t.common.readOnlyHint}
              </p>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={!canWrite || isDismissing}
            onClick={() => void handleDismiss()}
            className="rounded-xl border border-[#E2E8F0] bg-white px-3.5 py-2 text-xs font-semibold text-[#475569] transition-colors hover:border-[#CBD5E1] hover:bg-[#F9FAFC] hover:text-[#111317] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isDismissing
              ? t.intelligence.paydaySorter.dismissingCta
              : t.intelligence.paydaySorter.dismissCta}
          </button>

          <button
            type="button"
            disabled={!canWrite || isDismissing}
            onClick={() => onOpenModal(primary)}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#E64D00] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <span>{t.intelligence.paydaySorter.sortNowCta}</span>
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </section>
  );
}

export interface PaydaySorterModalProps {
  isOpen: boolean;
  onClose: () => void;
  workspaceId: string;
  suggestion: PaydaySuggestionItem | null;
  rule: PaydayRuleItem | null;
  canWrite: boolean;
  onApplied: (result: ApplyPaydaySuggestionResponse, suggestion: PaydaySuggestionItem) => void;
  onDismissed: (suggestion: PaydaySuggestionItem) => void;
  onNavigateBuckets?: () => void;
}

export function PaydaySorterModal({
  isOpen,
  onClose,
  workspaceId,
  suggestion,
  rule,
  canWrite,
  onApplied,
  onDismissed,
  onNavigateBuckets,
}: PaydaySorterModalProps) {
  const { t, formatDate, formatPercentFromBps, formatApiError } = useI18n();

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  const [prioritizeDrift, setPrioritizeDrift] = useState(false);
  const [saveAsDefaultRule, setSaveAsDefaultRule] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState('');
  const [applying, setApplying] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const isBusy = applying || dismissing;

  useEffect(() => {
    if (isOpen && suggestion) {
      setPrioritizeDrift(rule?.prioritize_drift ?? false);
      setSaveAsDefaultRule(false);
      setIdempotencyKey(generateIdempotencyKey());
      setErrorMsg(null);
      setApplying(false);
      setDismissing(false);
    }
  }, [isOpen, suggestion, rule]);

  useModalFocusTrap({
    isOpen: isOpen && Boolean(suggestion),
    dialogRef,
    initialFocusRef: closeBtnRef,
    onClose,
    isBusy,
  });

  const activeAllocations = useMemo(() => {
    if (!suggestion) {
      return [];
    }
    return prioritizeDrift
      ? suggestion.drift_allocations
      : suggestion.standard_allocations;
  }, [suggestion, prioritizeDrift]);

  const totals = useMemo(() => {
    let totalBps = 0;
    let totalCents = 0;
    for (const line of activeAllocations) {
      totalBps += line.effective_bps;
      totalCents += line.allocated_cents;
    }
    return { totalBps, totalCents };
  }, [activeAllocations]);

  if (!isOpen || !suggestion) {
    return null;
  }

  const handleToggleDrift = () => {
    setPrioritizeDrift((prev) => !prev);
    setIdempotencyKey(generateIdempotencyKey());
    setErrorMsg(null);
  };

  const handleToggleSaveDefault = (checked: boolean) => {
    setSaveAsDefaultRule(checked);
    setIdempotencyKey(generateIdempotencyKey());
    setErrorMsg(null);
  };

  const handleApply = async () => {
    if (!canWrite || isBusy) {
      return;
    }
    setErrorMsg(null);
    setApplying(true);
    try {
      const key = idempotencyKey || generateIdempotencyKey();
      const res = await api.applyPaydaySuggestion(
        suggestion.transaction_id,
        {
          workspace_id: workspaceId,
          prioritize_drift: prioritizeDrift,
          save_as_default_rule: saveAsDefaultRule,
        },
        key,
      );
      onApplied(res, suggestion);
      onClose();
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setApplying(false);
    }
  };

  const handleDismiss = async () => {
    if (!canWrite || isBusy) {
      return;
    }
    setErrorMsg(null);
    setDismissing(true);
    try {
      await api.dismissPaydaySuggestion(suggestion.transaction_id, workspaceId);
      onDismissed(suggestion);
      onClose();
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setDismissing(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#111317]/35 p-4 backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="payday-sorter-modal-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isBusy) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        className="qg-card-elevated qg-modal-enter flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-[#E2E8F0] px-6 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#FFF0E6] text-[#FF5500]">
              <Sparkles className="h-4.5 w-4.5" />
            </div>
            <div className="min-w-0">
              <h2
                id="payday-sorter-modal-title"
                className="font-display text-base font-semibold text-[#111317]"
              >
                {t.intelligence.paydaySorter.modalTitle}
              </h2>
              <p className="mt-0.5 truncate text-xs text-[#64748B]">
                {t.intelligence.paydaySorter.modalSubtitle(
                  suggestion.description,
                  formatDate(suggestion.payday_date),
                )}
              </p>
            </div>
          </div>

          <button
            ref={closeBtnRef}
            type="button"
            disabled={isBusy}
            onClick={onClose}
            aria-label={t.common.closeModalAria}
            className="rounded-lg p-1.5 text-[#64748B] transition-colors hover:bg-[#F1F5F9] hover:text-[#111317] disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="space-y-4 overflow-y-auto px-6 py-5">
          {errorMsg ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-red-200 bg-[#FEF2F2] px-3.5 py-2.5 text-xs text-[#DC2626]"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          ) : null}

          {!canWrite ? (
            <div className="rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs font-medium text-amber-800">
              {t.common.readOnlyHint}
            </div>
          ) : null}

          {/* Source Account & Incoming Amount Strip */}
          <div className="qg-well grid gap-3 rounded-xl p-4 sm:grid-cols-3">
            <div>
              <span className="text-[11px] font-medium text-[#64748B]">
                {t.intelligence.paydaySorter.sourceAccountLabel}
              </span>
              <div className="mt-1 flex items-center gap-1.5 text-xs font-semibold text-[#111317]">
                <Wallet className="h-3.5 w-3.5 shrink-0 text-[#FF5500]" />
                <span className="truncate">{suggestion.source_account_name}</span>
              </div>
            </div>

            <div>
              <span className="text-[11px] font-medium text-[#64748B]">
                {t.intelligence.paydaySorter.paydayDateLabel}
              </span>
              <p className="font-num mt-1 text-xs font-semibold text-[#111317]">
                {formatDate(suggestion.payday_date)}
              </p>
            </div>

            <div>
              <span className="text-[11px] font-medium text-[#64748B]">
                {t.intelligence.paydaySorter.incomingAmountLabel}
              </span>
              <div className="mt-0.5 font-display text-base font-bold text-[#D9480F]">
                <MoneyAmount
                  cents={suggestion.amount_cents}
                  currency={suggestion.currency}
                />
              </div>
            </div>
          </div>

          {/* Drift Rebalance Priority Toggle */}
          <div className="flex items-center justify-between gap-4 rounded-xl border border-[#FFD8BF] bg-[#FFF0E6]/50 px-4 py-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <Scale className="h-4 w-4 shrink-0 text-[#FF5500]" />
                <span className="text-xs font-semibold text-[#111317]">
                  {t.intelligence.paydaySorter.prioritizeDriftLabel}
                </span>
                <Badge tone={prioritizeDrift ? 'orange' : 'neutral'}>
                  {prioritizeDrift
                    ? t.intelligence.paydaySorter.driftModeBadge
                    : t.intelligence.paydaySorter.standardModeBadge}
                </Badge>
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-[#475569]">
                {t.intelligence.paydaySorter.prioritizeDriftHint}
              </p>
            </div>

            <button
              type="button"
              role="switch"
              aria-checked={prioritizeDrift}
              aria-label={t.intelligence.paydaySorter.prioritizeDriftLabel}
              disabled={isBusy}
              onClick={handleToggleDrift}
              className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-[#FF5500]/40 disabled:opacity-50 ${
                prioritizeDrift ? 'bg-[#FF5500]' : 'bg-[#CBD5E1]'
              }`}
            >
              <span
                className={`inline-block h-4.5 w-4.5 transform rounded-full bg-white shadow-xs transition-transform ${
                  prioritizeDrift ? 'translate-x-5.5' : 'translate-x-1'
                }`}
              />
            </button>
          </div>

          {/* Bucket Allocations List */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-[#111317]">
                {t.intelligence.paydaySorter.allocationsHeading}
              </h3>
              <span className="font-num text-[11px] text-[#64748B]">
                {formatPercentFromBps(totals.totalBps, { trimTrailingZeros: true })}
              </span>
            </div>

            {activeAllocations.length === 0 ? (
              <div className="qg-well flex flex-col items-center justify-center rounded-xl px-4 py-7 text-center">
                <p className="max-w-sm text-xs text-[#64748B]">
                  {t.intelligence.paydaySorter.noBucketsHint}
                </p>
                {onNavigateBuckets ? (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onNavigateBuckets();
                    }}
                    className="mt-3 rounded-xl bg-[#FF5500] px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-[#E64D00]"
                  >
                    {t.intelligence.paydaySorter.configureBucketsCta}
                  </button>
                ) : null}
              </div>
            ) : (
              <div className="overflow-hidden rounded-xl border border-[#E2E8F0] bg-white">
                <div className="divide-y divide-[#F1F5F9]">
                  {activeAllocations.map((line) => {
                    const isSelfRetained =
                      line.allocated_cents > 0 &&
                      line.linked_account_id === suggestion.source_account_id;
                    const isUnlinked =
                      line.allocated_cents > 0 && !line.linked_account_id;
                    const weightShifted =
                      prioritizeDrift && line.effective_bps !== line.target_bps;

                    const targetPct = formatPercentFromBps(line.target_bps, {
                      trimTrailingZeros: true,
                    });
                    const effectivePct = formatPercentFromBps(line.effective_bps, {
                      trimTrailingZeros: true,
                    });

                    return (
                      <div
                        key={line.bucket_id}
                        className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
                      >
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-semibold text-[#111317]">
                              {line.bucket_name}
                            </span>
                            <BucketCategoryBadge category={line.category} />

                            {line.drift_bps < 0 ? (
                              <Badge tone="amber" className="font-num">
                                {t.intelligence.paydaySorter.driftUnderBadge(
                                  formatPercentFromBps(Math.abs(line.drift_bps), {
                                    trimTrailingZeros: true,
                                  }),
                                )}
                              </Badge>
                            ) : line.drift_bps > 0 ? (
                              <Badge tone="neutral" className="font-num">
                                {t.intelligence.paydaySorter.driftOverBadge(
                                  formatPercentFromBps(line.drift_bps, {
                                    trimTrailingZeros: true,
                                  }),
                                )}
                              </Badge>
                            ) : (
                              <Badge tone="neutral">
                                {t.intelligence.paydaySorter.driftOnTargetBadge}
                              </Badge>
                            )}

                            {isSelfRetained ? (
                              <Badge tone="orange">
                                {t.intelligence.paydaySorter.retainedInSourceBadge}
                              </Badge>
                            ) : isUnlinked ? (
                              <Badge tone="amber">
                                {t.intelligence.paydaySorter.unlinkedAccountBadge}
                              </Badge>
                            ) : null}
                          </div>

                          <p
                            className={`font-num text-[11px] ${
                              weightShifted
                                ? 'font-semibold text-[#D9480F]'
                                : 'text-[#64748B]'
                            }`}
                          >
                            {weightShifted
                              ? t.intelligence.paydaySorter.adjustedWeightInline(
                                  targetPct,
                                  effectivePct,
                                )
                              : t.intelligence.paydaySorter.targetWeightInline(effectivePct)}
                          </p>
                        </div>

                        <div className="shrink-0 text-right">
                          <MoneyAmount
                            cents={line.allocated_cents}
                            currency={suggestion.currency}
                            className="text-sm font-bold text-[#111317]"
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Conservation Total Row */}
                <div className="flex items-center justify-between gap-2 border-t border-[#E2E8F0] bg-[#F9FAFC] px-4 py-2.5 text-xs">
                  <span className="font-semibold text-[#475569]">
                    {t.intelligence.paydaySorter.totalConservationLabel}
                  </span>
                  <div className="flex items-center gap-3">
                    <Badge tone="orange" className="font-num">
                      {formatPercentFromBps(totals.totalBps, { trimTrailingZeros: true })}
                    </Badge>
                    <MoneyAmount
                      cents={totals.totalCents}
                      currency={suggestion.currency}
                      className="font-bold text-[#111317]"
                    />
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Save as Monthly Default Checkbox */}
          <label className="qg-well flex cursor-pointer items-start gap-3 rounded-xl px-4 py-3 select-none">
            <input
              type="checkbox"
              checked={saveAsDefaultRule}
              disabled={!canWrite || isBusy}
              onChange={(e) => handleToggleSaveDefault(e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 accent-[#FF5500]"
            />
            <span className="min-w-0">
              <span className="block text-xs font-semibold text-[#111317]">
                {t.intelligence.paydaySorter.saveAsDefaultLabel}
              </span>
              <span className="mt-0.5 block text-[11px] text-[#64748B]">
                {t.intelligence.paydaySorter.saveAsDefaultHint}
              </span>
            </span>
          </label>
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#E2E8F0] px-6 py-4">
          <div className="flex items-center gap-3">
            <button
              type="button"
              disabled={!canWrite || isBusy}
              onClick={() => void handleDismiss()}
              className="rounded-xl border border-[#E2E8F0] bg-white px-3 py-2 text-xs font-medium text-[#64748B] transition-colors hover:border-[#CBD5E1] hover:bg-[#F9FAFC] hover:text-[#111317] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {dismissing
                ? t.intelligence.paydaySorter.dismissingCta
                : t.intelligence.paydaySorter.dismissCta}
            </button>
            <span className="font-num hidden text-[10px] text-[#94A3B8] sm:inline">
              {t.common.idempotencyRef}: {idempotencyKey.slice(0, 8)}...
            </span>
          </div>

          <div className="flex items-center gap-2.5">
            <button
              type="button"
              disabled={isBusy}
              onClick={onClose}
              className="rounded-xl border border-[#E2E8F0] bg-white px-4 py-2 text-xs font-medium text-[#475569] hover:bg-[#F9FAFC] disabled:opacity-50"
            >
              {t.common.cancel}
            </button>

            <button
              type="button"
              disabled={!canWrite || isBusy || activeAllocations.length === 0}
              onClick={() => void handleApply()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#E64D00] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              <span>
                {applying
                  ? t.intelligence.paydaySorter.applyingDistributionCta
                  : t.intelligence.paydaySorter.applyDistributionCta}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
