import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Layers,
  Lock,
  Plus,
  Save,
  Trash2,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { api } from '../../api/client';
import {
  MAX_ACCOUNT_POCKETS,
  MAX_POCKET_NAME_LENGTH,
  MAX_POCKET_NOTE_LENGTH,
  type Account,
  type AccountBalanceResponse,
  type AccountSubtype,
  type AccountType,
  type Visibility,
} from '../../api/types';
import { AccountTypeBadge, Badge, VisibilityBadge } from '../../components/Badge';
import { MoneyAmount } from '../../components/MoneyAmount';
import { MoneyInput } from '../../components/MoneyInput';
import { usePrivacy } from '../../context/PrivacyContext';
import { useI18n } from '../../i18n/I18nContext';
import { computePercentInt } from '../../lib/money';
import { NoteBacklinksSection } from '../notes/LivingMetricChip';

const SUBTYPES_BY_TYPE: Record<AccountType, readonly AccountSubtype[]> = {
  ASSET: ['CHECKING', 'SAVINGS', 'CASH', 'INVESTMENT', 'OTHER'],
  LIABILITY: ['CREDIT_CARD', 'LOAN', 'OTHER'],
  INCOME: ['SALARY', 'OTHER'],
  EXPENSE: ['OPERATING_EXPENSE', 'OTHER'],
  EQUITY: ['OPENING_BALANCE', 'OTHER'],
};

interface PocketDraft {
  localKey: string;
  id?: string;
  name: string;
  allocated_cents: number;
  target_cents: number;
  note: string;
}

interface AccountDraftState {
  name: string;
  subtype: AccountSubtype;
  visibility: Visibility;
  pockets: PocketDraft[];
}

export interface AccountEditOverlayProps {
  account: Account | null;
  balance: AccountBalanceResponse | undefined;
  isFamilyWorkspace: boolean;
  onDiscardAndClose: () => void;
  onSaved: (updated: Account) => void;
}

function isDesktopBackdropDismissAllowed(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(pointer: fine)').matches && window.innerWidth >= 768;
}

function buildInitialDraft(account: Account): AccountDraftState {
  const sortedPockets = [...(account.pockets ?? [])].sort(
    (a, b) => a.sort_order - b.sort_order || a.created_at.localeCompare(b.created_at),
  );
  return {
    name: account.name,
    subtype: account.subtype,
    visibility: account.visibility,
    pockets: sortedPockets.map((p, idx) => ({
      localKey: p.id || `existing-${idx}`,
      id: p.id,
      name: p.name,
      allocated_cents: p.allocated_cents,
      target_cents: p.target_cents ?? 0,
      note: p.note ?? '',
    })),
  };
}

export function AccountEditOverlay({
  account,
  balance,
  isFamilyWorkspace,
  onDiscardAndClose,
  onSaved,
}: AccountEditOverlayProps) {
  const { isPrivacyMasked } = usePrivacy();
  const { t, formatApiError } = useI18n();

  const [draft, setDraft] = useState<AccountDraftState | null>(null);
  const [selectedPreviewKey, setSelectedPreviewKey] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!account) {
      setDraft(null);
      setSelectedPreviewKey(null);
      setErrorMsg(null);
      return;
    }
    const initial = buildInitialDraft(account);
    setDraft(initial);
    setSelectedPreviewKey(initial.pockets[0]?.localKey ?? null);
    setErrorMsg(null);
  }, [account]);

  const handleDiscard = useCallback(() => {
    if (saving) {
      return;
    }
    setDraft(null);
    setErrorMsg(null);
    onDiscardAndClose();
  }, [saving, onDiscardAndClose]);

  // Desktop Escape key immediately discards draft and exits
  useEffect(() => {
    if (!account) {
      return undefined;
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isDesktopBackdropDismissAllowed()) {
        e.preventDefault();
        handleDiscard();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [account, handleDiscard]);

  // Prevent background page scroll while focused edit overlay is active
  useEffect(() => {
    if (!account) {
      return undefined;
    }
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [account]);

  const duplicatePocketNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of draft?.pockets ?? []) {
      const norm = p.name.trim().toLowerCase();
      if (norm) {
        counts.set(norm, (counts.get(norm) ?? 0) + 1);
      }
    }
    const dups = new Set<string>();
    for (const [k, count] of counts.entries()) {
      if (count > 1) {
        dups.add(k);
      }
    }
    return dups;
  }, [draft?.pockets]);

  if (!account || !draft) {
    return null;
  }

  const allowedSubtypes = SUBTYPES_BY_TYPE[account.type] ?? ['OTHER'];
  const visibilityLocked = (balance?.entry_count ?? 0) > 0;
  const authoritativeBalanceCents = balance?.balance_cents ?? 0;

  const totalAllocatedCents = draft.pockets.reduce(
    (sum, p) => sum + Math.max(0, Math.trunc(p.allocated_cents)),
    0,
  );
  const unallocatedCents = authoritativeBalanceCents - totalAllocatedCents;

  // STRICT Desktop vs Mobile external backdrop rule (Spec 08 Section 4.3.D)
  const handleBackdropMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) {
      return;
    }
    if (isDesktopBackdropDismissAllowed()) {
      handleDiscard();
    }
    // Mobile (pointer: coarse or width < 768px): intentionally ignore outside clicks
  };

  const handleAddPocket = () => {
    if (draft.pockets.length >= MAX_ACCOUNT_POCKETS) {
      return;
    }
    const localKey = `draft-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setDraft((prev) =>
      prev
        ? {
            ...prev,
            pockets: [
              ...prev.pockets,
              {
                localKey,
                name: '',
                allocated_cents: 0,
                target_cents: 0,
                note: '',
              },
            ],
          }
        : prev,
    );
    setSelectedPreviewKey(localKey);
  };

  const handleUpdatePocket = (localKey: string, patch: Partial<PocketDraft>) => {
    setDraft((prev) =>
      prev
        ? {
            ...prev,
            pockets: prev.pockets.map((p) =>
              p.localKey === localKey ? { ...p, ...patch } : p,
            ),
          }
        : prev,
    );
  };

  const handleMovePocket = (index: number, delta: -1 | 1) => {
    setDraft((prev) => {
      if (!prev) return prev;
      const target = index + delta;
      if (target < 0 || target >= prev.pockets.length) {
        return prev;
      }
      const next = [...prev.pockets];
      const currItem = next[index];
      const swapItem = next[target];
      if (!currItem || !swapItem) return prev;
      next[index] = swapItem;
      next[target] = currItem;
      return { ...prev, pockets: next };
    });
  };

  const handleRemovePocket = (localKey: string) => {
    setDraft((prev) =>
      prev
        ? {
            ...prev,
            pockets: prev.pockets.filter((p) => p.localKey !== localKey),
          }
        : prev,
    );
    if (selectedPreviewKey === localKey) {
      setSelectedPreviewKey(null);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    const trimmedName = draft.name.trim();
    if (!trimmedName) {
      setErrorMsg(t.accountEdit.errAccountNameRequired);
      return;
    }

    if (draft.pockets.length > MAX_ACCOUNT_POCKETS) {
      setErrorMsg(t.accountEdit.errMaxPockets(MAX_ACCOUNT_POCKETS));
      return;
    }

    for (const p of draft.pockets) {
      if (!p.name.trim()) {
        setErrorMsg(t.accountEdit.errPocketNameRequired);
        return;
      }
    }

    if (duplicatePocketNames.size > 0) {
      setErrorMsg(t.accountEdit.errDuplicatePocketName);
      return;
    }

    setSaving(true);
    try {
      const updated = await api.updateAccount(account.id, {
        name: trimmedName,
        subtype: draft.subtype,
        ...(draft.visibility !== account.visibility ? { visibility: draft.visibility } : {}),
        pockets: draft.pockets.map((p, idx) => ({
          ...(p.id ? { id: p.id } : {}),
          name: p.name.trim(),
          allocated_cents: Math.max(0, Math.trunc(p.allocated_cents)),
          target_cents: p.target_cents > 0 ? Math.trunc(p.target_cents) : null,
          note: p.note.trim() ? p.note.trim() : null,
          sort_order: idx,
        })),
      });
      onSaved(updated);
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      role="presentation"
      onMouseDown={handleBackdropMouseDown}
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B0D11]/50 p-3 backdrop-blur-[8px] sm:p-5"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="focused-account-edit-title"
        onMouseDown={(e) => e.stopPropagation()}
        className="qg-edit-surface qg-modal-enter flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl"
      >
        {/* Focused Edit Mode Header */}
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--border-edit-bubble)] px-5 py-4 sm:px-6">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <AccountTypeBadge type={account.type} />
              <VisibilityBadge visibility={draft.visibility} />
              <Badge tone="orange">{t.accountEdit.unsavedDraftBadge}</Badge>
            </div>
            <h2
              id="focused-account-edit-title"
              className="mt-1.5 font-display text-lg font-bold tracking-tight text-[var(--text-primary)]"
            >
              {draft.name.trim() || account.name}
            </h2>
            <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
              {t.accountEdit.overlaySubtitle}
            </p>
          </div>

          <button
            type="button"
            disabled={saving}
            onClick={handleDiscard}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-[var(--border-edit-bubble)] bg-[var(--bg-edit-bubble)] px-3 py-1.5 text-xs font-semibold text-[var(--text-primary)] transition-colors hover:border-[var(--accent-primary)] hover:text-[var(--accent-primary)] disabled:opacity-50"
          >
            <X className="h-3.5 w-3.5" />
            <span>{t.accountEdit.exitEditingCta}</span>
          </button>
        </div>

        {/* Scrollable Draft Workspace */}
        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="flex flex-1 flex-col overflow-hidden"
        >
          <div className="flex-1 space-y-5 overflow-y-auto px-5 py-5 sm:px-6">
            {errorMsg ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-xl border border-red-200 bg-[#FEF2F2] px-3.5 py-2.5 text-xs text-[#DC2626]"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{errorMsg}</span>
              </div>
            ) : null}

            {isPrivacyMasked ? (
              <div className="rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3.5 py-2.5 text-xs text-[var(--accent-burnt)]">
                {t.common.privacyModalNotice}
              </div>
            ) : null}

            {/* Authoritative Balance Banner + Account Metadata */}
            <section className="qg-edit-bubble space-y-4 rounded-2xl p-4">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-edit-bubble)] pb-3">
                <div>
                  <h3 className="font-display text-xs font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                    {t.accountEdit.accountDetailsTitle}
                  </h3>
                  <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                    {t.accountEdit.ledgerImmutableHint}
                  </p>
                </div>

                <div className="text-right">
                  <p className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                    {t.accountEdit.accountBalanceReadonlyLabel}
                  </p>
                  <MoneyAmount
                    cents={authoritativeBalanceCents}
                    currency={account.currency}
                    className="font-display text-base font-bold text-[var(--text-primary)]"
                  />
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                <div className="sm:col-span-2 lg:col-span-1">
                  <label
                    htmlFor="edit-account-name"
                    className="mb-1 block text-xs font-semibold text-[var(--text-primary)]"
                  >
                    {t.ledger.accountNameLabel}
                  </label>
                  <input
                    id="edit-account-name"
                    type="text"
                    required
                    maxLength={100}
                    value={draft.name}
                    onChange={(e) =>
                      setDraft((prev) => (prev ? { ...prev, name: e.target.value } : prev))
                    }
                    className="qg-input w-full rounded-xl px-3 py-2 text-xs"
                  />
                </div>

                <div>
                  <label
                    htmlFor="edit-account-subtype"
                    className="mb-1 block text-xs font-semibold text-[var(--text-primary)]"
                  >
                    {t.ledger.subtypeLabel}
                  </label>
                  <select
                    id="edit-account-subtype"
                    value={draft.subtype}
                    onChange={(e) =>
                      setDraft((prev) =>
                        prev ? { ...prev, subtype: e.target.value as AccountSubtype } : prev,
                      )
                    }
                    className="qg-input w-full rounded-xl px-3 py-2 text-xs"
                  >
                    {allowedSubtypes.map((sub) => (
                      <option key={sub} value={sub}>
                        {t.enums.accountSubtype[sub]}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="edit-account-visibility"
                    className="mb-1 flex items-center gap-1 text-xs font-semibold text-[var(--text-primary)]"
                  >
                    <span>{t.ledger.visibilityLabel}</span>
                    {visibilityLocked ? (
                      <Lock className="h-3 w-3 text-[var(--text-secondary)]" />
                    ) : null}
                  </label>
                  <select
                    id="edit-account-visibility"
                    disabled={visibilityLocked || !isFamilyWorkspace}
                    value={draft.visibility}
                    onChange={(e) =>
                      setDraft((prev) =>
                        prev
                          ? { ...prev, visibility: e.target.value as Visibility }
                          : prev,
                      )
                    }
                    className="qg-input w-full rounded-xl px-3 py-2 text-xs disabled:cursor-not-allowed disabled:opacity-65"
                  >
                    <option value="PRIVATE">{t.ledger.visibilityPrivateOption}</option>
                    <option value="SHARED">{t.ledger.visibilitySharedOption}</option>
                  </select>
                  {visibilityLocked ? (
                    <p className="mt-1 text-[10px] text-[var(--text-secondary)]">
                      {t.accountEdit.visibilityLockedHint}
                    </p>
                  ) : null}
                </div>
              </div>
            </section>

            {/* Live Sub-Account Balloons Visual Preview */}
            <section className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Layers className="h-4 w-4 text-[var(--accent-primary)]" />
                  <h3 className="font-display text-xs font-bold uppercase tracking-wider text-[var(--text-primary)]">
                    {t.accountEdit.pocketsPreviewTitle}
                  </h3>
                  <Badge tone="orange" className="font-num">
                    {t.accountEdit.pocketsCountBadge(
                      draft.pockets.length,
                      MAX_ACCOUNT_POCKETS,
                    )}
                  </Badge>
                </div>

                <div className="flex flex-wrap items-center gap-3 text-[11px] text-[var(--text-secondary)]">
                  <span>
                    {t.accountEdit.totalAllocatedLabel}:{' '}
                    <MoneyAmount
                      cents={totalAllocatedCents}
                      currency={account.currency}
                      className="font-bold text-[var(--text-primary)]"
                    />
                  </span>
                  <span>
                    {t.accountEdit.unallocatedLabel}:{' '}
                    <MoneyAmount
                      cents={unallocatedCents}
                      currency={account.currency}
                      colorize={unallocatedCents < 0}
                      className="font-bold text-[var(--text-primary)]"
                    />
                  </span>
                </div>
              </div>

              {draft.pockets.length === 0 ? (
                <div className="qg-edit-bubble rounded-2xl px-4 py-6 text-center text-xs text-[var(--text-secondary)]">
                  {t.accountEdit.noPocketsPreviewHint}
                </div>
              ) : (
                <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                  {draft.pockets.map((pocket, idx) => {
                    const isFocused = selectedPreviewKey === pocket.localKey;
                    const progressPct =
                      pocket.target_cents > 0
                        ? Math.min(
                            100,
                            computePercentInt(pocket.allocated_cents, pocket.target_cents),
                          )
                        : null;

                    return (
                      <button
                        key={pocket.localKey}
                        type="button"
                        onClick={() => setSelectedPreviewKey(pocket.localKey)}
                        className={`qg-edit-bubble flex flex-col justify-between rounded-2xl p-3 text-left transition-all ${
                          isFocused
                            ? 'ring-2 ring-[var(--accent-primary)]'
                            : 'hover:border-[var(--accent-primary)]'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <span className="truncate text-xs font-bold text-[var(--text-primary)]">
                            {pocket.name.trim() || `#${idx + 1}`}
                          </span>
                          {progressPct !== null ? (
                            <span className="font-num shrink-0 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10px] font-bold text-[var(--accent-burnt)]">
                              {progressPct}%
                            </span>
                          ) : null}
                        </div>

                        <div className="mt-2">
                          <MoneyAmount
                            cents={pocket.allocated_cents}
                            currency={account.currency}
                            className="font-display text-sm font-bold text-[var(--text-primary)]"
                          />
                          {pocket.target_cents > 0 ? (
                            <p className="mt-0.5 text-[10px] text-[var(--text-secondary)]">
                              {t.accountEdit.targetPrefix}{' '}
                              <MoneyAmount
                                cents={pocket.target_cents}
                                currency={account.currency}
                              />
                            </p>
                          ) : null}
                        </div>

                        {progressPct !== null ? (
                          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--border-subtle)]">
                            <div
                              className="h-full rounded-full bg-[var(--accent-primary)] transition-all"
                              style={{ width: `${progressPct}%` }}
                            />
                          </div>
                        ) : null}

                        {pocket.note.trim() ? (
                          <p className="mt-2 line-clamp-2 text-[10px] leading-relaxed text-[var(--text-secondary)]">
                            {pocket.note.trim()}
                          </p>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Sub-Account Balloons Editor List */}
            <section className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-display text-xs font-bold uppercase tracking-wider text-[var(--text-primary)]">
                  {t.accountEdit.pocketsEditorTitle}
                </h3>

                <button
                  type="button"
                  disabled={draft.pockets.length >= MAX_ACCOUNT_POCKETS}
                  onClick={handleAddPocket}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-primary)] px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[var(--accent-primary-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>{t.accountEdit.addPocketCta}</span>
                </button>
              </div>

              {draft.pockets.length >= MAX_ACCOUNT_POCKETS ? (
                <p className="text-[11px] text-[var(--text-secondary)]">
                  {t.accountEdit.maxPocketsReached(MAX_ACCOUNT_POCKETS)}
                </p>
              ) : null}

              <div className="space-y-3">
                {draft.pockets.map((pocket, idx) => {
                  const normName = pocket.name.trim().toLowerCase();
                  const isDup = Boolean(normName && duplicatePocketNames.has(normName));
                  const isFocused = selectedPreviewKey === pocket.localKey;

                  return (
                    <div
                      key={pocket.localKey}
                      onFocus={() => setSelectedPreviewKey(pocket.localKey)}
                      className={`qg-edit-bubble space-y-3 rounded-2xl p-4 transition-all ${
                        isFocused ? 'ring-1 ring-[var(--accent-primary)]/60' : ''
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-num text-[11px] font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                          #{idx + 1} · {pocket.name.trim() || t.accountEdit.pocketNameLabel}
                        </span>

                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            disabled={idx === 0}
                            onClick={() => handleMovePocket(idx, -1)}
                            aria-label={t.accountEdit.movePocketUpAria(idx + 1)}
                            className="rounded-lg border border-[var(--border-edit-bubble)] p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-35"
                          >
                            <ArrowUp className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={idx === draft.pockets.length - 1}
                            onClick={() => handleMovePocket(idx, 1)}
                            aria-label={t.accountEdit.movePocketDownAria(idx + 1)}
                            className="rounded-lg border border-[var(--border-edit-bubble)] p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-35"
                          >
                            <ArrowDown className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleRemovePocket(pocket.localKey)}
                            aria-label={t.accountEdit.removePocketAria(
                              pocket.name.trim() || `#${idx + 1}`,
                            )}
                            className="rounded-lg border border-[var(--border-edit-bubble)] p-1 text-[var(--text-secondary)] transition-colors hover:border-red-300 hover:bg-[#FEF2F2] hover:text-[#DC2626]"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>

                      <div className="grid gap-3 sm:grid-cols-3">
                        <div>
                          <label
                            htmlFor={`pocket-name-${pocket.localKey}`}
                            className="mb-1.5 block text-xs font-medium text-[var(--text-secondary)]"
                          >
                            {t.accountEdit.pocketNameLabel}
                            <span className="ml-1 text-[#DC2626]">*</span>
                          </label>
                          <input
                            id={`pocket-name-${pocket.localKey}`}
                            type="text"
                            required
                            maxLength={MAX_POCKET_NAME_LENGTH}
                            value={pocket.name}
                            onChange={(e) =>
                              handleUpdatePocket(pocket.localKey, { name: e.target.value })
                            }
                            placeholder={t.accountEdit.pocketNamePlaceholder}
                            className="qg-input w-full rounded-xl px-3 py-2.5 text-xs"
                          />
                          {isDup ? (
                            <p className="mt-1 text-[11px] text-[#DC2626]">
                              {t.accountEdit.errDuplicatePocketName}
                            </p>
                          ) : null}
                        </div>

                        <MoneyInput
                          id={`pocket-allocated-${pocket.localKey}`}
                          label={t.accountEdit.pocketAllocatedLabel}
                          valueCents={pocket.allocated_cents}
                          onChangeCents={(cents) =>
                            handleUpdatePocket(pocket.localKey, { allocated_cents: cents })
                          }
                          currency={account.currency}
                          masked={isPrivacyMasked}
                        />

                        <MoneyInput
                          id={`pocket-target-${pocket.localKey}`}
                          label={t.accountEdit.pocketTargetLabel}
                          valueCents={pocket.target_cents}
                          onChangeCents={(cents) =>
                            handleUpdatePocket(pocket.localKey, { target_cents: cents })
                          }
                          currency={account.currency}
                          masked={isPrivacyMasked}
                          helperText={t.accountEdit.pocketTargetHelper}
                        />
                      </div>

                      <div>
                        <label
                          htmlFor={`pocket-note-${pocket.localKey}`}
                          className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
                        >
                          {t.accountEdit.pocketNoteLabel}
                        </label>
                        <input
                          id={`pocket-note-${pocket.localKey}`}
                          type="text"
                          maxLength={MAX_POCKET_NOTE_LENGTH}
                          value={pocket.note}
                          onChange={(e) =>
                            handleUpdatePocket(pocket.localKey, { note: e.target.value })
                          }
                          placeholder={t.accountEdit.pocketNotePlaceholder}
                          className="qg-input w-full rounded-xl px-3 py-2 text-xs"
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>

            {/* Phase 12A: Living Financial Notes Backlinks */}
            <NoteBacklinksSection
              workspaceId={account.workspace_id}
              targetType="account"
              targetId={account.id}
            />
          </div>

          {/* Focused Overlay Footer */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-edit-bubble)] px-5 py-3.5 sm:px-6">
            <p className="hidden text-[11px] text-[var(--text-secondary)] md:block">
              {t.accountEdit.desktopDismissHint}
            </p>
            <p className="text-[11px] text-[var(--text-secondary)] md:hidden">
              {t.accountEdit.mobileDismissHint}
            </p>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={handleDiscard}
                className="rounded-xl border border-[var(--border-edit-bubble)] bg-[var(--bg-edit-bubble)] px-4 py-2 text-xs font-semibold text-[var(--text-primary)] transition-colors hover:border-[var(--accent-primary)] hover:text-[var(--accent-primary)] disabled:opacity-50"
              >
                {t.accountEdit.exitEditingCta}
              </button>
              <button
                type="submit"
                disabled={saving || duplicatePocketNames.size > 0}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-primary)] px-4 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[var(--accent-primary-hover)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" />
                <span>
                  {saving ? t.accountEdit.savingChangesCta : t.accountEdit.saveChangesCta}
                </span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
