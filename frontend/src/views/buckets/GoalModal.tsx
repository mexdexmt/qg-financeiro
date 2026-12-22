import { AlertTriangle, EyeOff, Target } from 'lucide-react';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { api } from '../../api/client';
import type {
  Account,
  AllocationBucketItem,
  SavingsGoalItem,
  UpdateGoalRequest,
  Visibility,
} from '../../api/types';
import { Modal } from '../../components/Modal';
import { MoneyInput } from '../../components/MoneyInput';
import { usePrivacy } from '../../context/PrivacyContext';
import { formatApiError } from '../../lib/errors';

interface GoalModalProps {
  isOpen: boolean;
  onClose: () => void;
  workspaceId: string;
  defaultCurrency: string;
  editingGoal: SavingsGoalItem | null;
  assetAccounts: Account[];
  buckets: AllocationBucketItem[];
  bucketsCurrency: string;
  onSaved: () => void;
}

export function GoalModal({
  isOpen,
  onClose,
  workspaceId,
  defaultCurrency,
  editingGoal,
  assetAccounts,
  buckets,
  bucketsCurrency,
  onSaved,
}: GoalModalProps) {
  const { isPrivacyMasked } = usePrivacy();
  const isEditMode = editingGoal !== null;

  const [name, setName] = useState('');
  const [currency, setCurrency] = useState(defaultCurrency);
  const [visibility, setVisibility] = useState<Visibility>('PRIVATE');
  const [targetCents, setTargetCents] = useState(0);
  const [monthlyContributionCents, setMonthlyContributionCents] = useState(0);
  const [trackingMode, setTrackingMode] = useState<'linked' | 'manual'>('linked');
  const [linkedAccountId, setLinkedAccountId] = useState('');
  const [manualCurrentCents, setManualCurrentCents] = useState(0);
  const [targetDate, setTargetDate] = useState('');
  const [allocationBucketId, setAllocationBucketId] = useState('');
  const [status, setStatus] = useState<'ACTIVE' | 'PAUSED'>('ACTIVE');

  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    setErrorMsg(null);
    if (editingGoal) {
      setName(editingGoal.name);
      setCurrency(editingGoal.currency);
      setVisibility(editingGoal.visibility);
      setTargetCents(editingGoal.target_cents);
      setMonthlyContributionCents(editingGoal.monthly_contribution_cents);
      setTrackingMode(editingGoal.linked_account_id ? 'linked' : 'manual');
      setLinkedAccountId(editingGoal.linked_account_id ?? '');
      setManualCurrentCents(editingGoal.manual_current_cents);
      setTargetDate(editingGoal.target_date ?? '');
      setAllocationBucketId(editingGoal.allocation_bucket_id ?? '');
      setStatus(editingGoal.status === 'PAUSED' ? 'PAUSED' : 'ACTIVE');
    } else {
      setName('');
      setCurrency(defaultCurrency);
      setVisibility('PRIVATE');
      setTargetCents(0);
      setMonthlyContributionCents(0);
      setTrackingMode('linked');
      setLinkedAccountId('');
      setManualCurrentCents(0);
      setTargetDate('');
      setAllocationBucketId('');
      setStatus('ACTIVE');
    }
  }, [isOpen, editingGoal, defaultCurrency]);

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

  const compatibleBuckets = useMemo(
    () =>
      bucketsCurrency !== currency
        ? []
        : buckets.filter((b) => visibility === 'PRIVATE' || b.visibility === 'SHARED'),
    [buckets, bucketsCurrency, currency, visibility],
  );

  useEffect(() => {
    if (trackingMode === 'linked' && linkedAccountId) {
      if (!compatibleAssets.some((a) => a.id === linkedAccountId)) {
        setLinkedAccountId('');
      }
    }
  }, [trackingMode, linkedAccountId, compatibleAssets]);

  useEffect(() => {
    if (allocationBucketId && !compatibleBuckets.some((b) => b.id === allocationBucketId)) {
      setAllocationBucketId('');
    }
  }, [allocationBucketId, compatibleBuckets]);

  // Privacy Mask safety (QG-SEC-030): mask persisted amounts inside Edit modal when Privacy Mask is ON
  const maskPersistedMonetaryInputs = isEditMode && isPrivacyMasked;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    const trimmedName = name.trim();
    if (!trimmedName) {
      setErrorMsg('Goal name is required.');
      return;
    }

    if (!maskPersistedMonetaryInputs && targetCents <= 0) {
      setErrorMsg('Target amount must be greater than zero.');
      return;
    }

    if (trackingMode === 'linked' && !linkedAccountId) {
      setErrorMsg(
        `Select an active ${currency} ASSET account or switch to Manual Balance tracking.`,
      );
      return;
    }

    setSubmitting(true);
    try {
      if (isEditMode && editingGoal) {
        const patch: UpdateGoalRequest = {
          name: trimmedName,
          target_date: targetDate.trim() || null,
          allocation_bucket_id: allocationBucketId || null,
          linked_account_id: trackingMode === 'linked' ? linkedAccountId : null,
          status,
        };

        if (!maskPersistedMonetaryInputs) {
          patch.target_cents = targetCents;
          patch.monthly_contribution_cents = monthlyContributionCents;
          if (trackingMode === 'manual') {
            patch.manual_current_cents = manualCurrentCents;
          } else {
            patch.manual_current_cents = 0;
          }
        }

        await api.updateGoal(editingGoal.id, patch);
      } else {
        await api.createGoal({
          workspace_id: workspaceId,
          name: trimmedName,
          currency,
          target_cents: targetCents,
          target_date: targetDate.trim() || null,
          monthly_contribution_cents: monthlyContributionCents,
          manual_current_cents: trackingMode === 'manual' ? manualCurrentCents : 0,
          allocation_bucket_id: allocationBucketId || null,
          linked_account_id: trackingMode === 'linked' ? linkedAccountId : null,
          visibility,
        });
      }
      onSaved();
      onClose();
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={isEditMode ? 'Edit Savings Goal' : 'Create Savings Goal'}
      subtitle="Track live ledger ASSET progress or manual savings with exact completion ETA."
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

        {maskPersistedMonetaryInputs ? (
          <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
            <EyeOff className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
            <span>
              Privacy Mask is active — persisted monetary fields are masked and preserved as-is.
              Click <strong>Show Values</strong> in the top bar to edit amounts.
            </span>
          </div>
        ) : null}

        <div>
          <label
            htmlFor="goal-name"
            className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
          >
            Goal Name <span className="text-rose-400">*</span>
          </label>
          <input
            id="goal-name"
            type="text"
            required
            maxLength={120}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Emergency Reserve (6 Months)"
            className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-sm text-slate-100 outline-none placeholder:text-slate-500 focus:border-emerald-500/70"
          />
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <MoneyInput
            id="goal-target-cents"
            label="Target Amount"
            valueCents={targetCents}
            onChangeCents={setTargetCents}
            currency={currency}
            required
            masked={maskPersistedMonetaryInputs}
          />

          <MoneyInput
            id="goal-monthly-contribution"
            label="Planned Monthly Pace"
            valueCents={monthlyContributionCents}
            onChangeCents={setMonthlyContributionCents}
            currency={currency}
            masked={maskPersistedMonetaryInputs}
            helperText="Used to estimate completion month (ETA)."
          />
        </div>

        <div className="grid gap-4 sm:grid-cols-3">
          <div>
            <label
              htmlFor="goal-target-date"
              className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
            >
              Target Date
            </label>
            <input
              id="goal-target-date"
              type="date"
              value={targetDate}
              onChange={(e) => setTargetDate(e.target.value)}
              className="font-num w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-xs text-slate-100 outline-none focus:border-emerald-500/70"
            />
          </div>

          <div>
            <label
              htmlFor="goal-currency"
              className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
            >
              Currency
            </label>
            <select
              id="goal-currency"
              disabled={isEditMode}
              value={currency}
              onChange={(e) => setCurrency(e.target.value)}
              className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-xs text-slate-100 outline-none focus:border-emerald-500/70 disabled:opacity-60"
            >
              <option value="BRL">BRL</option>
              <option value="USD">USD</option>
              <option value="EUR">EUR</option>
            </select>
          </div>

          <div>
            <label
              htmlFor="goal-visibility"
              className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
            >
              Visibility
            </label>
            <select
              id="goal-visibility"
              disabled={isEditMode}
              value={visibility}
              onChange={(e) => setVisibility(e.target.value as Visibility)}
              className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-xs text-slate-100 outline-none focus:border-emerald-500/70 disabled:opacity-60"
            >
              <option value="PRIVATE">PRIVATE</option>
              <option value="SHARED">SHARED</option>
            </select>
          </div>
        </div>

        {/* Balance Tracking Source */}
        <div className="bank-well space-y-3 rounded-xl p-3.5">
          <p className="text-xs font-semibold text-slate-200">Progress Tracking Source</p>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setTrackingMode('linked')}
              className={`rounded-lg border px-3 py-2 text-left text-xs font-medium transition-colors ${
                trackingMode === 'linked'
                  ? 'border-emerald-500/50 bg-emerald-500/10 text-emerald-200'
                  : 'border-slate-700/80 bg-[#0b1120] text-slate-400 hover:text-slate-200'
              }`}
            >
              Linked ASSET Account
              <span className="mt-0.5 block text-[10px] font-normal text-slate-400">
                Auto-tracks live ledger balance
              </span>
            </button>
            <button
              type="button"
              onClick={() => setTrackingMode('manual')}
              className={`rounded-lg border px-3 py-2 text-left text-xs font-medium transition-colors ${
                trackingMode === 'manual'
                  ? 'border-emerald-500/50 bg-emerald-500/10 text-emerald-200'
                  : 'border-slate-700/80 bg-[#0b1120] text-slate-400 hover:text-slate-200'
              }`}
            >
              Manual Balance
              <span className="mt-0.5 block text-[10px] font-normal text-slate-400">
                Track custom saved balance
              </span>
            </button>
          </div>

          {trackingMode === 'linked' ? (
            <div>
              <label
                htmlFor="goal-linked-account"
                className="mb-1 block text-xs font-medium text-slate-400"
              >
                Select Active {currency} ASSET Account
              </label>
              {compatibleAssets.length === 0 ? (
                <p className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                  No compatible {currency} ASSET accounts available. Switch to Manual Balance above.
                </p>
              ) : (
                <select
                  id="goal-linked-account"
                  value={linkedAccountId}
                  onChange={(e) => setLinkedAccountId(e.target.value)}
                  className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2 text-xs text-slate-100 outline-none focus:border-emerald-500/70"
                >
                  <option value="">Choose an ASSET account...</option>
                  {compatibleAssets.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name} ({a.subtype} · {a.visibility})
                    </option>
                  ))}
                </select>
              )}
            </div>
          ) : (
            <MoneyInput
              id="goal-manual-current"
              label="Current Saved Amount (Manual)"
              valueCents={manualCurrentCents}
              onChangeCents={setManualCurrentCents}
              currency={currency}
              masked={maskPersistedMonetaryInputs}
            />
          )}
        </div>

        {/* Optional Bucket Link & Status */}
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label
              htmlFor="goal-bucket-link"
              className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
            >
              Allocation Bucket (Optional)
            </label>
            <select
              id="goal-bucket-link"
              value={allocationBucketId}
              onChange={(e) => setAllocationBucketId(e.target.value)}
              className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-xs text-slate-100 outline-none focus:border-emerald-500/70"
            >
              <option value="">None</option>
              {compatibleBuckets.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name} ({b.visibility})
                </option>
              ))}
            </select>
          </div>

          {isEditMode ? (
            <div>
              <label
                htmlFor="goal-status"
                className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-slate-400"
              >
                Goal Status
              </label>
              <select
                id="goal-status"
                value={status}
                onChange={(e) => setStatus(e.target.value as 'ACTIVE' | 'PAUSED')}
                className="w-full rounded-lg border border-slate-700/80 bg-[#0b1120] px-3 py-2.5 text-xs text-slate-100 outline-none focus:border-emerald-500/70"
              >
                <option value="ACTIVE">ACTIVE</option>
                <option value="PAUSED">PAUSED</option>
              </select>
            </div>
          ) : null}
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
            disabled={submitting}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-60"
          >
            <Target className="h-3.5 w-3.5" />
            <span>
              {submitting
                ? 'Saving...'
                : isEditMode
                  ? 'Save Goal Changes'
                  : 'Create Savings Goal'}
            </span>
          </button>
        </div>
      </form>
    </Modal>
  );
}
