import {
  AlertTriangle,
  ArrowRightLeft,
  CheckCircle2,
  Eye,
  Sparkles,
} from 'lucide-react';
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
import { getTodayIsoDate } from '../../lib/dates';
import { formatApiError } from '../../lib/errors';
import { formatBpsPercent, formatCents } from '../../lib/money';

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
      setErrorMsg('Enter an incoming amount greater than zero to preview the split.');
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
      setErrorMsg('Incoming amount must be greater than zero.');
      return;
    }
    if (!sourceAccountId) {
      setErrorMsg(`Select a ${currency} ASSET source account.`);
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
      title="Split Incoming Income"
      subtitle={`Preview exact cent allocations (${visibility} · ${currency}) and post one atomic multi-leg transfer.`}
      maxWidthClass="max-w-2xl"
    >
      <form onSubmit={(e) => void handleApply(e)} className="space-y-4">
        {errorMsg ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-200"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <span>{errorMsg}</span>
          </div>
        ) : null}

        {appliedResult ? (
          <div className="space-y-3 rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-4 text-xs text-emerald-100">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-semibold">
                <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                <span>
                  Double-Entry Split Executed
                  {appliedResult.replayed ? ' (Idempotent Replay)' : ''}
                </span>
              </div>
              <span className="font-num text-[11px] text-emerald-300">
                {appliedResult.data.effective_date}
              </span>
            </div>

            <div className="grid grid-cols-3 gap-2 rounded-lg border border-emerald-500/20 bg-[#0b1120]/70 p-2.5">
              <div>
                <span className="text-[10px] text-slate-400">Total Split</span>
                <div className="font-semibold text-slate-100">
                  <MoneyAmount cents={appliedResult.data.total_cents} currency={currency} />
                </div>
              </div>
              <div>
                <span className="text-[10px] text-slate-400">Transferred Out</span>
                <div className="font-semibold text-emerald-300">
                  <MoneyAmount
                    cents={appliedResult.data.net_transferred_cents}
                    currency={currency}
                  />
                </div>
              </div>
              <div>
                <span className="text-[10px] text-slate-400">Retained in Source</span>
                <div className="font-semibold text-teal-300">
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
                className="rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
              >
                Done
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <MoneyInput
                id="split-total-cents"
                label="Incoming Amount to Split"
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
                  className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
                >
                  Source ASSET Account <span className="text-rose-400">*</span>
                </label>
                {compatibleSources.length === 0 ? (
                  <p className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                    No active {currency} ASSET accounts available.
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
                    className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none focus:border-emerald-500/70"
                  >
                    {compatibleSources.map((acct) => {
                      const bal = assetBalances[acct.id];
                      const balText = bal
                        ? formatCents(bal.balance_cents, acct.currency, {
                            masked: isPrivacyMasked,
                          })
                        : '';
                      return (
                        <option key={acct.id} value={acct.id}>
                          {acct.name} ({acct.visibility})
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
                  className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
                >
                  Effective Date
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
                  className="font-num w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none focus:border-emerald-500/70"
                />
              </div>

              <div className="sm:col-span-2">
                <label
                  htmlFor="split-description"
                  className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
                >
                  Ledger Description (Optional)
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
                  placeholder="Monthly paycheck bucket allocation"
                  className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none placeholder:text-slate-500 focus:border-emerald-500/70"
                />
              </div>
            </div>

            {/* Preview Trigger */}
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs text-slate-400">
                Compute exact Hamilton Largest-Remainder cent allocations before moving funds.
              </p>
              <button
                type="button"
                disabled={previewing || totalCents <= 0}
                onClick={() => void handlePreview()}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-teal-500/40 bg-teal-500/15 px-3.5 py-2 text-xs font-semibold text-teal-200 transition-colors hover:bg-teal-500/25 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Eye className="h-3.5 w-3.5" />
                <span>{previewing ? 'Computing...' : 'Preview Split'}</span>
              </button>
            </div>

            {/* Preview Table */}
            {preview && previewAnalysis ? (
              <div className="bank-well space-y-3 rounded-xl p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-100">
                    <Sparkles className="h-3.5 w-3.5 text-emerald-400" />
                    <span>Exact Integer-Cent Split Preview</span>
                  </div>
                  <div className="font-num flex items-center gap-3 text-[11px] text-slate-300">
                    <span>
                      Transfer:{' '}
                      <MoneyAmount
                        cents={previewAnalysis.netTransferredCents}
                        currency={preview.currency}
                        className="font-semibold text-emerald-300"
                      />
                    </span>
                    {previewAnalysis.retainedInSourceCents > 0 ? (
                      <span>
                        Retained in Source:{' '}
                        <MoneyAmount
                          cents={previewAnalysis.retainedInSourceCents}
                          currency={preview.currency}
                          className="font-semibold text-teal-300"
                        />
                      </span>
                    ) : null}
                  </div>
                </div>

                <div className="divide-y divide-slate-800/80 rounded-lg border border-slate-800/80 bg-[#0b1120]">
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
                            <span className="font-medium text-slate-100">{alloc.name}</span>
                            <span className="font-num text-[11px] text-slate-400">
                              ({formatBpsPercent(alloc.target_bps)})
                            </span>
                            {isSelfRetained ? (
                              <Badge tone="teal">Retained in Source</Badge>
                            ) : isUnlinked ? (
                              <Badge tone="amber">Unlinked Account</Badge>
                            ) : null}
                          </div>
                          <p className="mt-0.5 text-[11px] text-slate-400">
                            {alloc.linked_account_name
                              ? `Destination: ${alloc.linked_account_name}`
                              : 'No linked ASSET account'}
                          </p>
                        </div>

                        <div className="text-right font-semibold text-slate-100">
                          <MoneyAmount
                            cents={alloc.allocated_cents}
                            currency={preview.currency}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>

                {previewAnalysis.hasBlockingUnlinked ? (
                  <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                    Link an active {preview.currency} ASSET account to{' '}
                    <strong>
                      {previewAnalysis.unlinkedFunded.map((u) => u.name).join(', ')}
                    </strong>{' '}
                    in <strong>Edit Allocation Rules</strong> before applying this split.
                  </div>
                ) : previewAnalysis.hasNoExternalTransfer ? (
                  <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                    All funded buckets point to the selected source account — choose a different
                    source account so at least one external transfer leg is posted.
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="flex items-center justify-between gap-2 border-t border-slate-800 pt-4">
              <span className="font-num truncate text-[10px] text-slate-500">
                Idempotency-Key: {idempotencyKey.slice(0, 8)}...
              </span>
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-lg border border-slate-700 px-4 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800"
                >
                  Cancel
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
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <ArrowRightLeft className="h-3.5 w-3.5" />
                  <span>{applying ? 'Applying Split...' : 'Apply Double-Entry Split'}</span>
                </button>
              </div>
            </div>
          </>
        )}
      </form>
    </Modal>
  );
}
