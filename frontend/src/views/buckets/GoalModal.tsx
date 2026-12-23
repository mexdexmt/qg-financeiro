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
import { useI18n } from '../../i18n/I18nContext';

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
  const { t, formatApiError } = useI18n();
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

  // Privacy Mask safety (QG-SEC-030)
  const maskPersistedMonetaryInputs = isEditMode && isPrivacyMasked;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    const trimmedName = name.trim();
    if (!trimmedName) {
      setErrorMsg(t.goals.errGoalName);
      return;
    }

    if (!maskPersistedMonetaryInputs && targetCents <= 0) {
      setErrorMsg(t.goals.errGoalTarget);
      return;
    }

    if (trackingMode === 'linked' && !linkedAccountId) {
      setErrorMsg(t.goals.errGoalSelectAsset(currency));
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
          patch.manual_current_cents = trackingMode === 'manual' ? manualCurrentCents : 0;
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
      title={isEditMode ? t.goals.editTitle : t.goals.createTitle}
      subtitle={t.goals.modalSubtitle}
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

        {maskPersistedMonetaryInputs ? (
          <div className="flex items-start gap-2 rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] px-3 py-2.5 text-xs text-[#9A3412]">
            <EyeOff className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#D9480F]" />
            <span>{t.common.privacyModalNotice}</span>
          </div>
        ) : null}

        <div>
          <label
            htmlFor="goal-name"
            className="mb-1.5 block text-xs font-medium text-[#475569]"
          >
            {t.goals.goalNameLabel} <span className="text-[#DC2626]">*</span>
          </label>
          <input
            id="goal-name"
            type="text"
            required
            maxLength={120}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t.goals.goalNamePlaceholder}
            className="qg-input w-full rounded-xl px-3 py-2.5 text-sm placeholder:text-[#94A3B8]"
          />
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <MoneyInput
            id="goal-target-cents"
            label={t.goals.targetAmountLabel}
            valueCents={targetCents}
            onChangeCents={setTargetCents}
            currency={currency}
            required
            masked={maskPersistedMonetaryInputs}
          />

          <MoneyInput
            id="goal-monthly-contribution"
            label={t.goals.monthlyPaceInputLabel}
            valueCents={monthlyContributionCents}
            onChangeCents={setMonthlyContributionCents}
            currency={currency}
            masked={maskPersistedMonetaryInputs}
            helperText={t.goals.monthlyPaceHelper}
          />
        </div>

        <div className="grid gap-4 sm:grid-cols-3">
          <div>
            <label
              htmlFor="goal-target-date"
              className="mb-1.5 block text-xs font-medium text-[#475569]"
            >
              {t.goals.targetDateLabel}
            </label>
            <input
              id="goal-target-date"
              type="date"
              value={targetDate}
              onChange={(e) => setTargetDate(e.target.value)}
              className="qg-input font-num w-full rounded-xl px-3 py-2.5 text-xs"
            />
          </div>

          <div>
            <label
              htmlFor="goal-currency"
              className="mb-1.5 block text-xs font-medium text-[#475569]"
            >
              {t.cards.currencyLabel}
            </label>
            <select
              id="goal-currency"
              disabled={isEditMode}
              value={currency}
              onChange={(e) => setCurrency(e.target.value)}
              className="qg-input w-full rounded-xl px-3 py-2.5 text-xs disabled:opacity-60"
            >
              <option value="BRL">BRL</option>
              <option value="USD">USD</option>
              <option value="EUR">EUR</option>
            </select>
          </div>

          <div>
            <label
              htmlFor="goal-visibility"
              className="mb-1.5 block text-xs font-medium text-[#475569]"
            >
              {t.cards.visibilityLabel}
            </label>
            <select
              id="goal-visibility"
              disabled={isEditMode}
              value={visibility}
              onChange={(e) => setVisibility(e.target.value as Visibility)}
              className="qg-input w-full rounded-xl px-3 py-2.5 text-xs disabled:opacity-60"
            >
              <option value="PRIVATE">{t.enums.visibility.PRIVATE}</option>
              <option value="SHARED">{t.enums.visibility.SHARED}</option>
            </select>
          </div>
        </div>

        {/* Balance Tracking Source */}
        <div className="qg-well space-y-3 rounded-xl p-3.5">
          <p className="text-xs font-semibold text-[#111317]">{t.goals.trackingSourceTitle}</p>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setTrackingMode('linked')}
              className={`rounded-xl border px-3 py-2 text-left text-xs font-medium transition-colors ${
                trackingMode === 'linked'
                  ? 'border-[#FF5500] bg-[#FFF0E6] text-[#D9480F]'
                  : 'border-[#E2E8F0] bg-white text-[#475569] hover:border-[#CBD5E1]'
              }`}
            >
              {t.goals.linkedAssetTitle}
              <span className="mt-0.5 block text-[10px] font-normal text-[#64748B]">
                {t.goals.linkedAssetHint}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setTrackingMode('manual')}
              className={`rounded-xl border px-3 py-2 text-left text-xs font-medium transition-colors ${
                trackingMode === 'manual'
                  ? 'border-[#FF5500] bg-[#FFF0E6] text-[#D9480F]'
                  : 'border-[#E2E8F0] bg-white text-[#475569] hover:border-[#CBD5E1]'
              }`}
            >
              {t.goals.manualBalanceTitle}
              <span className="mt-0.5 block text-[10px] font-normal text-[#64748B]">
                {t.goals.manualBalanceHint}
              </span>
            </button>
          </div>

          {trackingMode === 'linked' ? (
            <div>
              <label
                htmlFor="goal-linked-account"
                className="mb-1 block text-xs font-medium text-[#475569]"
              >
                {t.goals.selectAssetLabel(currency)}
              </label>
              {compatibleAssets.length === 0 ? (
                <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                  {t.goals.noCompatibleAsset(currency)}
                </p>
              ) : (
                <select
                  id="goal-linked-account"
                  value={linkedAccountId}
                  onChange={(e) => setLinkedAccountId(e.target.value)}
                  className="qg-input w-full rounded-xl px-3 py-2 text-xs"
                >
                  <option value="">{t.goals.chooseAssetPlaceholder}</option>
                  {compatibleAssets.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name} ({t.enums.accountSubtype[a.subtype]} · {t.enums.visibility[a.visibility]})
                    </option>
                  ))}
                </select>
              )}
            </div>
          ) : (
            <MoneyInput
              id="goal-manual-current"
              label={t.goals.manualCurrentLabel}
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
              className="mb-1.5 block text-xs font-medium text-[#475569]"
            >
              {t.goals.optionalBucketLabel}
            </label>
            <select
              id="goal-bucket-link"
              value={allocationBucketId}
              onChange={(e) => setAllocationBucketId(e.target.value)}
              className="qg-input w-full rounded-xl px-3 py-2.5 text-xs"
            >
              <option value="">{t.common.none}</option>
              {compatibleBuckets.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name} ({t.enums.visibility[b.visibility]})
                </option>
              ))}
            </select>
          </div>

          {isEditMode ? (
            <div>
              <label
                htmlFor="goal-status"
                className="mb-1.5 block text-xs font-medium text-[#475569]"
              >
                {t.goals.goalStatusLabel}
              </label>
              <select
                id="goal-status"
                value={status}
                onChange={(e) => setStatus(e.target.value as 'ACTIVE' | 'PAUSED')}
                className="qg-input w-full rounded-xl px-3 py-2.5 text-xs"
              >
                <option value="ACTIVE">{t.enums.goalStatusActive}</option>
                <option value="PAUSED">{t.enums.goalStatusPaused}</option>
              </select>
            </div>
          ) : null}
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
            disabled={submitting}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white hover:bg-[#E64D00] disabled:opacity-60"
          >
            <Target className="h-3.5 w-3.5" />
            <span>
              {submitting
                ? t.common.saving
                : isEditMode
                  ? t.goals.saveGoalCta
                  : t.goals.createGoalCta}
            </span>
          </button>
        </div>
      </form>
    </Modal>
  );
}
