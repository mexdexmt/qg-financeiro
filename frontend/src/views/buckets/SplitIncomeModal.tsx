import { AlertTriangle, ArrowRightLeft, CheckCircle2, Eye, Sparkles } from 'lucide-react';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { api, generateIdempotencyKey } from '../../api/client';
import type {
  Account,
  AccountBalanceResponse,
  ApplySplitResponse,
  PreviewSplitResponse,
  Visibility,
} from '../../api/types';
import { Badge } from '../../components/Badge';
import { Modal } from '../../components/Modal';
import { MoneyAmount } from '../../components/MoneyAmount';
import { MoneyInput } from '../../components/MoneyInput';
import { usePrivacy } from '../../context/PrivacyContext';
import { useI18n } from '../../i18n/I18nContext';
import { getTodayIsoDate } from '../../lib/dates';

interface SplitIncomeModalProps {
  isOpen: boolean;
  onClose: () => void;
  workspaceId: string;
  currency: string;
  visibility: Visibility;
  assetAccounts: Account[];
  assetBalances: Record<string, AccountBalanceResponse>;
  onApplied: () => void;
}

export function SplitIncomeModal({
  isOpen,
  onClose,
  workspaceId,
  currency,
  visibility,
  assetAccounts,
  assetBalances,
  onApplied,
}: SplitIncomeModalProps) {
  const { isPrivacyMasked } = usePrivacy();
  const { t, formatCurrency, formatDate, formatPercentFromBps, formatApiError } = useI18n();

  const [totalCents, setTotalCents] = useState(0);
  const [sourceAccountId, setSourceAccountId] = useState('');
  const [effectiveDate, setEffectiveDate] = useState(getTodayIsoDate());
  const [description, setDescription] = useState('');
  const [idempotencyKey, setIdempotencyKey] = useState('');

  const [preview, setPreview] = useState<PreviewSplitResponse | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [appliedResult, setAppliedResult] = useState<{
    data: ApplySplitResponse;
    replayed: boolean;
  } | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const compatibleSources = useMemo(
    () =>
      assetAccounts.filter(
        (a) => a.type === 'ASSET' && !a.is_archived && a.currency === currency,
      ),
    [assetAccounts, currency],
  );

  useEffect(() => {
    if (isOpen) {
      setTotalCents(0);
      setSourceAccountId(compatibleSources[0]?.id ?? '');
      setEffectiveDate(getTodayIsoDate());
      setDescription('');
      setIdempotencyKey(generateIdempotencyKey());
      setPreview(null);
      setAppliedResult(null);
      setErrorMsg(null);
    }
  }, [isOpen, compatibleSources]);

  const handlePayloadInputChanged = () => {
    setPreview(null);
    setAppliedResult(null);
    setErrorMsg(null);
    setIdempotencyKey(generateIdempotencyKey());
  };

  const handlePreview = async () => {
    setErrorMsg(null);
    setAppliedResult(null);

    if (totalCents <= 0) {
      setErrorMsg(t.buckets.errPreviewAmount);
      return;
    }

    setPreviewing(true);
    try {
      const res = await api.previewBucketSplit({
        workspace_id: workspaceId,
        total_cents: totalCents,
        currency,
        visibility,
      });
      setPreview(res);
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setPreviewing(false);
    }
  };

  const previewAnalysis = useMemo(() => {
    if (!preview) {
      return null;
    }
    const unlinkedFunded = preview.allocations.filter(
      (a) => a.allocated_cents > 0 && !a.linked_account_id,
    );
    const retainedInSourceCents = preview.allocations
      .filter((a) => a.allocated_cents > 0 && a.linked_account_id === sourceAccountId)
      .reduce((sum, a) => sum + a.allocated_cents, 0);
    const netTransferredCents = preview.total_cents - retainedInSourceCents;

    return {
      unlinkedFunded,
      retainedInSourceCents,
      netTransferredCents,
      hasBlockingUnlinked: unlinkedFunded.length > 0,
      hasNoExternalTransfer: netTransferredCents <= 0,
    };
  }, [preview, sourceAccountId]);

  const handleApply = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (totalCents <= 0) {
      setErrorMsg(t.buckets.errApplyAmount);
      return;
    }
    if (!sourceAccountId) {
      setErrorMsg(t.buckets.errApplySource(currency));
      return;
    }

    setApplying(true);
    try {
      const res = await api.applyBucketSplit(
        {
          workspace_id: workspaceId,
          source_account_id: sourceAccountId,
          total_cents: totalCents,
          effective_date: effectiveDate,
          ...(description.trim().length > 0 ? { description: description.trim() } : {}),
          currency,
          visibility,
        },
        idempotencyKey || generateIdempotencyKey(),
      );
      setAppliedResult(res);
      onApplied();
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setApplying(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={t.buckets.splitModalTitle}
      subtitle={t.buckets.splitModalSubtitle(t.enums.visibility[visibility], currency)}
      maxWidthClass="max-w-2xl"
    >
      <form onSubmit={(e) => void handleApply(e)} className="space-y-4">
        {errorMsg ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-red-200 bg-[#FEF2F2] px-3 py-2.5 text-xs text-[#DC2626]"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        ) : null}

        {appliedResult ? (
          <div className="space-y-3 rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] p-4 text-xs text-[#9A3412]">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-semibold text-[#111317]">
                <CheckCircle2 className="h-4 w-4 text-[#D9480F]" />
                <span>
                  {t.buckets.splitExecutedTitle}
                  {appliedResult.replayed ? ` ${t.buckets.splitExecutedReplay}` : ''}
                </span>
              </div>
              <span className="font-num text-[11px] font-medium text-[#D9480F]">
                {formatDate(appliedResult.data.effective_date)}
              </span>
            </div>

            <div className="grid grid-cols-3 gap-2 rounded-xl border border-[#FFD8BF] bg-white p-3">
              <div>
                <span className="text-[10px] text-[#64748B]">{t.buckets.splitTotalLabel}</span>
                <div className="font-semibold text-[#111317]">
                  <MoneyAmount cents={appliedResult.data.total_cents} currency={currency} />
                </div>
              </div>
              <div>
                <span className="text-[10px] text-[#64748B]">
                  {t.buckets.splitTransferredLabel}
                </span>
                <div className="font-semibold text-[#D9480F]">
                  <MoneyAmount
                    cents={appliedResult.data.net_transferred_cents}
                    currency={currency}
                  />
                </div>
              </div>
              <div>
                <span className="text-[10px] text-[#64748B]">{t.buckets.splitRetainedLabel}</span>
                <div className="font-semibold text-[#475569]">
                  <MoneyAmount
                    cents={appliedResult.data.retained_in_source_cents}
                    currency={currency}
                  />
                </div>
              </div>
            </div>

            <div className="flex justify-end">
              <button
                type="button"
                onClick={onClose}
                className="rounded-xl bg-[#FF5500] px-4 py-1.5 text-xs font-semibold text-white hover:bg-[#E64D00]"
              >
                {t.common.done}
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <MoneyInput
                id="split-total-cents"
                label={t.buckets.incomingAmountLabel}
                valueCents={totalCents}
                onChangeCents={(v) => {
                  setTotalCents(v);
                  handlePayloadInputChanged();
                }}
                currency={currency}
                required
              />

              <div>
                <label
                  htmlFor="split-source-account"
                  className="mb-1.5 block text-xs font-medium text-[#475569]"
                >
                  {t.buckets.sourceAccountLabel} <span className="text-[#DC2626]">*</span>
                </label>
                {compatibleSources.length === 0 ? (
                  <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                    {t.buckets.noSourceAccounts(currency)}
                  </p>
                ) : (
                  <select
                    id="split-source-account"
                    value={sourceAccountId}
                    onChange={(e) => {
                      setSourceAccountId(e.target.value);
                      setIdempotencyKey(generateIdempotencyKey());
                      setErrorMsg(null);
                    }}
                    className="qg-input w-full rounded-xl px-3 py-2.5 text-sm"
                  >
                    {compatibleSources.map((acct) => {
                      const bal = assetBalances[acct.id];
                      const balText = bal
                        ? formatCurrency(bal.balance_cents, acct.currency, {
                            masked: isPrivacyMasked,
                          })
                        : '';
                      return (
                        <option key={acct.id} value={acct.id}>
                          {acct.name} ({t.enums.visibility[acct.visibility]})
                          {balText ? ` — ${balText}` : ''}
                        </option>
                      );
                    })}
                  </select>
                )}
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-3">
              <div>
                <label
                  htmlFor="split-effective-date"
                  className="mb-1.5 block text-xs font-medium text-[#475569]"
                >
                  {t.buckets.splitDateLabel}
                </label>
                <input
                  id="split-effective-date"
                  type="date"
                  required
                  value={effectiveDate}
                  onChange={(e) => {
                    setEffectiveDate(e.target.value);
                    setIdempotencyKey(generateIdempotencyKey());
                  }}
                  className="qg-input font-num w-full rounded-xl px-3 py-2.5 text-sm"
                />
              </div>

              <div className="sm:col-span-2">
                <label
                  htmlFor="split-description"
                  className="mb-1.5 block text-xs font-medium text-[#475569]"
                >
                  {t.buckets.splitDescLabel}
                </label>
                <input
                  id="split-description"
                  type="text"
                  maxLength={255}
                  value={description}
                  onChange={(e) => {
                    setDescription(e.target.value);
                    setIdempotencyKey(generateIdempotencyKey());
                  }}
                  placeholder={t.buckets.splitDescPlaceholder}
                  className="qg-input w-full rounded-xl px-3 py-2.5 text-sm placeholder:text-[#94A3B8]"
                />
              </div>
            </div>

            {/* Preview Trigger */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-[#64748B]">{t.buckets.previewHint}</p>
              <button
                type="button"
                disabled={previewing || totalCents <= 0}
                onClick={() => void handlePreview()}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] px-3.5 py-2 text-xs font-semibold text-[#D9480F] transition-colors hover:bg-[#FFE3D1] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Eye className="h-3.5 w-3.5" />
                <span>{previewing ? t.buckets.previewingCta : t.buckets.previewCta}</span>
              </button>
            </div>

            {/* Preview Table */}
            {preview && previewAnalysis ? (
              <div className="qg-well space-y-3 rounded-xl p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-[#111317]">
                    <Sparkles className="h-3.5 w-3.5 text-[#FF5500]" />
                    <span>{t.buckets.previewTitle}</span>
                  </div>
                  <div className="font-num flex flex-wrap items-center gap-3 text-[11px] text-[#64748B]">
                    <span>
                      {t.buckets.splitTransferredLabel}:{' '}
                      <MoneyAmount
                        cents={previewAnalysis.netTransferredCents}
                        currency={preview.currency}
                        className="font-semibold text-[#D9480F]"
                      />
                    </span>
                    {previewAnalysis.retainedInSourceCents > 0 ? (
                      <span>
                        {t.buckets.splitRetainedLabel}:{' '}
                        <MoneyAmount
                          cents={previewAnalysis.retainedInSourceCents}
                          currency={preview.currency}
                          className="font-semibold text-[#111317]"
                        />
                      </span>
                    ) : null}
                  </div>
                </div>

                <div className="divide-y divide-[#F1F5F9] rounded-xl border border-[#E2E8F0] bg-white">
                  {preview.allocations.map((alloc) => {
                    const isSelfRetained =
                      alloc.allocated_cents > 0 && alloc.linked_account_id === sourceAccountId;
                    const isUnlinked = alloc.allocated_cents > 0 && !alloc.linked_account_id;
                    return (
                      <div
                        key={alloc.bucket_id}
                        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-semibold text-[#111317]">{alloc.name}</span>
                            <span className="font-num text-[11px] text-[#64748B]">
                              ({formatPercentFromBps(alloc.target_bps)})
                            </span>
                            {isSelfRetained ? (
                              <Badge tone="orange">{t.buckets.retainedBadge}</Badge>
                            ) : isUnlinked ? (
                              <Badge tone="amber">{t.buckets.unlinkedAccountBadge}</Badge>
                            ) : null}
                          </div>
                          <p className="mt-0.5 text-[11px] text-[#64748B]">
                            {alloc.linked_account_name
                              ? t.buckets.destinationPrefix(alloc.linked_account_name)
                              : t.buckets.noDestinationAccount}
                          </p>
                        </div>

                        <div className="text-right font-semibold text-[#111317]">
                          <MoneyAmount cents={alloc.allocated_cents} currency={preview.currency} />
                        </div>
                      </div>
                    );
                  })}
                </div>

                {previewAnalysis.hasBlockingUnlinked ? (
                  <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                    {t.buckets.unlinkedBlockingWarn(
                      previewAnalysis.unlinkedFunded.map((u) => u.name).join(', '),
                      preview.currency,
                    )}
                  </div>
                ) : previewAnalysis.hasNoExternalTransfer ? (
                  <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                    {t.buckets.noExternalTransferWarn}
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="flex items-center justify-between gap-2 border-t border-[#E2E8F0] pt-4">
              <span className="font-num truncate text-[10px] text-[#94A3B8]">
                {t.common.idempotencyRef}: {idempotencyKey.slice(0, 8)}...
              </span>
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-xl border border-[#E2E8F0] bg-white px-4 py-2 text-xs font-medium text-[#475569] hover:bg-[#F9FAFC]"
                >
                  {t.common.cancel}
                </button>
                <button
                  type="submit"
                  disabled={
                    applying ||
                    totalCents <= 0 ||
                    !sourceAccountId ||
                    Boolean(previewAnalysis?.hasBlockingUnlinked) ||
                    Boolean(previewAnalysis?.hasNoExternalTransfer)
                  }
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white hover:bg-[#E64D00] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <ArrowRightLeft className="h-3.5 w-3.5" />
                  <span>{applying ? t.buckets.applyingSplitCta : t.buckets.applySplitCta}</span>
                </button>
              </div>
            </div>
          </>
        )}
      </form>
    </Modal>
  );
}
