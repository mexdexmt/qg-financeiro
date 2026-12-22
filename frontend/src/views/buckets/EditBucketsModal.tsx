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
import { formatApiError } from '../../lib/errors';
import {
  BASIS_POINTS_TOTAL,
  MAX_ALLOCATION_BUCKETS,
  formatBpsForInput,
  formatBpsPercent,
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

const BUCKET_CATEGORIES: ReadonlyArray<{ value: BucketCategory; label: string }> = [
  { value: 'EMERGENCY_RESERVE', label: 'Emergency Reserve' },
  { value: 'FIXED_INCOME', label: 'Fixed Income' },
  { value: 'VARIABLE_INCOME', label: 'Variable Income' },
  { value: 'ESSENTIALS', label: 'Essentials' },
  { value: 'GOALS', label: 'Goals' },
  { value: 'CUSTOM', label: 'Custom' },
];

function buildStarterRows(): EditableBucketRow[] {
  return [
    {
      rowKey: 'starter-0',
      name: 'Essentials & Living',
      category: 'ESSENTIALS',
      targetBps: 5000,
      targetText: '50.00',
      linkedAccountId: '',
    },
    {
      rowKey: 'starter-1',
      name: 'Emergency Reserve',
      category: 'EMERGENCY_RESERVE',
      targetBps: 2000,
      targetText: '20.00',
      linkedAccountId: '',
    },
    {
      rowKey: 'starter-2',
      name: 'Long-Term Investments',
      category: 'FIXED_INCOME',
      targetBps: 2200,
      targetText: '22.00',
      linkedAccountId: '',
    },
    {
      rowKey: 'starter-3',
      name: 'Short-Term Goals',
      category: 'GOALS',
      targetBps: 800,
      targetText: '8.00',
      linkedAccountId: '',
    },
  ];
}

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
      setRows(buildStarterRows());
    }
  }, [isOpen, initialVisibility, initialCurrency, defaultCurrency, existingBuckets]);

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

  // Clear incompatible linkedAccountIds when scope visibility or currency changes
  useEffect(() => {
    setRows((prev) =>
      prev.map((row) =>
        row.linkedAccountId && !compatibleAssetIdSet.has(row.linkedAccountId)
          ? { ...row, linkedAccountId: '' }
          : row,
      ),
    );
  }, [compatibleAssetIdSet]);

  const totalBps = useMemo(
    () => rows.reduce((acc, row) => acc + row.targetBps, 0),
    [rows],
  );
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
      setErrorMsg('Bucket percentages must sum to exactly 100.00% (10,000 basis points).');
      return;
    }
    if (!allNamesNonEmpty) {
      setErrorMsg('Every allocation bucket must have a non-empty name.');
      return;
    }
    if (duplicateNames.size > 0) {
      setErrorMsg('Bucket names must be unique (case-insensitive).');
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
      title="Edit Allocation Rules (10,000 bps)"
      subtitle="Define 1–20 buckets summing to exactly 100.00% and link distinct ASSET accounts."
      maxWidthClass="max-w-3xl"
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        {errorMsg ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-200"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <span>{errorMsg}</span>
          </div>
        ) : null}

        {/* Scope & Currency Row */}
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label
              htmlFor="buckets-scope-visibility"
              className="mb-1 block text-xs font-medium uppercase tracking-wider text-slate-400"
            >
              Scope Visibility
            </label>
            <select
              id="buckets-scope-visibility"
              value={visibility}
              onChange={(e) => setVisibility(e.target.value as Visibility)}
              className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2 text-xs font-medium text-slate-100 outline-none focus:border-emerald-500/70"
            >
              <option value="PRIVATE">PRIVATE (Personal Allocation Plan)</option>
              <option value="SHARED">SHARED (Workspace / Family Plan)</option>
            </select>
          </div>

          <div>
            <label
              htmlFor="buckets-scope-currency"
              className="mb-1 block text-xs font-medium uppercase tracking-wider text-slate-400"
            >
              Currency
            </label>
            <select
              id="buckets-scope-currency"
              value={currency}
              onChange={(e) => setCurrency(e.target.value)}
              className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2 text-xs font-medium text-slate-100 outline-none focus:border-emerald-500/70"
            >
              <option value="BRL">BRL — Brazilian Real</option>
              <option value="USD">USD — US Dollar</option>
              <option value="EUR">EUR — Euro</option>
            </select>
          </div>
        </div>

        {/* Live 100.00% Basis-Points Progress Meter */}
        <div
          className={`rounded-xl border p-3.5 ${
            isExactTotal
              ? 'border-emerald-500/40 bg-emerald-500/10'
              : totalBps > BASIS_POINTS_TOTAL
                ? 'border-rose-500/40 bg-rose-500/10'
                : 'border-amber-500/40 bg-amber-500/10'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2 font-semibold">
              {isExactTotal ? (
                <CheckCircle2 className="h-4 w-4 text-emerald-400" />
              ) : (
                <PieChart className="h-4 w-4 text-amber-400" />
              )}
              <span className="font-num text-slate-100">
                Total: {formatBpsPercent(totalBps)} / 100.00%
              </span>
              <span className="font-num text-[11px] font-normal text-slate-300">
                ({totalBps.toLocaleString('en-US')} / 10,000 bps)
              </span>
            </div>
            <span
              className={`font-num text-xs font-semibold ${
                isExactTotal
                  ? 'text-emerald-300'
                  : remainingBps > 0
                    ? 'text-amber-300'
                    : 'text-rose-300'
              }`}
            >
              {isExactTotal
                ? 'Exact 100.00% — Ready to save'
                : remainingBps > 0
                  ? `${formatBpsPercent(remainingBps)} remaining`
                  : `${formatBpsPercent(Math.abs(remainingBps))} over limit`}
            </span>
          </div>
          <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-slate-900/90">
            <div
              className={`h-full rounded-full transition-all ${
                isExactTotal
                  ? 'bg-emerald-500'
                  : totalBps > BASIS_POINTS_TOTAL
                    ? 'bg-rose-500'
                    : 'bg-amber-400'
              }`}
              style={{ width: `${meterPct}%` }}
            />
          </div>
        </div>

        {/* Bucket Rows */}
        <div className="space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Buckets ({rows.length}/{MAX_ALLOCATION_BUCKETS})
            </span>
            <button
              type="button"
              onClick={handleAddRow}
              disabled={rows.length >= MAX_ALLOCATION_BUCKETS}
              className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-[#0b1120] px-2.5 py-1 text-xs font-medium text-emerald-300 hover:border-emerald-500/50 disabled:opacity-40"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Add Bucket</span>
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
                className="bank-well grid items-start gap-2.5 rounded-xl p-3 sm:grid-cols-12"
              >
                {/* Reorder Controls */}
                <div className="flex items-center gap-1 sm:col-span-1 sm:flex-col sm:pt-4">
                  <button
                    type="button"
                    disabled={idx === 0}
                    onClick={() => handleMoveRow(idx, -1)}
                    aria-label={`Move bucket ${idx + 1} up`}
                    className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-100 disabled:opacity-25"
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={idx === rows.length - 1}
                    onClick={() => handleMoveRow(idx, 1)}
                    aria-label={`Move bucket ${idx + 1} down`}
                    className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-100 disabled:opacity-25"
                  >
                    <ArrowDown className="h-3.5 w-3.5" />
                  </button>
                </div>

                {/* Bucket Name & Category */}
                <div className="space-y-2 sm:col-span-4">
                  <div>
                    <label
                      htmlFor={`bucket-name-${row.rowKey}`}
                      className="mb-1 block text-[10px] font-medium uppercase tracking-wider text-slate-400"
                    >
                      Bucket Name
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
                      placeholder="Emergency Reserve"
                      className={`w-full rounded-lg border bg-[#0b1120] px-2.5 py-2 text-xs text-slate-100 outline-none placeholder:text-slate-500 ${
                        isDuplicateName
                          ? 'border-rose-500/70'
                          : 'border-slate-700/80 focus:border-emerald-500/70'
                      }`}
                    />
                    {isDuplicateName ? (
                      <p className="mt-0.5 text-[10px] text-rose-400">Duplicate bucket name</p>
                    ) : null}
                  </div>

                  <select
                    aria-label={`Category for bucket ${idx + 1}`}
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
                    className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-2.5 py-1.5 text-[11px] text-slate-300 outline-none focus:border-emerald-500/70"
                  >
                    {BUCKET_CATEGORIES.map((cat) => (
                      <option key={cat.value} value={cat.value}>
                        {cat.label}
                      </option>
                    ))}
                  </select>
                </div>

                {/* Target Percentage (Basis Points) */}
                <div className="sm:col-span-3">
                  <label
                    htmlFor={`bucket-bps-${row.rowKey}`}
                    className="mb-1 block text-[10px] font-medium uppercase tracking-wider text-slate-400"
                  >
                    Target % ({row.targetBps} bps)
                  </label>
                  <div className="flex items-center rounded-lg border border-slate-700/80 bg-[#0b1120] px-2.5 focus-within:border-emerald-500/70">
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
                      className="font-num w-full bg-transparent py-2 text-right text-xs font-semibold text-slate-100 outline-none"
                    />
                    <span className="font-num ml-1 select-none text-xs text-slate-400">%</span>
                  </div>
                  {!isExactTotal ? (
                    <button
                      type="button"
                      onClick={() => handleAutoFillRow(row.rowKey)}
                      className="mt-1 text-[10px] font-medium text-teal-400 hover:text-teal-300"
                    >
                      Set to balance 100.00%
                    </button>
                  ) : null}
                </div>

                {/* Linked ASSET Account */}
                <div className="sm:col-span-3">
                  <label
                    htmlFor={`bucket-acct-${row.rowKey}`}
                    className="mb-1 block text-[10px] font-medium uppercase tracking-wider text-slate-400"
                  >
                    Linked ASSET Account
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
                    className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-2.5 py-2 text-xs text-slate-200 outline-none focus:border-emerald-500/70"
                  >
                    <option value="">Unlinked (Manual / Plan Only)</option>
                    {compatibleAssets.map((acct) => {
                      const usedElsewhere = chosenByOtherRows.has(acct.id);
                      return (
                        <option key={acct.id} value={acct.id} disabled={usedElsewhere}>
                          {acct.name} ({acct.visibility})
                          {usedElsewhere ? ' — already linked' : ''}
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
                    aria-label={`Remove bucket ${idx + 1}`}
                    className="rounded-lg p-1.5 text-slate-500 hover:bg-rose-500/15 hover:text-rose-300 disabled:opacity-25"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        <div className="flex items-center justify-end gap-2.5 border-t border-slate-800 pt-4">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-slate-700 px-4 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!canSave}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <CheckCircle2 className="h-3.5 w-3.5" />
            <span>{submitting ? 'Saving Rules...' : 'Save Allocation Rules'}</span>
          </button>
        </div>
      </form>
    </Modal>
  );
}
