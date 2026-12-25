import {
  AlertTriangle,
  ArrowRight,
  Eye,
  Pencil,
  Play,
  Plus,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import { useRef, useState, type FormEvent } from 'react';
import type {
  ApplyTransactionRulesResponse,
  CreateTransactionRuleRequest,
  TransactionRuleDirectionFilter,
  TransactionRuleItem,
  TransactionRuleMatchField,
  TransactionRuleMatchOperator,
  UpdateTransactionRuleRequest,
  Visibility,
  WorkspaceType,
} from '../../api/types';
import { Badge, VisibilityBadge } from '../../components/Badge';
import { ConfirmDeleteModal } from '../../components/ConfirmDeleteModal';
import { MoneyInput } from '../../components/MoneyInput';
import { usePrivacy } from '../../context/PrivacyContext';
import { useI18n } from '../../i18n/I18nContext';
import { getCategoryLabel, LEDGER_CATEGORIES } from '../../lib/categories';
import { useModalFocusTrap } from './helpers';

const CUSTOM_CATEGORY_VALUE = '__CUSTOM__';

export interface RulesPanelProps {
  workspaceId: string;
  workspaceType: WorkspaceType;
  currency: string;
  rules: TransactionRuleItem[];
  canWrite: boolean;
  onCreateRule: (payload: CreateTransactionRuleRequest) => Promise<void>;
  onUpdateRule: (ruleId: string, payload: UpdateTransactionRuleRequest) => Promise<void>;
  onDeleteRule: (ruleId: string) => Promise<void>;
  onRunRules: (params: {
    dry_run: boolean;
    only_uncategorized: boolean;
  }) => Promise<ApplyTransactionRulesResponse | null>;
}

export function RulesPanel({
  workspaceId,
  workspaceType,
  currency,
  rules,
  canWrite,
  onCreateRule,
  onUpdateRule,
  onDeleteRule,
  onRunRules,
}: RulesPanelProps) {
  const { isPrivacyMasked } = usePrivacy();
  const { locale, t, formatCurrency, formatApiError } = useI18n();

  const [onlyUncategorized, setOnlyUncategorized] = useState(true);
  const [simulating, setSimulating] = useState(false);
  const [applying, setApplying] = useState(false);
  const [previewResult, setPreviewResult] = useState<ApplyTransactionRulesResponse | null>(null);
  const [togglingRuleId, setTogglingRuleId] = useState<string | null>(null);

  // Rule modal state
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<TransactionRuleItem | null>(null);

  // ConfirmDeleteModal state
  const [deleteTarget, setDeleteTarget] = useState<TransactionRuleItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const sortedRules = [...rules].sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.created_at.localeCompare(b.created_at);
  });

  const activeCount = rules.filter((r) => r.is_active).length;

  const handleSimulate = async () => {
    if (!canWrite || simulating || applying) return;
    setSimulating(true);
    try {
      const res = await onRunRules({
        dry_run: true,
        only_uncategorized: onlyUncategorized,
      });
      if (res) {
        setPreviewResult(res);
      }
    } finally {
      setSimulating(false);
    }
  };

  const handleApplyNow = async () => {
    if (!canWrite || simulating || applying) return;
    setApplying(true);
    try {
      const res = await onRunRules({
        dry_run: false,
        only_uncategorized: onlyUncategorized,
      });
      if (res) {
        setPreviewResult(null);
      }
    } finally {
      setApplying(false);
    }
  };

  const handleToggleRule = async (rule: TransactionRuleItem) => {
    if (!canWrite || togglingRuleId) return;
    setTogglingRuleId(rule.id);
    try {
      await onUpdateRule(rule.id, { is_active: !rule.is_active });
    } finally {
      setTogglingRuleId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await onDeleteRule(deleteTarget.id);
      setDeleteTarget(null);
    } catch (err) {
      setDeleteError(formatApiError(err));
    } finally {
      setDeleting(false);
    }
  };

  const openCreateModal = () => {
    setEditingRule(null);
    setEditorOpen(true);
  };

  const openEditModal = (rule: TransactionRuleItem) => {
    setEditingRule(rule);
    setEditorOpen(true);
  };

  return (
    <section id="intelligence-rules" className="qg-card rounded-2xl p-6">
      {/* Header + Action Buttons */}
      <div className="mb-4 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#FFF0E6] text-[#FF5500]">
              <SlidersHorizontal className="h-4 w-4" />
            </div>
            <h2 className="font-display text-base font-semibold text-[#111317]">
              {t.intelligence.rulesTitle}
            </h2>
            {rules.length > 0 ? (
              <Badge tone="neutral" className="font-num">
                {t.intelligence.rulesActiveCount(activeCount, rules.length)}
              </Badge>
            ) : null}
          </div>
          <p className="mt-1.5 text-xs text-[#64748B]">{t.intelligence.rulesSubtitle}</p>
        </div>

        {canWrite ? (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={simulating || applying || activeCount === 0}
              onClick={() => void handleSimulate()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[#FFD8BF] bg-white px-3.5 py-2 text-xs font-semibold text-[#D9480F] transition-colors hover:bg-[#FFF0E6] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Eye className="h-3.5 w-3.5" />
              <span>
                {simulating ? t.intelligence.rulesSimulatingCta : t.intelligence.rulesSimulateCta}
              </span>
            </button>

            <button
              type="button"
              disabled={simulating || applying || activeCount === 0}
              onClick={() => void handleApplyNow()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[#CBD5E1] bg-white px-3.5 py-2 text-xs font-semibold text-[#111317] transition-colors hover:bg-[#F1F5F9] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Play className="h-3.5 w-3.5 text-[#FF5500]" />
              <span>
                {applying ? t.intelligence.rulesApplyingCta : t.intelligence.rulesApplyNowCta}
              </span>
            </button>

            <button
              type="button"
              onClick={openCreateModal}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#E64D00]"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t.intelligence.rulesNewCta}</span>
            </button>
          </div>
        ) : null}
      </div>

      {/* Filter option */}
      {canWrite && rules.length > 0 ? (
        <div className="mb-4 flex items-center justify-between gap-2">
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-[#475569] select-none">
            <input
              type="checkbox"
              checked={onlyUncategorized}
              onChange={(e) => setOnlyUncategorized(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-[#CBD5E1] accent-[#FF5500]"
            />
            <span>{t.intelligence.rulesOnlyUncategorizedLabel}</span>
          </label>
        </div>
      ) : null}

      {/* Dry-Run Preview Banner & Matched Table */}
      {previewResult ? (
        <div className="mb-5 overflow-hidden rounded-xl border border-[#FFD8BF] bg-[#FFF0E6]/50">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#FFD8BF] px-4 py-3">
            <p className="text-xs font-semibold text-[#9A3412]">
              {previewResult.matched_count > 0
                ? t.intelligence.previewBannerTitle(previewResult.matched_count)
                : t.intelligence.previewBannerEmpty}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              {previewResult.matched_count > 0 && canWrite ? (
                <button
                  type="button"
                  disabled={applying}
                  onClick={() => void handleApplyNow()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[#FF5500] px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#E64D00] disabled:opacity-50"
                >
                  <Play className="h-3 w-3" />
                  <span>
                    {applying
                      ? t.intelligence.rulesApplyingCta
                      : t.intelligence.previewApplyFromBannerCta}
                  </span>
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => setPreviewResult(null)}
                className="rounded-lg border border-[#FFD8BF] bg-white px-2.5 py-1.5 text-xs font-semibold text-[#475569] transition-colors hover:bg-[#F9FAFC]"
              >
                {t.intelligence.previewDismissCta}
              </button>
            </div>
          </div>

          {previewResult.matches.length > 0 ? (
            <div className="max-h-64 overflow-y-auto bg-white">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-[#E2E8F0] bg-[#F9FAFC] text-[11px] font-semibold text-[#64748B]">
                    <th className="px-4 py-2">{t.intelligence.previewColTransaction}</th>
                    <th className="px-4 py-2">{t.intelligence.previewColRule}</th>
                    <th className="px-4 py-2">{t.intelligence.previewColResult}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#F1F5F9]">
                  {previewResult.matches.map((m) => (
                    <tr key={`${m.transaction_id}-${m.rule_id}`}>
                      <td className="px-4 py-2.5 font-medium text-[#111317]">{m.description}</td>
                      <td className="px-4 py-2.5 text-[#475569]">{m.rule_name}</td>
                      <td className="px-4 py-2.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge tone="orange">
                            {getCategoryLabel(m.target_category, locale)}
                          </Badge>
                          {m.target_counterparty ? (
                            <Badge tone="neutral">{m.target_counterparty}</Badge>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Rules List */}
      {sortedRules.length === 0 ? (
        <div className="qg-well flex flex-col items-center justify-center rounded-xl px-6 py-10 text-center">
          <SlidersHorizontal className="mb-2.5 h-6 w-6 text-[#94A3B8]" />
          <h3 className="font-display text-sm font-semibold text-[#111317]">
            {t.intelligence.rulesEmptyTitle}
          </h3>
          <p className="mt-1 max-w-md text-xs leading-relaxed text-[#64748B]">
            {t.intelligence.rulesEmptyBody}
          </p>
          {canWrite ? (
            <button
              type="button"
              onClick={openCreateModal}
              className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white hover:bg-[#E64D00]"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t.intelligence.rulesNewCta}</span>
            </button>
          ) : null}
        </div>
      ) : (
        <div className="space-y-3">
          {sortedRules.map((rule) => {
            const minText =
              rule.min_amount_cents !== null
                ? formatCurrency(rule.min_amount_cents, currency, { masked: isPrivacyMasked })
                : null;
            const maxText =
              rule.max_amount_cents !== null
                ? formatCurrency(rule.max_amount_cents, currency, { masked: isPrivacyMasked })
                : null;
            const rangeSummary = t.intelligence.ruleAmountRangeSummary(minText, maxText);
            const toggling = togglingRuleId === rule.id;

            return (
              <div
                key={rule.id}
                className={`rounded-xl border p-4 transition-colors ${
                  rule.is_active
                    ? 'border-[#E2E8F0] bg-white'
                    : 'border-[#E2E8F0] bg-[#F9FAFC] opacity-80'
                }`}
              >
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone="neutral" className="font-num">
                        {t.intelligence.rulePriorityBadge(rule.priority)}
                      </Badge>
                      <span className="text-sm font-semibold text-[#111317]">{rule.name}</span>
                      <VisibilityBadge visibility={rule.visibility} />
                      <Badge tone={rule.is_active ? 'orange' : 'neutral'}>
                        {rule.is_active
                          ? t.intelligence.ruleActiveLabel
                          : t.intelligence.rulePausedLabel}
                      </Badge>
                      {rule.mark_as_internal_transfer ? (
                        <Badge tone="warm">{t.intelligence.ruleInternalTransferBadge}</Badge>
                      ) : null}
                    </div>

                    {/* Deterministic Condition -> Target */}
                    <div className="flex flex-wrap items-center gap-2 text-xs text-[#475569]">
                      <span className="rounded-lg border border-[#E2E8F0] bg-[#F9FAFC] px-2.5 py-1">
                        <span className="font-medium text-[#64748B]">
                          {t.intelligence.ruleMatchField[rule.match_field]}{' '}
                          {t.intelligence.ruleMatchOperator[rule.match_operator]}
                        </span>{' '}
                        <span className="font-semibold text-[#111317]">
                          &ldquo;{rule.match_pattern}&rdquo;
                        </span>
                      </span>

                      <ArrowRight className="h-3.5 w-3.5 shrink-0 text-[#FF5500]" />

                      <Badge tone="orange">
                        {getCategoryLabel(rule.target_category, locale)}
                      </Badge>

                      {rule.target_counterparty ? (
                        <Badge tone="neutral">{rule.target_counterparty}</Badge>
                      ) : null}
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[#64748B]">
                      <span>
                        {rule.direction_filter
                          ? t.intelligence.ruleDirectionFilter[rule.direction_filter]
                          : t.intelligence.ruleDirectionAny}
                      </span>
                      {rangeSummary ? (
                        <>
                          <span>·</span>
                          <span className="font-num">{rangeSummary}</span>
                        </>
                      ) : null}
                      <span>·</span>
                      <span className="font-num">
                        {t.intelligence.ruleAppliedTimes(rule.times_applied)}
                      </span>
                    </div>
                  </div>

                  {canWrite ? (
                    <div className="flex items-center gap-2">
                      {/* Accessible Active/Paused Switch */}
                      <button
                        type="button"
                        role="switch"
                        aria-checked={rule.is_active}
                        aria-label={t.intelligence.ruleToggleAria(rule.name)}
                        disabled={toggling}
                        onClick={() => void handleToggleRule(rule)}
                        className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full transition-colors focus:outline-none focus:ring-3 focus:ring-[#FF5500]/25 disabled:opacity-50 ${
                          rule.is_active ? 'bg-[#FF5500]' : 'bg-[#CBD5E1]'
                        }`}
                      >
                        <span
                          className={`inline-block h-4 w-4 transform rounded-full bg-white shadow-xs transition-transform ${
                            rule.is_active ? 'translate-x-6' : 'translate-x-1'
                          }`}
                        />
                      </button>

                      <button
                        type="button"
                        onClick={() => openEditModal(rule)}
                        aria-label={`${t.intelligence.ruleEditCta} ${rule.name}`}
                        className="inline-flex items-center gap-1 rounded-lg border border-[#E2E8F0] bg-white px-2.5 py-1.5 text-xs font-medium text-[#475569] transition-colors hover:border-[#FFD8BF] hover:bg-[#FFF0E6] hover:text-[#D9480F]"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                        <span className="hidden sm:inline">{t.intelligence.ruleEditCta}</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setDeleteError(null);
                          setDeleteTarget(rule);
                        }}
                        aria-label={`${t.intelligence.ruleDeleteCta} ${rule.name}`}
                        className="inline-flex items-center gap-1 rounded-lg border border-[#E2E8F0] bg-white px-2.5 py-1.5 text-xs font-medium text-[#64748B] transition-colors hover:border-red-200 hover:bg-[#FEF2F2] hover:text-[#DC2626]"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Rule Create/Edit Modal */}
      <RuleEditorModal
        key={editingRule ? `edit-${editingRule.id}` : `create-${editorOpen ? 'open' : 'closed'}`}
        isOpen={editorOpen}
        editingRule={editingRule}
        workspaceId={workspaceId}
        workspaceType={workspaceType}
        currency={currency}
        onClose={() => setEditorOpen(false)}
        onCreate={onCreateRule}
        onUpdate={onUpdateRule}
      />

      {/* Rule Delete Confirmation Modal */}
      <ConfirmDeleteModal
        isOpen={deleteTarget !== null}
        onClose={() => {
          if (!deleting) {
            setDeleteTarget(null);
            setDeleteError(null);
          }
        }}
        onConfirm={handleConfirmDelete}
        title={t.confirmDelete.ruleTitle}
        itemSummary={deleteTarget?.name}
        impactWarning={t.confirmDelete.ruleImpact}
        errorMessage={deleteError}
        isBusy={deleting}
      />
    </section>
  );
}

interface RuleEditorModalProps {
  isOpen: boolean;
  editingRule: TransactionRuleItem | null;
  workspaceId: string;
  workspaceType: WorkspaceType;
  currency: string;
  onClose: () => void;
  onCreate: (payload: CreateTransactionRuleRequest) => Promise<void>;
  onUpdate: (ruleId: string, payload: UpdateTransactionRuleRequest) => Promise<void>;
}

function RuleEditorModal({
  isOpen,
  editingRule,
  workspaceId,
  workspaceType,
  currency,
  onClose,
  onCreate,
  onUpdate,
}: RuleEditorModalProps) {
  const { isPrivacyMasked } = usePrivacy();
  const { locale, t, formatApiError } = useI18n();

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  const initialPreset = editingRule
    ? LEDGER_CATEGORIES.find(
        (c) => c.id.toLowerCase() === editingRule.target_category.trim().toLowerCase(),
      )?.id ?? CUSTOM_CATEGORY_VALUE
    : LEDGER_CATEGORIES[1]?.id ?? 'Alimentação';

  const [name, setName] = useState(editingRule?.name ?? '');
  const [priority, setPriority] = useState(String(editingRule?.priority ?? 100));
  const [matchField, setMatchField] = useState<TransactionRuleMatchField>(
    editingRule?.match_field ?? 'DESCRIPTION',
  );
  const [matchOperator, setMatchOperator] = useState<TransactionRuleMatchOperator>(
    editingRule?.match_operator ?? 'CONTAINS',
  );
  const [matchPattern, setMatchPattern] = useState(editingRule?.match_pattern ?? '');
  const [directionFilter, setDirectionFilter] = useState<TransactionRuleDirectionFilter | ''>(
    editingRule?.direction_filter ?? '',
  );
  const [minAmountCents, setMinAmountCents] = useState(editingRule?.min_amount_cents ?? 0);
  const [maxAmountCents, setMaxAmountCents] = useState(editingRule?.max_amount_cents ?? 0);
  const [categorySelect, setCategorySelect] = useState(initialPreset);
  const [customCategory, setCustomCategory] = useState(
    initialPreset === CUSTOM_CATEGORY_VALUE ? editingRule?.target_category ?? '' : '',
  );
  const [targetCounterparty, setTargetCounterparty] = useState(
    editingRule?.target_counterparty ?? '',
  );
  const [markAsInternalTransfer, setMarkAsInternalTransfer] = useState(
    editingRule?.mark_as_internal_transfer ?? false,
  );
  const [visibility, setVisibility] = useState<Visibility>(
    editingRule?.visibility ?? (workspaceType === 'FAMILY' ? 'SHARED' : 'PRIVATE'),
  );

  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useModalFocusTrap({
    isOpen,
    dialogRef,
    initialFocusRef: nameInputRef,
    onClose,
    isBusy: saving,
  });

  if (!isOpen) {
    return null;
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const trimmedName = name.trim();
    if (!trimmedName) {
      setFormError(t.intelligence.errRuleName);
      return;
    }

    const trimmedPattern = matchPattern.trim();
    if (!trimmedPattern) {
      setFormError(t.intelligence.errRulePattern);
      return;
    }

    const parsedPriority = Number.parseInt(priority, 10);
    if (!Number.isSafeInteger(parsedPriority) || parsedPriority < 1 || parsedPriority > 10_000) {
      setFormError(t.intelligence.errRulePriority);
      return;
    }

    const resolvedCategory =
      categorySelect === CUSTOM_CATEGORY_VALUE ? customCategory.trim() : categorySelect;
    if (!resolvedCategory) {
      setFormError(t.intelligence.errRuleCategory);
      return;
    }

    const effectiveMin = isPrivacyMasked
      ? editingRule?.min_amount_cents ?? null
      : minAmountCents > 0
        ? minAmountCents
        : null;
    const effectiveMax = isPrivacyMasked
      ? editingRule?.max_amount_cents ?? null
      : maxAmountCents > 0
        ? maxAmountCents
        : null;

    if (effectiveMin !== null && effectiveMax !== null && effectiveMin > effectiveMax) {
      setFormError(t.intelligence.errRuleAmountBounds);
      return;
    }

    const trimmedCounterparty = targetCounterparty.trim();

    setSaving(true);
    try {
      if (editingRule) {
        await onUpdate(editingRule.id, {
          name: trimmedName,
          priority: parsedPriority,
          match_field: matchField,
          match_operator: matchOperator,
          match_pattern: trimmedPattern,
          direction_filter: directionFilter === '' ? null : directionFilter,
          min_amount_cents: effectiveMin,
          max_amount_cents: effectiveMax,
          target_category: resolvedCategory,
          target_counterparty: trimmedCounterparty.length > 0 ? trimmedCounterparty : null,
          mark_as_internal_transfer: markAsInternalTransfer,
        });
      } else {
        await onCreate({
          workspace_id: workspaceId,
          visibility: workspaceType === 'FAMILY' ? visibility : 'PRIVATE',
          name: trimmedName,
          priority: parsedPriority,
          match_field: matchField,
          match_operator: matchOperator,
          match_pattern: trimmedPattern,
          direction_filter: directionFilter === '' ? null : directionFilter,
          min_amount_cents: effectiveMin,
          max_amount_cents: effectiveMax,
          target_category: resolvedCategory,
          target_counterparty: trimmedCounterparty.length > 0 ? trimmedCounterparty : null,
          mark_as_internal_transfer: markAsInternalTransfer,
        });
      }
      onClose();
    } catch (err) {
      setFormError(formatApiError(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#111317]/40 p-4 backdrop-blur-[2px]"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !saving) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="rule-editor-modal-title"
        className="qg-card-elevated qg-modal-enter max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-2xl border border-[#E2E8F0] bg-white"
      >
        <div className="flex items-start justify-between gap-3 border-b border-[#E2E8F0] px-6 py-4">
          <div>
            <h2
              id="rule-editor-modal-title"
              className="font-display text-base font-semibold text-[#111317]"
            >
              {editingRule
                ? t.intelligence.ruleModalEditTitle
                : t.intelligence.ruleModalCreateTitle}
            </h2>
            <p className="mt-0.5 text-xs text-[#64748B]">{t.intelligence.ruleModalSubtitle}</p>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            aria-label={t.common.closeModalAria}
            className="rounded-lg p-1.5 text-[#64748B] transition-colors hover:bg-[#F1F5F9] hover:text-[#111317] disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4 px-6 py-5">
          {isPrivacyMasked ? (
            <div className="rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] px-3.5 py-2.5 text-xs text-[#9A3412]">
              {t.common.privacyModalNotice}
            </div>
          ) : null}

          {formError ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-red-200 bg-[#FEF2F2] px-3.5 py-2.5 text-xs text-[#DC2626]"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{formError}</span>
            </div>
          ) : null}

          <div className="grid gap-4 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <label
                htmlFor="rule-name-input"
                className="mb-1.5 block text-xs font-medium text-[#475569]"
              >
                {t.intelligence.ruleNameLabel} <span className="text-[#DC2626]">*</span>
              </label>
              <input
                ref={nameInputRef}
                id="rule-name-input"
                type="text"
                maxLength={100}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t.intelligence.ruleNamePlaceholder}
                className="qg-input w-full rounded-xl px-3 py-2 text-sm"
              />
            </div>

            <div>
              <label
                htmlFor="rule-priority-input"
                className="mb-1.5 block text-xs font-medium text-[#475569]"
              >
                {t.intelligence.rulePriorityLabel}
              </label>
              <input
                id="rule-priority-input"
                type="number"
                min={1}
                max={10000}
                value={priority}
                onChange={(e) => setPriority(e.target.value)}
                className="qg-input font-num w-full rounded-xl px-3 py-2 text-sm"
              />
              <p className="mt-1 text-[11px] text-[#64748B]">{t.intelligence.rulePriorityHint}</p>
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label
                htmlFor="rule-field-select"
                className="mb-1.5 block text-xs font-medium text-[#475569]"
              >
                {t.intelligence.ruleMatchFieldLabel}
              </label>
              <select
                id="rule-field-select"
                value={matchField}
                onChange={(e) => setMatchField(e.target.value as TransactionRuleMatchField)}
                className="qg-input w-full rounded-xl px-3 py-2 text-sm"
              >
                <option value="DESCRIPTION">{t.intelligence.ruleMatchField.DESCRIPTION}</option>
                <option value="COUNTERPARTY">{t.intelligence.ruleMatchField.COUNTERPARTY}</option>
                <option value="ANY">{t.intelligence.ruleMatchField.ANY}</option>
              </select>
            </div>

            <div>
              <label
                htmlFor="rule-operator-select"
                className="mb-1.5 block text-xs font-medium text-[#475569]"
              >
                {t.intelligence.ruleMatchOperatorLabel}
              </label>
              <select
                id="rule-operator-select"
                value={matchOperator}
                onChange={(e) =>
                  setMatchOperator(e.target.value as TransactionRuleMatchOperator)
                }
                className="qg-input w-full rounded-xl px-3 py-2 text-sm"
              >
                <option value="CONTAINS">{t.intelligence.ruleMatchOperator.CONTAINS}</option>
                <option value="STARTS_WITH">
                  {t.intelligence.ruleMatchOperator.STARTS_WITH}
                </option>
                <option value="EXACT">{t.intelligence.ruleMatchOperator.EXACT}</option>
              </select>
            </div>
          </div>

          <div>
            <label
              htmlFor="rule-pattern-input"
              className="mb-1.5 block text-xs font-medium text-[#475569]"
            >
              {t.intelligence.ruleMatchPatternLabel} <span className="text-[#DC2626]">*</span>
            </label>
            <input
              id="rule-pattern-input"
              type="text"
              maxLength={120}
              value={matchPattern}
              onChange={(e) => setMatchPattern(e.target.value)}
              placeholder={t.intelligence.ruleMatchPatternPlaceholder}
              className="qg-input w-full rounded-xl px-3 py-2 text-sm"
            />
            <p className="mt-1 text-[11px] text-[#64748B]">{t.intelligence.ruleNoRegexHint}</p>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label
                htmlFor="rule-direction-select"
                className="mb-1.5 block text-xs font-medium text-[#475569]"
              >
                {t.intelligence.ruleDirectionLabel}
              </label>
              <select
                id="rule-direction-select"
                value={directionFilter}
                onChange={(e) =>
                  setDirectionFilter(e.target.value as TransactionRuleDirectionFilter | '')
                }
                className="qg-input w-full rounded-xl px-3 py-2 text-sm"
              >
                <option value="">{t.intelligence.ruleDirectionAny}</option>
                <option value="OUTFLOW">{t.intelligence.ruleDirectionFilter.OUTFLOW}</option>
                <option value="INFLOW">{t.intelligence.ruleDirectionFilter.INFLOW}</option>
              </select>
            </div>

            {workspaceType === 'FAMILY' && !editingRule ? (
              <div>
                <label
                  htmlFor="rule-visibility-select"
                  className="mb-1.5 block text-xs font-medium text-[#475569]"
                >
                  {t.intelligence.ruleVisibilityLabel}
                </label>
                <select
                  id="rule-visibility-select"
                  value={visibility}
                  onChange={(e) => setVisibility(e.target.value as Visibility)}
                  className="qg-input w-full rounded-xl px-3 py-2 text-sm"
                >
                  <option value="SHARED">{t.enums.visibility.SHARED}</option>
                  <option value="PRIVATE">{t.enums.visibility.PRIVATE}</option>
                </select>
              </div>
            ) : null}
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <MoneyInput
              id="rule-min-amount"
              label={t.intelligence.ruleMinAmountLabel}
              valueCents={minAmountCents}
              onChangeCents={setMinAmountCents}
              currency={currency}
              masked={isPrivacyMasked}
              helperText={t.intelligence.ruleAmountOptionalHint}
            />
            <MoneyInput
              id="rule-max-amount"
              label={t.intelligence.ruleMaxAmountLabel}
              valueCents={maxAmountCents}
              onChangeCents={setMaxAmountCents}
              currency={currency}
              masked={isPrivacyMasked}
            />
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label
                htmlFor="rule-category-select"
                className="mb-1.5 block text-xs font-medium text-[#475569]"
              >
                {t.intelligence.ruleTargetCategoryLabel}{' '}
                <span className="text-[#DC2626]">*</span>
              </label>
              <select
                id="rule-category-select"
                value={categorySelect}
                onChange={(e) => setCategorySelect(e.target.value)}
                className="qg-input w-full rounded-xl px-3 py-2 text-sm"
              >
                {LEDGER_CATEGORIES.map((cat) => (
                  <option key={cat.id} value={cat.id}>
                    {locale === 'en-US' ? cat.labelEn : cat.labelPt}
                  </option>
                ))}
                <option value={CUSTOM_CATEGORY_VALUE}>
                  {t.intelligence.ruleCustomCategoryLabel}
                </option>
              </select>
            </div>

            <div>
              <label
                htmlFor="rule-counterparty-input"
                className="mb-1.5 block text-xs font-medium text-[#475569]"
              >
                {t.intelligence.ruleTargetCounterpartyLabel}
              </label>
              <input
                id="rule-counterparty-input"
                type="text"
                maxLength={120}
                value={targetCounterparty}
                onChange={(e) => setTargetCounterparty(e.target.value)}
                placeholder={t.intelligence.ruleTargetCounterpartyPlaceholder}
                className="qg-input w-full rounded-xl px-3 py-2 text-sm"
              />
            </div>
          </div>

          {categorySelect === CUSTOM_CATEGORY_VALUE ? (
            <div>
              <label
                htmlFor="rule-custom-category-input"
                className="mb-1.5 block text-xs font-medium text-[#475569]"
              >
                {t.intelligence.ruleCustomCategoryLabel}{' '}
                <span className="text-[#DC2626]">*</span>
              </label>
              <input
                id="rule-custom-category-input"
                type="text"
                maxLength={64}
                value={customCategory}
                onChange={(e) => setCustomCategory(e.target.value)}
                placeholder={t.intelligence.ruleCustomCategoryPlaceholder}
                className="qg-input w-full rounded-xl px-3 py-2 text-sm"
              />
            </div>
          ) : null}

          <label className="qg-well flex cursor-pointer items-start gap-3 rounded-xl px-3.5 py-3 select-none">
            <input
              type="checkbox"
              checked={markAsInternalTransfer}
              onChange={(e) => setMarkAsInternalTransfer(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-[#CBD5E1] accent-[#FF5500]"
            />
            <span className="space-y-0.5">
              <span className="block text-xs font-semibold text-[#111317]">
                {t.intelligence.ruleMarkTransferLabel}
              </span>
              <span className="block text-[11px] text-[#64748B]">
                {t.intelligence.ruleMarkTransferHint}
              </span>
            </span>
          </label>

          <div className="flex items-center justify-end gap-2 border-t border-[#E2E8F0] pt-4">
            <button
              type="button"
              disabled={saving}
              onClick={onClose}
              className="rounded-xl border border-[#E2E8F0] bg-white px-4 py-2 text-xs font-semibold text-[#475569] transition-colors hover:bg-[#F1F5F9] hover:text-[#111317] disabled:opacity-50"
            >
              {t.common.cancel}
            </button>
            <button
              type="submit"
              disabled={saving}
              className="rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#E64D00] disabled:opacity-50"
            >
              {saving
                ? t.intelligence.ruleSavingCta
                : editingRule
                  ? t.intelligence.ruleSaveEditCta
                  : t.intelligence.ruleSaveCreateCta}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
