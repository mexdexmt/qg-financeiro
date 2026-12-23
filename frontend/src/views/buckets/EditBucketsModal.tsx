import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  PieChart,
  Plus,
  Trash2,
} from 'lucide-react';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { api } from '../../api/client';
import type {
  Account,
  AllocationBucketItem,
  BucketCategory,
  ReplaceBucketItemInput,
  Visibility,
} from '../../api/types';
import { Modal } from '../../components/Modal';
import { useI18n } from '../../i18n/I18nContext';
import {
  BASIS_POINTS_TOTAL,
  MAX_ALLOCATION_BUCKETS,
  formatBpsForInput,
  parsePercentInputToBps,
} from '../../lib/money';

interface EditBucketsModalProps {
  isOpen: boolean;
  onClose: () => void;
  workspaceId: string;
  defaultCurrency: string;
  initialCurrency: string;
  initialVisibility: Visibility;
  existingBuckets: AllocationBucketItem[];
  assetAccounts: Account[];
  onSaved: (savedVisibility: Visibility) => void;
}

interface EditableBucketRow {
  rowKey: string;
  id?: string;
  name: string;
  category: BucketCategory;
  targetBps: number;
  targetText: string;
  linkedAccountId: string;
}

const BUCKET_CATEGORIES: readonly BucketCategory[] = [
  'EMERGENCY_RESERVE',
  'FIXED_INCOME',
  'VARIABLE_INCOME',
  'ESSENTIALS',
  'GOALS',
  'CUSTOM',
];

export function EditBucketsModal({
  isOpen,
  onClose,
  workspaceId,
  defaultCurrency,
  initialCurrency,
  initialVisibility,
  existingBuckets,
  assetAccounts,
  onSaved,
}: EditBucketsModalProps) {
  const { locale, t, formatPercentFromBps, formatApiError } = useI18n();

  const [visibility, setVisibility] = useState<Visibility>(initialVisibility);
  const [currency, setCurrency] = useState(initialCurrency || defaultCurrency);
  const [rows, setRows] = useState<EditableBucketRow[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    setVisibility(initialVisibility);
    setCurrency(initialCurrency || defaultCurrency);
    setErrorMsg(null);

    if (existingBuckets.length > 0) {
      setRows(
        existingBuckets.map((b, idx) => ({
          rowKey: `existing-${b.id}-${idx}`,
          id: b.id,
          name: b.name,
          category: b.category,
          targetBps: b.target_bps,
          targetText: formatBpsForInput(b.target_bps),
          linkedAccountId: b.linked_account_id ?? '',
        })),
      );
    } else {
      setRows([
        {
          rowKey: 'starter-0',
          name: t.enums.bucketCategory.ESSENTIALS,
          category: 'ESSENTIALS',
          targetBps: 5000,
          targetText: '50.00',
          linkedAccountId: '',
        },
        {
          rowKey: 'starter-1',
          name: t.enums.bucketCategory.EMERGENCY_RESERVE,
          category: 'EMERGENCY_RESERVE',
          targetBps: 2000,
          targetText: '20.00',
          linkedAccountId: '',
        },
        {
          rowKey: 'starter-2',
          name: t.enums.bucketCategory.FIXED_INCOME,
          category: 'FIXED_INCOME',
          targetBps: 2200,
          targetText: '22.00',
          linkedAccountId: '',
        },
        {
          rowKey: 'starter-3',
          name: t.enums.bucketCategory.GOALS,
          category: 'GOALS',
          targetBps: 800,
          targetText: '8.00',
          linkedAccountId: '',
        },
      ]);
    }
  }, [
    isOpen,
    initialVisibility,
    initialCurrency,
    defaultCurrency,
    existingBuckets,
    t.enums.bucketCategory,
  ]);

  const compatibleAssets = useMemo(
    () =>
      assetAccounts.filter(
        (a) =>
          a.type === 'ASSET' &&
          !a.is_archived &&
          a.currency === currency &&
          (visibility === 'PRIVATE' || a.visibility === 'SHARED'),
      ),
    [assetAccounts, currency, visibility],
  );

  const compatibleAssetIdSet = useMemo(
    () => new Set(compatibleAssets.map((a) => a.id)),
    [compatibleAssets],
  );

  useEffect(() => {
    setRows((prev) =>
      prev.map((row) =>
        row.linkedAccountId && !compatibleAssetIdSet.has(row.linkedAccountId)
          ? { ...row, linkedAccountId: '' }
          : row,
      ),
    );
  }, [compatibleAssetIdSet]);

  const totalBps = useMemo(() => rows.reduce((acc, row) => acc + row.targetBps, 0), [rows]);
  const remainingBps = BASIS_POINTS_TOTAL - totalBps;
  const isExactTotal = totalBps === BASIS_POINTS_TOTAL;

  const duplicateNames = useMemo(() => {
    const seen = new Set<string>();
    const dupes = new Set<string>();
    for (const r of rows) {
      const key = r.name.trim().toLowerCase();
      if (!key) continue;
      if (seen.has(key)) {
        dupes.add(key);
      } else {
        seen.add(key);
      }
    }
    return dupes;
  }, [rows]);

  const allNamesNonEmpty = rows.every((r) => r.name.trim().length > 0);
  const canSave =
    isExactTotal &&
    rows.length >= 1 &&
    rows.length <= MAX_ALLOCATION_BUCKETS &&
    allNamesNonEmpty &&
    duplicateNames.size === 0 &&
    !submitting;

  const preserveOriginalIds =
    visibility === initialVisibility && currency === (initialCurrency || defaultCurrency);

  const handleAddRow = () => {
    if (rows.length >= MAX_ALLOCATION_BUCKETS) {
      return;
    }
    const defaultBps = remainingBps > 0 ? remainingBps : 0;
    setRows((prev) => [
      ...prev,
      {
        rowKey: `new-${Date.now()}-${prev.length}`,
        name: '',
        category: 'CUSTOM',
        targetBps: defaultBps,
        targetText: formatBpsForInput(defaultBps),
        linkedAccountId: '',
      },
    ]);
  };

  const handleRemoveRow = (rowKey: string) => {
    if (rows.length <= 1) {
      return;
    }
    setRows((prev) => prev.filter((r) => r.rowKey !== rowKey));
  };

  const handleMoveRow = (index: number, direction: -1 | 1) => {
    const targetIdx = index + direction;
    if (targetIdx < 0 || targetIdx >= rows.length) {
      return;
    }
    setRows((prev) => {
      const copy = [...prev];
      const current = copy[index];
      const swap = copy[targetIdx];
      if (!current || !swap) return prev;
      copy[index] = swap;
      copy[targetIdx] = current;
      return copy;
    });
  };

  const handleAutoFillRow = (rowKey: string) => {
    setRows((prev) =>
      prev.map((r) => {
        if (r.rowKey !== rowKey) return r;
        const otherSum = prev.reduce(
          (sum, item) => (item.rowKey === rowKey ? sum : sum + item.targetBps),
          0,
        );
        const target = Math.max(0, Math.min(BASIS_POINTS_TOTAL, BASIS_POINTS_TOTAL - otherSum));
        return {
          ...r,
          targetBps: target,
          targetText: formatBpsForInput(target),
        };
      }),
    );
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (!isExactTotal) {
      setErrorMsg(t.buckets.errBpsSum);
      return;
    }
    if (!allNamesNonEmpty) {
      setErrorMsg(t.buckets.errEmptyBucketName);
      return;
    }
    if (duplicateNames.size > 0) {
      setErrorMsg(t.buckets.errDuplicateBucketName);
      return;
    }

    const bucketsPayload: ReplaceBucketItemInput[] = rows.map((row, idx) => ({
      ...(preserveOriginalIds && row.id ? { id: row.id } : {}),
      name: row.name.trim(),
      category: row.category,
      target_bps: row.targetBps,
      linked_account_id: row.linkedAccountId || null,
      sort_order: idx,
    }));

    setSubmitting(true);
    try {
      await api.replaceBuckets({
        workspace_id: workspaceId,
        visibility,
        currency,
        buckets: bucketsPayload,
      });
      onSaved(visibility);
      onClose();
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const meterPct = Math.min(100, Math.round((totalBps / BASIS_POINTS_TOTAL) * 100));

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={t.buckets.editModalTitle}
      subtitle={t.buckets.editModalSubtitle}
      maxWidthClass="max-w-3xl"
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        {errorMsg ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-red-200 bg-[#FEF2F2] px-3 py-2.5 text-xs text-[#DC2626]"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        ) : null}

        {/* Scope & Currency Row */}
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label
              htmlFor="buckets-scope-visibility"
              className="mb-1 block text-xs font-medium text-[#475569]"
            >
              {t.buckets.scopeVisibilityLabel}
            </label>
            <select
              id="buckets-scope-visibility"
              value={visibility}
              onChange={(e) => setVisibility(e.target.value as Visibility)}
              className="qg-input w-full rounded-xl px-3 py-2 text-xs font-medium"
            >
              <option value="PRIVATE">{t.buckets.scopePrivateOption}</option>
              <option value="SHARED">{t.buckets.scopeSharedOption}</option>
            </select>
          </div>

          <div>
            <label
              htmlFor="buckets-scope-currency"
              className="mb-1 block text-xs font-medium text-[#475569]"
            >
              {t.cards.currencyLabel}
            </label>
            <select
              id="buckets-scope-currency"
              value={currency}
              onChange={(e) => setCurrency(e.target.value)}
              className="qg-input w-full rounded-xl px-3 py-2 text-xs font-medium"
            >
              <option value="BRL">BRL</option>
              <option value="USD">USD</option>
              <option value="EUR">EUR</option>
            </select>
          </div>
        </div>

        {/* Live 100.00% Basis-Points Progress Meter (Zero Green!) */}
        <div
          className={`rounded-xl border p-3.5 ${
            isExactTotal
              ? 'border-[#FFD8BF] bg-[#FFF0E6]'
              : totalBps > BASIS_POINTS_TOTAL
                ? 'border-red-200 bg-[#FEF2F2]'
                : 'border-amber-200 bg-amber-50'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2 font-semibold">
              {isExactTotal ? (
                <CheckCircle2 className="h-4 w-4 text-[#D9480F]" />
              ) : (
                <PieChart className="h-4 w-4 text-amber-600" />
              )}
              <span className="font-num text-[#111317]">
                {t.buckets.totalMeterPrefix(formatPercentFromBps(totalBps))}
              </span>
              <span className="font-num text-[11px] font-normal text-[#64748B]">
                ({totalBps.toLocaleString(locale)} / 10,000 bps)
              </span>
            </div>
            <span
              className={`font-num text-xs font-semibold ${
                isExactTotal
                  ? 'text-[#D9480F]'
                  : remainingBps > 0
                    ? 'text-amber-800'
                    : 'text-[#DC2626]'
              }`}
            >
              {isExactTotal
                ? t.buckets.exactReady
                : remainingBps > 0
                  ? t.buckets.remainingPct(formatPercentFromBps(remainingBps))
                  : t.buckets.overLimitPct(formatPercentFromBps(Math.abs(remainingBps)))}
            </span>
          </div>
          <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-white/90">
            <div
              className={`h-full rounded-full transition-all ${
                isExactTotal
                  ? 'bg-[#FF5500]'
                  : totalBps > BASIS_POINTS_TOTAL
                    ? 'bg-[#DC2626]'
                    : 'bg-[#FF8533]'
              }`}
              style={{ width: `${meterPct}%` }}
            />
          </div>
        </div>

        {/* Bucket Rows */}
        <div className="space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[#475569]">
              {t.buckets.bucketsCountLabel(rows.length, MAX_ALLOCATION_BUCKETS)}
            </span>
            <button
              type="button"
              onClick={handleAddRow}
              disabled={rows.length >= MAX_ALLOCATION_BUCKETS}
              className="inline-flex items-center gap-1 rounded-lg border border-[#FFD8BF] bg-[#FFF0E6] px-2.5 py-1 text-xs font-semibold text-[#D9480F] hover:bg-[#FFE3D1] disabled:opacity-40"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t.buckets.addBucketCta}</span>
            </button>
          </div>

          {rows.map((row, idx) => {
            const nameLower = row.name.trim().toLowerCase();
            const isDuplicateName = nameLower.length > 0 && duplicateNames.has(nameLower);
            const chosenByOtherRows = new Set(
              rows
                .filter((r) => r.rowKey !== row.rowKey && r.linkedAccountId)
                .map((r) => r.linkedAccountId),
            );

            return (
              <div
                key={row.rowKey}
                className="qg-well grid items-start gap-2.5 rounded-xl p-3 sm:grid-cols-12"
              >
                {/* Reorder Controls */}
                <div className="flex items-center gap-1 sm:col-span-1 sm:flex-col sm:pt-4">
                  <button
                    type="button"
                    disabled={idx === 0}
                    onClick={() => handleMoveRow(idx, -1)}
                    aria-label={t.buckets.moveUpAria(idx + 1)}
                    className="rounded p-1 text-[#64748B] hover:bg-white hover:text-[#111317] disabled:opacity-25"
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={idx === rows.length - 1}
                    onClick={() => handleMoveRow(idx, 1)}
                    aria-label={t.buckets.moveDownAria(idx + 1)}
                    className="rounded p-1 text-[#64748B] hover:bg-white hover:text-[#111317] disabled:opacity-25"
                  >
                    <ArrowDown className="h-3.5 w-3.5" />
                  </button>
                </div>

                {/* Bucket Name & Category */}
                <div className="space-y-2 sm:col-span-4">
                  <div>
                    <label
                      htmlFor={`bucket-name-${row.rowKey}`}
                      className="mb-1 block text-[11px] font-medium text-[#64748B]"
                    >
                      {t.buckets.bucketNameLabel}
                    </label>
                    <input
                      id={`bucket-name-${row.rowKey}`}
                      type="text"
                      required
                      maxLength={100}
                      value={row.name}
                      onChange={(e) =>
                        setRows((prev) =>
                          prev.map((r) =>
                            r.rowKey === row.rowKey ? { ...r, name: e.target.value } : r,
                          ),
                        )
                      }
                      placeholder={t.buckets.bucketNamePlaceholder}
                      className={`qg-input w-full rounded-xl px-2.5 py-2 text-xs placeholder:text-[#94A3B8] ${
                        isDuplicateName ? 'border-[#DC2626]' : ''
                      }`}
                    />
                    {isDuplicateName ? (
                      <p className="mt-0.5 text-[10px] text-[#DC2626]">
                        {t.buckets.duplicateNameHint}
                      </p>
                    ) : null}
                  </div>

                  <select
                    aria-label={t.buckets.categoryAria(idx + 1)}
                    value={row.category}
                    onChange={(e) =>
                      setRows((prev) =>
                        prev.map((r) =>
                          r.rowKey === row.rowKey
                            ? { ...r, category: e.target.value as BucketCategory }
                            : r,
                        ),
                      )
                    }
                    className="qg-input w-full rounded-xl px-2.5 py-1.5 text-[11px] text-[#475569]"
                  >
                    {BUCKET_CATEGORIES.map((cat) => (
                      <option key={cat} value={cat}>
                        {t.enums.bucketCategory[cat]}
                      </option>
                    ))}
                  </select>
                </div>

                {/* Target Percentage */}
                <div className="sm:col-span-3">
                  <label
                    htmlFor={`bucket-bps-${row.rowKey}`}
                    className="mb-1 block text-[11px] font-medium text-[#64748B]"
                  >
                    {t.buckets.targetPctLabel} ({row.targetBps} bps)
                  </label>
                  <div className="flex items-center rounded-xl border border-[#CBD5E1] bg-white px-2.5 focus-within:border-[#FF5500] focus-within:ring-3 focus-within:ring-[#FF5500]/15">
                    <input
                      id={`bucket-bps-${row.rowKey}`}
                      type="text"
                      inputMode="decimal"
                      autoComplete="off"
                      value={row.targetText}
                      onChange={(e) => {
                        const raw = e.target.value;
                        const parsedBps = parsePercentInputToBps(raw);
                        setRows((prev) =>
                          prev.map((r) =>
                            r.rowKey === row.rowKey
                              ? { ...r, targetText: raw, targetBps: parsedBps }
                              : r,
                          ),
                        );
                      }}
                      onBlur={() =>
                        setRows((prev) =>
                          prev.map((r) =>
                            r.rowKey === row.rowKey
                              ? { ...r, targetText: formatBpsForInput(r.targetBps) }
                              : r,
                          ),
                        )
                      }
                      className="font-num w-full bg-transparent py-2 text-right text-xs font-semibold text-[#111317] outline-none"
                    />
                    <span className="font-num ml-1 select-none text-xs text-[#64748B]">%</span>
                  </div>
                  {!isExactTotal ? (
                    <button
                      type="button"
                      onClick={() => handleAutoFillRow(row.rowKey)}
                      className="mt-1 text-[10px] font-semibold text-[#FF5500] hover:text-[#D9480F]"
                    >
                      {t.buckets.balanceToHundredCta}
                    </button>
                  ) : null}
                </div>

                {/* Linked Account */}
                <div className="sm:col-span-3">
                  <label
                    htmlFor={`bucket-acct-${row.rowKey}`}
                    className="mb-1 block text-[11px] font-medium text-[#64748B]"
                  >
                    {t.buckets.linkedAccountLabel}
                  </label>
                  <select
                    id={`bucket-acct-${row.rowKey}`}
                    value={row.linkedAccountId}
                    onChange={(e) =>
                      setRows((prev) =>
                        prev.map((r) =>
                          r.rowKey === row.rowKey
                            ? { ...r, linkedAccountId: e.target.value }
                            : r,
                        ),
                      )
                    }
                    className="qg-input w-full rounded-xl px-2.5 py-2 text-xs"
                  >
                    <option value="">{t.buckets.unlinkedOption}</option>
                    {compatibleAssets.map((acct) => {
                      const usedElsewhere = chosenByOtherRows.has(acct.id);
                      return (
                        <option key={acct.id} value={acct.id} disabled={usedElsewhere}>
                          {acct.name} ({t.enums.visibility[acct.visibility]})
                          {usedElsewhere ? t.buckets.alreadyLinkedSuffix : ''}
                        </option>
                      );
                    })}
                  </select>
                </div>

                {/* Remove */}
                <div className="flex justify-end sm:col-span-1 sm:pt-5">
                  <button
                    type="button"
                    disabled={rows.length <= 1}
                    onClick={() => handleRemoveRow(row.rowKey)}
                    aria-label={t.buckets.removeBucketAria(idx + 1)}
                    className="rounded-lg p-1.5 text-[#94A3B8] hover:bg-[#FEF2F2] hover:text-[#DC2626] disabled:opacity-25"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        <div className="flex items-center justify-end gap-2.5 border-t border-[#E2E8F0] pt-4">
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl border border-[#E2E8F0] bg-white px-4 py-2 text-xs font-medium text-[#475569] hover:bg-[#F9FAFC]"
          >
            {t.common.cancel}
          </button>
          <button
            type="submit"
            disabled={!canSave}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white hover:bg-[#E64D00] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <CheckCircle2 className="h-3.5 w-3.5" />
            <span>{submitting ? t.buckets.savingRulesCta : t.buckets.saveRulesCta}</span>
          </button>
        </div>
      </form>
    </Modal>
  );
}
