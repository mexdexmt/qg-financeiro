import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  KeyRound,
  Plus,
  ShieldCheck,
  Sparkles,
  Trash2,
  Users,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';
import type {
  CreateFamilyWizardRequest,
  CreateFamilyWizardResponse,
  FamilyBucketPreset,
  InviteRole,
  NoteHorizon,
} from '../api/types';
import { usePrivacy } from '../context/PrivacyContext';
import { useI18n } from '../i18n/I18nContext';
import { BASIS_POINTS_TOTAL } from '../lib/money';
import { Badge } from './Badge';
import { Modal } from './Modal';
import { MoneyAmount } from './MoneyAmount';
import { MoneyInput } from './MoneyInput';

export interface FamilyWizardModalProps {
  isOpen: boolean;
  onClose: () => void;
  defaultCurrency?: string;
  onCreated: (workspaceId: string) => Promise<void>;
}

interface InviteDraft {
  id: string;
  email: string;
  role: InviteRole;
}

interface CustomBucketDraft {
  id: string;
  name: string;
  percentText: string;
}

function parsePercentTextToBps(raw: string): number {
  const normalized = raw.trim().replace(',', '.');
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(normalized)) {
    return -1;
  }
  const [wholePart, fracPart = ''] = normalized.split('.');
  const whole = Number.parseInt(wholePart ?? '0', 10);
  const frac = Number.parseInt(fracPart.padEnd(2, '0'), 10);
  return whole * 100 + frac;
}

export function FamilyWizardModal({
  isOpen,
  onClose,
  defaultCurrency = 'BRL',
  onCreated,
}: FamilyWizardModalProps) {
  const { isPrivacyMasked } = usePrivacy();
  const { t, formatPercentFromBps, formatApiError } = useI18n();

  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Step 1: Identity, invites, plan editing permission
  const [familyName, setFamilyName] = useState('');
  const [currency, setCurrency] = useState(defaultCurrency);
  const [invites, setInvites] = useState<InviteDraft[]>([]);
  const [membersCanEditPlans, setMembersCanEditPlans] = useState(true);

  // Step 2: Sharing visibility
  const [shareAccounts, setShareAccounts] = useState(true);
  const [shareGoals, setShareGoals] = useState(true);
  const [shareNotes, setShareNotes] = useState(true);
  const [shareCards, setShareCards] = useState(true);

  // Step 3: Starter setup
  const [createSharedAccounts, setCreateSharedAccounts] = useState(true);
  const [bucketPreset, setBucketPreset] = useState<FamilyBucketPreset>('50_20_22_8');
  const [customBuckets, setCustomBuckets] = useState<CustomBucketDraft[]>([
    { id: 'cb-1', name: 'Essenciais', percentText: '50' },
    { id: 'cb-2', name: 'Reserva', percentText: '30' },
    { id: 'cb-3', name: 'Investimentos', percentText: '20' },
  ]);
  const [includeGoal, setIncludeGoal] = useState(false);
  const [goalName, setGoalName] = useState('');
  const [goalTargetCents, setGoalTargetCents] = useState(0);
  const [goalMonthlyCents, setGoalMonthlyCents] = useState(0);
  const [goalTargetDate, setGoalTargetDate] = useState('');

  const [includePlan, setIncludePlan] = useState(false);
  const [planHorizon, setPlanHorizon] = useState<NoteHorizon>('5y');
  const [planTitle, setPlanTitle] = useState('');
  const [planContent, setPlanContent] = useState('');

  // Completion state (one-time tokens purged on close!)
  const [createdResult, setCreatedResult] = useState<CreateFamilyWizardResponse | null>(null);
  const [copiedInviteId, setCopiedInviteId] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) {
      // Purge one-time invite tokens immediately on close
      setCreatedResult(null);
      setCopiedInviteId(null);
      return;
    }
    setStep(1);
    setErrorMsg(null);
    setSubmitting(false);
    setFamilyName('');
    setCurrency(defaultCurrency);
    setInvites([]);
    setMembersCanEditPlans(true);
    setShareAccounts(true);
    setShareGoals(true);
    setShareNotes(true);
    setShareCards(true);
    setCreateSharedAccounts(true);
    setBucketPreset('50_20_22_8');
    setCustomBuckets([
      { id: 'cb-1', name: 'Essenciais', percentText: '50' },
      { id: 'cb-2', name: 'Reserva', percentText: '30' },
      { id: 'cb-3', name: 'Investimentos', percentText: '20' },
    ]);
    setIncludeGoal(false);
    setGoalName('');
    setGoalTargetCents(0);
    setGoalMonthlyCents(0);
    setGoalTargetDate('');
    setIncludePlan(false);
    setPlanHorizon('5y');
    setPlanTitle('');
    setPlanContent('');
    setCreatedResult(null);
    setCopiedInviteId(null);
  }, [isOpen, defaultCurrency]);

  const customBucketsBpsSum = useMemo(() => {
    let sum = 0;
    for (const row of customBuckets) {
      const bps = parsePercentTextToBps(row.percentText);
      if (bps > 0) {
        sum += bps;
      }
    }
    return sum;
  }, [customBuckets]);

  const validateStep = (targetStep: 1 | 2 | 3): boolean => {
    setErrorMsg(null);
    if (targetStep === 1) {
      const trimmed = familyName.trim();
      if (trimmed.length < 2 || trimmed.length > 80) {
        setErrorMsg(t.familyWizard.errFamilyName);
        return false;
      }
      const seenEmails = new Set<string>();
      for (const inv of invites) {
        const email = inv.email.trim().toLowerCase();
        if (!email || !email.includes('@')) {
          setErrorMsg(t.familyWizard.errInvalidInviteEmail);
          return false;
        }
        if (seenEmails.has(email)) {
          setErrorMsg(t.familyWizard.errDuplicateInviteEmail);
          return false;
        }
        seenEmails.add(email);
      }
      return true;
    }

    if (targetStep === 3) {
      if (bucketPreset === 'custom') {
        if (customBuckets.length === 0) {
          setErrorMsg(t.familyWizard.errCustomBucketsSum);
          return false;
        }
        let sum = 0;
        for (const row of customBuckets) {
          if (!row.name.trim()) {
            setErrorMsg(t.familyWizard.errCustomBucketName);
            return false;
          }
          const bps = parsePercentTextToBps(row.percentText);
          if (bps <= 0) {
            setErrorMsg(t.familyWizard.errCustomBucketsSum);
            return false;
          }
          sum += bps;
        }
        if (sum !== BASIS_POINTS_TOTAL) {
          setErrorMsg(t.familyWizard.errCustomBucketsSum);
          return false;
        }
      }

      if (includeGoal) {
        if (!goalName.trim() || goalTargetCents <= 0) {
          setErrorMsg(t.familyWizard.errGoalFields);
          return false;
        }
      }

      if (includePlan) {
        if (!planTitle.trim() || !planContent.trim()) {
          setErrorMsg(t.familyWizard.errPlanFields);
          return false;
        }
      }
    }

    return true;
  };

  const handleNext = () => {
    if (step === 1 && !validateStep(1)) {
      return;
    }
    if (step === 3 && !validateStep(3)) {
      return;
    }
    setErrorMsg(null);
    setStep((prev) => (prev < 4 ? ((prev + 1) as 1 | 2 | 3 | 4) : prev));
  };

  const handleSubmitWizard = async () => {
    if (!validateStep(1) || !validateStep(3)) {
      return;
    }
    setErrorMsg(null);
    setSubmitting(true);

    const payload: CreateFamilyWizardRequest = {
      name: familyName.trim(),
      default_currency: currency,
      settings: {
        share_accounts: shareAccounts,
        share_goals: shareGoals,
        share_notes: shareNotes,
        share_cards: shareCards,
        members_can_edit_plans: membersCanEditPlans,
      },
      ...(invites.length > 0
        ? {
            initial_invites: invites.map((inv) => ({
              email: inv.email.trim().toLowerCase(),
              role: inv.role,
              expires_in_hours: 72,
            })),
          }
        : {}),
      initial_setup: {
        create_shared_accounts: createSharedAccounts,
        bucket_preset: bucketPreset,
        ...(bucketPreset === 'custom'
          ? {
              custom_buckets: customBuckets.map((row) => ({
                name: row.name.trim(),
                target_bps: parsePercentTextToBps(row.percentText),
              })),
            }
          : {}),
        ...(includeGoal
          ? {
              initial_goal: {
                name: goalName.trim(),
                target_cents: goalTargetCents,
                target_date: goalTargetDate.trim() || null,
                monthly_contribution_cents: goalMonthlyCents,
              },
            }
          : {}),
        ...(includePlan
          ? {
              initial_plan_note: {
                horizon: planHorizon,
                title: planTitle.trim(),
                content: planContent.trim(),
              },
            }
          : {}),
      },
    };

    try {
      const res = await api.createFamilyWizard(payload);
      await onCreated(res.workspace.id);
      setCreatedResult(res);
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleCopyToken = async (inviteId: string, token: string) => {
    try {
      await navigator.clipboard.writeText(token);
      setCopiedInviteId(inviteId);
    } catch {
      // Token remains selectable even if Clipboard API is restricted
    }
  };

  const stepHeaders = [
    t.familyWizard.step1Title,
    t.familyWizard.step2Title,
    t.familyWizard.step3Title,
    t.familyWizard.step4Title,
  ];

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={t.familyWizard.modalTitle}
      subtitle={t.familyWizard.modalSubtitle}
      maxWidthClass="max-w-2xl"
    >
      {createdResult ? (
        <div className="space-y-5">
          <div className="flex flex-col items-center rounded-2xl border border-[#FFD8BF] bg-[#FFF8F3] px-5 py-6 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-full bg-[#FFF0E6] text-[#FF5500]">
              <CheckCircle2 className="h-6 w-6" />
            </div>
            <h3 className="mt-3 font-display text-base font-bold text-[#111317]">
              {t.familyWizard.createdTitle}
            </h3>
            <p className="mt-1 text-xs text-[#64748B]">
              {t.familyWizard.createdSubtitle(createdResult.workspace.name)}
            </p>
            <div className="mt-3 flex flex-wrap justify-center gap-1.5">
              {createdResult.starter_summary.accounts_created > 0 ? (
                <Badge tone="orange">
                  {t.familyWizard.summaryAccounts(
                    createdResult.starter_summary.accounts_created,
                  )}
                </Badge>
              ) : null}
              {createdResult.starter_summary.buckets_created > 0 ? (
                <Badge tone="warm">
                  {t.familyWizard.summaryBuckets(
                    createdResult.starter_summary.buckets_created,
                  )}
                </Badge>
              ) : null}
              {createdResult.starter_summary.goals_created > 0 ? (
                <Badge tone="neutral">
                  {t.familyWizard.summaryGoals(createdResult.starter_summary.goals_created)}
                </Badge>
              ) : null}
              {createdResult.starter_summary.plan_notes_created > 0 ? (
                <Badge tone="neutral">
                  {t.familyWizard.summaryPlans(
                    createdResult.starter_summary.plan_notes_created,
                  )}
                </Badge>
              ) : null}
            </div>
          </div>

          {createdResult.invites.length > 0 ? (
            <div className="space-y-3 rounded-2xl border-2 border-[#FF5500] bg-[#FFF0E6] p-4">
              <div className="flex items-start gap-2">
                <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-[#FF5500]" />
                <div>
                  <p className="text-xs font-bold text-[#111317]">
                    {t.familyWizard.oneTimeTokensTitle}
                  </p>
                  <p className="mt-0.5 text-[11px] text-[#D9480F]">
                    {t.familyWizard.oneTimeTokensNotice}
                  </p>
                </div>
              </div>

              <div className="space-y-2">
                {createdResult.invites.map((item) => {
                  const copied = copiedInviteId === item.invite.id;
                  return (
                    <div
                      key={item.invite.id}
                      className="rounded-xl border border-[#FFD8BF] bg-white p-3"
                    >
                      <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
                        <span className="font-semibold text-[#111317]">
                          {item.invite.invitee_email}
                        </span>
                        <Badge tone="orange">{t.enums.role[item.invite.role]}</Badge>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <code className="font-num min-w-0 flex-1 break-all rounded-lg bg-[#F9FAFC] px-2.5 py-1.5 text-[11px] font-semibold text-[#111317] select-all">
                          {item.invite_token}
                        </code>
                        <button
                          type="button"
                          onClick={() =>
                            void handleCopyToken(item.invite.id, item.invite_token)
                          }
                          className="inline-flex items-center gap-1 rounded-lg bg-[#FF5500] px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-[#E64D00]"
                        >
                          {copied ? (
                            <>
                              <Check className="h-3 w-3" />
                              <span>{t.family.copiedTokenCta}</span>
                            </>
                          ) : (
                            <>
                              <Copy className="h-3 w-3" />
                              <span>{t.family.copyTokenCta}</span>
                            </>
                          )}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          <div className="flex justify-end border-t border-[#E2E8F0] pt-4">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl bg-[#FF5500] px-5 py-2 text-xs font-semibold text-white hover:bg-[#E64D00]"
            >
              {t.familyWizard.enterFamilyCta}
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-5">
          {/* 4-Step Orange Stepper */}
          <ol className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {stepHeaders.map((label, idx) => {
              const num = (idx + 1) as 1 | 2 | 3 | 4;
              const active = step === num;
              const done = step > num;
              return (
                <li
                  key={label}
                  className={`flex items-center justify-center rounded-xl border px-2.5 py-2 text-center text-[11px] font-semibold transition-colors ${
                    active
                      ? 'border-[#FF5500] bg-[#FF5500] text-white shadow-xs'
                      : done
                        ? 'border-[#FFD8BF] bg-[#FFF0E6] text-[#D9480F]'
                        : 'border-[#E2E8F0] bg-[#F9FAFC] text-[#64748B]'
                  }`}
                >
                  <span className="truncate">{label}</span>
                </li>
              );
            })}
          </ol>

          {errorMsg ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-red-200 bg-[#FEF2F2] px-3.5 py-2.5 text-xs text-[#DC2626]"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          ) : null}

          {/* STEP 1: IDENTITY & CONNECTION */}
          {step === 1 ? (
            <div className="space-y-4">
              <p className="text-xs text-[#64748B]">{t.familyWizard.step1Intro}</p>

              <div className="grid gap-3 sm:grid-cols-3">
                <div className="sm:col-span-2">
                  <label
                    htmlFor="wiz-family-name"
                    className="mb-1 block text-xs font-semibold text-[#111317]"
                  >
                    {t.familyWizard.familyNameLabel}
                  </label>
                  <input
                    id="wiz-family-name"
                    type="text"
                    required
                    minLength={2}
                    maxLength={80}
                    value={familyName}
                    onChange={(e) => setFamilyName(e.target.value)}
                    placeholder={t.familyWizard.familyNamePlaceholder}
                    className="qg-input w-full rounded-xl px-3 py-2 text-xs"
                  />
                </div>
                <div>
                  <label
                    htmlFor="wiz-currency"
                    className="mb-1 block text-xs font-semibold text-[#111317]"
                  >
                    {t.familyWizard.currencyLabel}
                  </label>
                  <select
                    id="wiz-currency"
                    value={currency}
                    onChange={(e) => setCurrency(e.target.value)}
                    className="qg-input w-full rounded-xl px-3 py-2 text-xs"
                  >
                    <option value="BRL">BRL (R$)</option>
                    <option value="USD">USD ($)</option>
                    <option value="EUR">EUR (€)</option>
                  </select>
                </div>
              </div>

              <div className="flex items-center gap-2 rounded-xl border border-[#FFD8BF] bg-[#FFF8F3] px-3 py-2 text-xs font-medium text-[#D9480F]">
                <ShieldCheck className="h-4 w-4 shrink-0 text-[#FF5500]" />
                <span>{t.familyWizard.creatorRoleBadge}</span>
              </div>

              {/* Optional initial invites */}
              <div className="qg-well space-y-2.5 rounded-xl p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-xs font-semibold text-[#111317]">
                      {t.familyWizard.initialInvitesTitle}
                    </p>
                    <p className="text-[11px] text-[#64748B]">
                      {t.familyWizard.initialInvitesHint}
                    </p>
                  </div>
                  {invites.length < 10 ? (
                    <button
                      type="button"
                      onClick={() =>
                        setInvites((prev) => [
                          ...prev,
                          {
                            id: `inv-${Date.now()}-${prev.length}`,
                            email: '',
                            role: 'PARTNER',
                          },
                        ])
                      }
                      className="inline-flex items-center gap-1 rounded-lg border border-[#FFD8BF] bg-white px-2.5 py-1.5 text-[11px] font-semibold text-[#D9480F] hover:bg-[#FFF0E6]"
                    >
                      <Plus className="h-3 w-3" />
                      <span>{t.familyWizard.addInviteCta.replace(/^\+\s*/, '')}</span>
                    </button>
                  ) : null}
                </div>

                {invites.length > 0 ? (
                  <div className="space-y-2">
                    {invites.map((inv) => (
                      <div key={inv.id} className="flex flex-wrap items-center gap-2">
                        <input
                          type="email"
                          value={inv.email}
                          onChange={(e) =>
                            setInvites((prev) =>
                              prev.map((item) =>
                                item.id === inv.id
                                  ? { ...item, email: e.target.value }
                                  : item,
                              ),
                            )
                          }
                          placeholder={t.family.inviteEmailPlaceholder}
                          className="qg-input min-w-[180px] flex-1 rounded-lg px-2.5 py-1.5 text-xs"
                        />
                        <select
                          value={inv.role}
                          onChange={(e) =>
                            setInvites((prev) =>
                              prev.map((item) =>
                                item.id === inv.id
                                  ? { ...item, role: e.target.value as InviteRole }
                                  : item,
                              ),
                            )
                          }
                          className="qg-input rounded-lg px-2.5 py-1.5 text-xs"
                        >
                          <option value="PARTNER">{t.enums.role.PARTNER}</option>
                          <option value="VIEWER">{t.enums.role.VIEWER}</option>
                        </select>
                        <button
                          type="button"
                          onClick={() =>
                            setInvites((prev) => prev.filter((item) => item.id !== inv.id))
                          }
                          aria-label={t.familyWizard.removeInviteAria}
                          className="rounded-lg p-1.5 text-[#64748B] hover:bg-[#FEF2F2] hover:text-[#DC2626]"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>

              {/* Plan editing governance toggle */}
              <ToggleRow
                label={t.familyWizard.membersCanEditPlansLabel}
                hint={t.familyWizard.membersCanEditPlansHint}
                checked={membersCanEditPlans}
                onChange={setMembersCanEditPlans}
              />
            </div>
          ) : null}

          {/* STEP 2: SHARING & VISIBILITY */}
          {step === 2 ? (
            <div className="space-y-3">
              <p className="text-xs text-[#64748B]">{t.familyWizard.step2Intro}</p>

              <ToggleRow
                label={t.familyWizard.shareAccountsLabel}
                hint={t.familyWizard.shareAccountsHint}
                checked={shareAccounts}
                onChange={setShareAccounts}
              />
              <ToggleRow
                label={t.familyWizard.shareGoalsLabel}
                hint={t.familyWizard.shareGoalsHint}
                checked={shareGoals}
                onChange={setShareGoals}
              />
              <ToggleRow
                label={t.familyWizard.shareNotesLabel}
                hint={t.familyWizard.shareNotesHint}
                checked={shareNotes}
                onChange={setShareNotes}
              />
              <ToggleRow
                label={t.familyWizard.shareCardsLabel}
                hint={t.familyWizard.shareCardsHint}
                checked={shareCards}
                onChange={setShareCards}
              />
            </div>
          ) : null}

          {/* STEP 3: STARTER SETUP */}
          {step === 3 ? (
            <div className="space-y-4">
              <p className="text-xs text-[#64748B]">{t.familyWizard.step3Intro}</p>

              <ToggleRow
                label={t.familyWizard.createSharedAccountsLabel}
                hint={t.familyWizard.createSharedAccountsHint}
                checked={createSharedAccounts}
                onChange={setCreateSharedAccounts}
              />

              {/* Bucket Preset Selector */}
              <div className="space-y-2">
                <p className="text-xs font-semibold text-[#111317]">
                  {t.familyWizard.bucketPresetTitle}
                </p>
                <div className="grid gap-2 sm:grid-cols-3">
                  {(
                    [
                      {
                        id: '50_20_22_8',
                        title: t.familyWizard.preset5020228Title,
                        desc: t.familyWizard.preset5020228Desc,
                      },
                      {
                        id: 'custom',
                        title: t.familyWizard.presetCustomTitle,
                        desc: t.familyWizard.presetCustomDesc,
                      },
                      {
                        id: 'none',
                        title: t.familyWizard.presetNoneTitle,
                        desc: t.familyWizard.presetNoneDesc,
                      },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setBucketPreset(opt.id)}
                      className={`rounded-xl border p-3 text-left transition-all ${
                        bucketPreset === opt.id
                          ? 'border-[#FF5500] bg-[#FFF0E6]/60'
                          : 'border-[#E2E8F0] bg-[#F9FAFC] hover:bg-white'
                      }`}
                    >
                      <p className="text-xs font-semibold text-[#111317]">{opt.title}</p>
                      <p className="mt-0.5 text-[11px] leading-snug text-[#64748B]">
                        {opt.desc}
                      </p>
                    </button>
                  ))}
                </div>

                {bucketPreset === 'custom' ? (
                  <div className="qg-well space-y-2.5 rounded-xl p-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span
                        className={`font-num text-xs font-semibold ${
                          customBucketsBpsSum === BASIS_POINTS_TOTAL
                            ? 'text-[#D9480F]'
                            : 'text-[#DC2626]'
                        }`}
                      >
                        {t.familyWizard.customBucketsTotalLabel(
                          formatPercentFromBps(customBucketsBpsSum),
                        )}
                      </span>
                      {customBuckets.length < 20 ? (
                        <button
                          type="button"
                          onClick={() =>
                            setCustomBuckets((prev) => [
                              ...prev,
                              {
                                id: `cb-${Date.now()}-${prev.length}`,
                                name: '',
                                percentText: '0',
                              },
                            ])
                          }
                          className="rounded-lg border border-[#FFD8BF] bg-white px-2.5 py-1 text-[11px] font-semibold text-[#D9480F] hover:bg-[#FFF0E6]"
                        >
                          {t.familyWizard.addCustomBucketCta}
                        </button>
                      ) : null}
                    </div>

                    <div className="space-y-2">
                      {customBuckets.map((row) => (
                        <div key={row.id} className="flex items-center gap-2">
                          <input
                            type="text"
                            value={row.name}
                            onChange={(e) =>
                              setCustomBuckets((prev) =>
                                prev.map((b) =>
                                  b.id === row.id ? { ...b, name: e.target.value } : b,
                                ),
                              )
                            }
                            placeholder={t.familyWizard.customBucketNamePlaceholder}
                            className="qg-input flex-1 rounded-lg px-2.5 py-1.5 text-xs"
                          />
                          <div className="flex items-center gap-1">
                            <input
                              type="text"
                              inputMode="decimal"
                              value={row.percentText}
                              onChange={(e) =>
                                setCustomBuckets((prev) =>
                                  prev.map((b) =>
                                    b.id === row.id
                                      ? { ...b, percentText: e.target.value }
                                      : b,
                                  ),
                                )
                              }
                              className="qg-input font-num w-20 rounded-lg px-2 py-1.5 text-right text-xs"
                            />
                            <span className="text-xs font-medium text-[#64748B]">%</span>
                          </div>
                          {customBuckets.length > 1 ? (
                            <button
                              type="button"
                              onClick={() =>
                                setCustomBuckets((prev) =>
                                  prev.filter((b) => b.id !== row.id),
                                )
                              }
                              className="rounded-lg p-1 text-[#64748B] hover:bg-[#FEF2F2] hover:text-[#DC2626]"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>

              {/* Optional First Family Goal */}
              <div className="rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] p-3.5">
                <label className="flex cursor-pointer items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-[#111317]">
                    {t.familyWizard.includeInitialGoalLabel}
                  </span>
                  <input
                    type="checkbox"
                    checked={includeGoal}
                    onChange={(e) => setIncludeGoal(e.target.checked)}
                    className="h-4 w-4 rounded accent-[#FF5500]"
                  />
                </label>

                {includeGoal ? (
                  <div className="mt-3 grid gap-3 border-t border-[#E2E8F0] pt-3 sm:grid-cols-2">
                    <div className="sm:col-span-2">
                      <label
                        htmlFor="wiz-goal-name"
                        className="mb-1 block text-[11px] font-medium text-[#64748B]"
                      >
                        {t.familyWizard.goalNameLabel}
                      </label>
                      <input
                        id="wiz-goal-name"
                        type="text"
                        value={goalName}
                        onChange={(e) => setGoalName(e.target.value)}
                        placeholder={t.familyWizard.goalNamePlaceholder}
                        className="qg-input w-full rounded-lg px-2.5 py-1.5 text-xs"
                      />
                    </div>
                    <MoneyInput
                      id="wiz-goal-target"
                      label={t.familyWizard.goalTargetLabel}
                      valueCents={goalTargetCents}
                      onChangeCents={setGoalTargetCents}
                      currency={currency}
                      masked={isPrivacyMasked}
                    />
                    <MoneyInput
                      id="wiz-goal-monthly"
                      label={t.familyWizard.goalMonthlyLabel}
                      valueCents={goalMonthlyCents}
                      onChangeCents={setGoalMonthlyCents}
                      currency={currency}
                      masked={isPrivacyMasked}
                    />
                    <div className="sm:col-span-2">
                      <label
                        htmlFor="wiz-goal-date"
                        className="mb-1 block text-[11px] font-medium text-[#64748B]"
                      >
                        {t.familyWizard.goalDateLabel}
                      </label>
                      <input
                        id="wiz-goal-date"
                        type="date"
                        value={goalTargetDate}
                        onChange={(e) => setGoalTargetDate(e.target.value)}
                        className="qg-input font-num w-full rounded-lg px-2.5 py-1.5 text-xs"
                      />
                    </div>
                  </div>
                ) : null}
              </div>

              {/* Optional First Strategic Plan Note */}
              <div className="rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] p-3.5">
                <label className="flex cursor-pointer items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-[#111317]">
                    {t.familyWizard.includeInitialPlanLabel}
                  </span>
                  <input
                    type="checkbox"
                    checked={includePlan}
                    onChange={(e) => setIncludePlan(e.target.checked)}
                    className="h-4 w-4 rounded accent-[#FF5500]"
                  />
                </label>

                {includePlan ? (
                  <div className="mt-3 space-y-2.5 border-t border-[#E2E8F0] pt-3">
                    <div className="grid gap-2.5 sm:grid-cols-3">
                      <div>
                        <label
                          htmlFor="wiz-plan-horizon"
                          className="mb-1 block text-[11px] font-medium text-[#64748B]"
                        >
                          {t.familyWizard.planHorizonLabel}
                        </label>
                        <select
                          id="wiz-plan-horizon"
                          value={planHorizon}
                          onChange={(e) => setPlanHorizon(e.target.value as NoteHorizon)}
                          className="qg-input w-full rounded-lg px-2.5 py-1.5 text-xs"
                        >
                          <option value="1y">{t.enums.noteHorizon['1y']}</option>
                          <option value="5y">{t.enums.noteHorizon['5y']}</option>
                          <option value="10y">{t.enums.noteHorizon['10y']}</option>
                        </select>
                      </div>
                      <div className="sm:col-span-2">
                        <label
                          htmlFor="wiz-plan-title"
                          className="mb-1 block text-[11px] font-medium text-[#64748B]"
                        >
                          {t.familyWizard.planTitleLabel}
                        </label>
                        <input
                          id="wiz-plan-title"
                          type="text"
                          maxLength={140}
                          value={planTitle}
                          onChange={(e) => setPlanTitle(e.target.value)}
                          placeholder={t.familyWizard.planTitlePlaceholder}
                          className="qg-input w-full rounded-lg px-2.5 py-1.5 text-xs"
                        />
                      </div>
                    </div>
                    <div>
                      <label
                        htmlFor="wiz-plan-content"
                        className="mb-1 block text-[11px] font-medium text-[#64748B]"
                      >
                        {t.familyWizard.planContentLabel}
                      </label>
                      <textarea
                        id="wiz-plan-content"
                        rows={3}
                        maxLength={4000}
                        value={planContent}
                        onChange={(e) => setPlanContent(e.target.value)}
                        placeholder={t.familyWizard.planContentPlaceholder}
                        className="qg-input w-full rounded-lg px-2.5 py-2 text-xs"
                      />
                    </div>
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}

          {/* STEP 4: REVIEW & CONFIRM */}
          {step === 4 ? (
            <div className="space-y-3.5">
              <p className="text-xs text-[#64748B]">{t.familyWizard.step4Intro}</p>

              <div className="qg-well space-y-2 rounded-xl p-4 text-xs">
                <div className="flex items-center gap-1.5 font-semibold text-[#111317]">
                  <Users className="h-3.5 w-3.5 text-[#FF5500]" />
                  <span>{t.familyWizard.reviewIdentity}</span>
                </div>
                <p className="text-[#475569]">
                  <strong className="text-[#111317]">{familyName.trim()}</strong> · {currency} ·{' '}
                  {t.familyWizard.reviewInvitesCount(invites.length)}
                </p>
                <p className="text-[11px] text-[#64748B]">
                  {t.familyWizard.membersCanEditPlansLabel}:{' '}
                  <strong className="text-[#111317]">
                    {membersCanEditPlans
                      ? t.familyWizard.reviewEnabled
                      : t.familyWizard.reviewPrivateOnly}
                  </strong>
                </p>
              </div>

              <div className="qg-well space-y-2 rounded-xl p-4 text-xs">
                <p className="font-semibold text-[#111317]">{t.familyWizard.reviewSharing}</p>
                <div className="flex flex-wrap gap-1.5">
                  <Badge tone={shareAccounts ? 'orange' : 'neutral'}>
                    {t.familyWizard.shareAccountsLabel}:{' '}
                    {shareAccounts
                      ? t.familyWizard.reviewEnabled
                      : t.familyWizard.reviewPrivateOnly}
                  </Badge>
                  <Badge tone={shareGoals ? 'orange' : 'neutral'}>
                    {t.familyWizard.shareGoalsLabel}:{' '}
                    {shareGoals
                      ? t.familyWizard.reviewEnabled
                      : t.familyWizard.reviewPrivateOnly}
                  </Badge>
                  <Badge tone={shareNotes ? 'orange' : 'neutral'}>
                    {t.familyWizard.shareNotesLabel}:{' '}
                    {shareNotes
                      ? t.familyWizard.reviewEnabled
                      : t.familyWizard.reviewPrivateOnly}
                  </Badge>
                  <Badge tone={shareCards ? 'orange' : 'neutral'}>
                    {t.familyWizard.shareCardsLabel}:{' '}
                    {shareCards
                      ? t.familyWizard.reviewEnabled
                      : t.familyWizard.reviewPrivateOnly}
                  </Badge>
                </div>
              </div>

              <div className="qg-well space-y-2 rounded-xl p-4 text-xs">
                <div className="flex items-center gap-1.5 font-semibold text-[#111317]">
                  <Sparkles className="h-3.5 w-3.5 text-[#FF5500]" />
                  <span>{t.familyWizard.reviewStarter}</span>
                </div>
                <ul className="space-y-1 text-[11px] text-[#475569]">
                  <li>
                    • {t.familyWizard.createSharedAccountsLabel}:{' '}
                    <strong className="text-[#111317]">
                      {createSharedAccounts
                        ? t.familyWizard.reviewEnabled
                        : t.familyWizard.presetNoneTitle}
                    </strong>
                  </li>
                  <li>
                    • {t.familyWizard.bucketPresetTitle}:{' '}
                    <strong className="text-[#111317]">
                      {bucketPreset === '50_20_22_8'
                        ? t.familyWizard.preset5020228Title
                        : bucketPreset === 'custom'
                          ? `${t.familyWizard.presetCustomTitle} (${customBuckets.length})`
                          : t.familyWizard.presetNoneTitle}
                    </strong>
                  </li>
                  {includeGoal ? (
                    <li>
                      • {goalName.trim()}:{' '}
                      <MoneyAmount
                        cents={goalTargetCents}
                        currency={currency}
                        className="font-semibold text-[#111317]"
                      />
                    </li>
                  ) : null}
                  {includePlan ? (
                    <li>
                      • {t.enums.noteHorizon[planHorizon]}:{' '}
                      <strong className="text-[#111317]">{planTitle.trim()}</strong>
                    </li>
                  ) : null}
                </ul>
              </div>
            </div>
          ) : null}

          {/* Wizard Navigation Footer */}
          <div className="flex items-center justify-between gap-2 border-t border-[#E2E8F0] pt-4">
            {step > 1 ? (
              <button
                type="button"
                disabled={submitting}
                onClick={() => {
                  setErrorMsg(null);
                  setStep((prev) => (prev > 1 ? ((prev - 1) as 1 | 2 | 3 | 4) : prev));
                }}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[#E2E8F0] bg-white px-3.5 py-2 text-xs font-medium text-[#475569] hover:bg-[#F9FAFC] disabled:opacity-50"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>{t.familyWizard.backCta}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={onClose}
                className="rounded-xl border border-[#E2E8F0] bg-white px-3.5 py-2 text-xs font-medium text-[#475569] hover:bg-[#F9FAFC]"
              >
                {t.common.cancel}
              </button>
            )}

            {step < 4 ? (
              <button
                type="button"
                onClick={handleNext}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white hover:bg-[#E64D00]"
              >
                <span>{t.familyWizard.nextCta}</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            ) : (
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleSubmitWizard()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white hover:bg-[#E64D00] disabled:opacity-60"
              >
                <span>
                  {submitting
                    ? t.familyWizard.creatingCta
                    : t.familyWizard.confirmCreateCta}
                </span>
              </button>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}

function ToggleRow({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] px-3.5 py-3">
      <div className="min-w-0">
        <p className="text-xs font-semibold text-[#111317]">{label}</p>
        <p className="mt-0.5 text-[11px] text-[#64748B]">{hint}</p>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        onClick={() => onChange(!checked)}
        className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-[#FF5500]/30 ${
          checked ? 'bg-[#FF5500]' : 'bg-[#CBD5E1]'
        }`}
      >
        <span
          className={`inline-block h-4 w-4 transform rounded-full bg-white shadow-xs transition-transform ${
            checked ? 'translate-x-6' : 'translate-x-1'
          }`}
        />
      </button>
    </div>
  );
}
