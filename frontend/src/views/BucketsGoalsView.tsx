import {
  AlertTriangle,
  ArrowRightLeft,
  CalendarClock,
  CheckCircle2,
  Landmark,
  Pencil,
  PieChart,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Target,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';
import type {
  Account,
  AccountBalanceResponse,
  AllocationBucketItem,
  ListBucketsResponse,
  ListGoalsResponse,
  SavingsGoalItem,
  Visibility,
} from '../api/types';
import {
  Badge,
  BucketCategoryBadge,
  GoalProjectionBadge,
  VisibilityBadge,
} from '../components/Badge';
import { MoneyAmount } from '../components/MoneyAmount';
import { useAuth } from '../context/AuthContext';
import { useI18n } from '../i18n/I18nContext';
import { BASIS_POINTS_TOTAL } from '../lib/money';
import { EditBucketsModal } from './buckets/EditBucketsModal';
import { GoalModal } from './buckets/GoalModal';
import { SplitIncomeModal } from './buckets/SplitIncomeModal';

// Pure zero-green warm orange + architectural graphite ramp
const BUCKET_SWATCHES = [
  'bg-[#FF5500]',
  'bg-[#FF8533]',
  'bg-[#111317]',
  'bg-[#D9480F]',
  'bg-[#64748B]',
  'bg-[#FDBA74]',
  'bg-[#334155]',
  'bg-[#FB923C]',
] as const;

type ScopeFilter = 'AUTO' | Visibility;

export function BucketsGoalsView() {
  const { activeWorkspace, canWrite } = useAuth();
  const { t, formatDate, formatMonthLabel, formatPercentFromBps, formatApiError } = useI18n();

  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>('AUTO');
  const [bucketsData, setBucketsData] = useState<ListBucketsResponse | null>(null);
  const [goalsData, setGoalsData] = useState<ListGoalsResponse | null>(null);
  const [assetAccounts, setAssetAccounts] = useState<Account[]>([]);
  const [assetBalances, setAssetBalances] = useState<Record<string, AccountBalanceResponse>>({});

  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [showEditBucketsModal, setShowEditBucketsModal] = useState(false);
  const [showSplitModal, setShowSplitModal] = useState(false);
  const [showGoalModal, setShowGoalModal] = useState(false);
  const [editingGoal, setEditingGoal] = useState<SavingsGoalItem | null>(null);
  const [confirmDeleteGoalId, setConfirmDeleteGoalId] = useState<string | null>(null);
  const [deletingGoalId, setDeletingGoalId] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    if (!activeWorkspace) {
      return;
    }
    setLoading(true);
    setErrorMsg(null);
    try {
      const [bucketsRes, goalsRes, accountsRes] = await Promise.all([
        api.listBuckets({
          workspace_id: activeWorkspace.id,
          visibility: scopeFilter === 'AUTO' ? undefined : scopeFilter,
        }),
        api.listGoals({ workspace_id: activeWorkspace.id }),
        api.listAccounts({ workspace_id: activeWorkspace.id, type: 'ASSET' }),
      ]);

      setBucketsData(bucketsRes);
      setGoalsData(goalsRes);
      const activeAssets = accountsRes.accounts.filter((a) => !a.is_archived);
      setAssetAccounts(activeAssets);

      const balancePairs = await Promise.all(
        activeAssets.map(async (acct) => {
          const bal = await api.getAccountBalance(acct.id);
          return [acct.id, bal] as const;
        }),
      );
      setAssetBalances(Object.fromEntries(balancePairs));
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setLoading(false);
    }
  }, [activeWorkspace, scopeFilter, formatApiError]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const bucketNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const b of bucketsData?.buckets ?? []) {
      map.set(b.id, b.name);
    }
    return map;
  }, [bucketsData]);

  const handleConfirmDeleteGoal = async (goalId: string) => {
    setErrorMsg(null);
    setDeletingGoalId(goalId);
    try {
      await api.deleteGoal(goalId);
      setConfirmDeleteGoalId(null);
      await loadData();
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setDeletingGoalId(null);
    }
  };

  if (!activeWorkspace) {
    return null;
  }

  const buckets = bucketsData?.buckets ?? [];
  const bucketsSummary = bucketsData?.summary ?? {
    total_allocated_assets_cents: 0,
    target_bps_total: 0,
    is_configured: false,
    max_abs_drift_bps: 0,
  };
  const resolvedBucketVisibility: Visibility =
    bucketsData?.visibility ?? (scopeFilter === 'AUTO' ? 'PRIVATE' : scopeFilter);
  const bucketsCurrency = bucketsData?.currency ?? activeWorkspace.default_currency;

  const goals = goalsData?.goals ?? [];
  const goalsSummary = goalsData?.summary ?? {
    total_target_cents: 0,
    total_current_cents: 0,
    total_remaining_cents: 0,
    completed_count: 0,
    active_count: 0,
  };

  const maxDriftTone =
    bucketsSummary.max_abs_drift_bps <= 300
      ? 'orange'
      : bucketsSummary.max_abs_drift_bps <= 1000
        ? 'amber'
        : 'danger';

  const hasPositiveActualAssets = bucketsSummary.total_allocated_assets_cents > 0;

  return (
    <div className="space-y-8">
      {/* Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="font-display text-2xl font-bold tracking-tight text-[#111317]">
            {t.buckets.title}
          </h1>
          <p className="mt-0.5 text-xs text-[#64748B]">{t.buckets.subtitle}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label={t.buckets.scopeAria}
            className="inline-flex rounded-xl border border-[#E2E8F0] bg-[#F1F5F9] p-0.5 text-xs"
          >
            {(['AUTO', 'PRIVATE', 'SHARED'] as const).map((scope) => (
              <button
                key={scope}
                type="button"
                onClick={() => setScopeFilter(scope)}
                className={`rounded-lg px-2.5 py-1 font-medium transition-colors ${
                  scopeFilter === scope
                    ? 'bg-white text-[#111317] shadow-xs'
                    : 'text-[#64748B] hover:text-[#111317]'
                }`}
              >
                {scope === 'AUTO' ? t.buckets.scopeAuto : t.enums.visibility[scope]}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => void loadData()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[#E2E8F0] bg-white px-3 py-2 text-xs font-medium text-[#475569] hover:bg-[#F9FAFC] hover:text-[#111317] disabled:opacity-60"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin text-[#FF5500]' : ''}`} />
            <span>{t.common.refresh}</span>
          </button>
        </div>
      </div>

      {errorMsg ? (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-red-200 bg-[#FEF2F2] px-4 py-3 text-xs text-[#DC2626]"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      ) : null}

      {/* SECTION A — ALLOCATION STRATEGY & DRIFT DASHBOARD */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#FFF0E6] text-[#FF5500]">
              <PieChart className="h-4 w-4" />
            </div>
            <div>
              <h2 className="font-display text-sm font-semibold text-[#111317]">
                {t.buckets.strategyTitle}
              </h2>
              <p className="text-xs text-[#64748B]">{t.buckets.strategySubtitle}</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!canWrite}
              onClick={() => setShowEditBucketsModal(true)}
              title={canWrite ? t.buckets.editRulesCta : t.common.readOnlyHint}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[#FFD8BF] bg-white px-3.5 py-2 text-xs font-semibold text-[#D9480F] transition-colors hover:bg-[#FFF0E6] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              <span>{t.buckets.editRulesCta}</span>
            </button>

            <button
              type="button"
              disabled={!canWrite || !bucketsSummary.is_configured}
              onClick={() => setShowSplitModal(true)}
              title={!canWrite ? t.common.readOnlyHint : t.buckets.splitIncomeCta}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-3.5 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#E64D00] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <ArrowRightLeft className="h-3.5 w-3.5" />
              <span>{t.buckets.splitIncomeCta}</span>
            </button>
          </div>
        </div>

        {loading && !bucketsData ? (
          <div className="qg-card flex h-44 items-center justify-center rounded-2xl text-xs text-[#64748B]">
            {t.buckets.loadingBuckets}
          </div>
        ) : !bucketsSummary.is_configured ? (
          <div className="qg-card flex flex-col items-center justify-center rounded-2xl px-6 py-12 text-center">
            <div className="mb-3 rounded-2xl bg-[#FFF0E6] p-3 text-[#FF5500]">
              <PieChart className="h-6 w-6" />
            </div>
            <h3 className="font-display text-sm font-semibold text-[#111317]">
              {t.buckets.emptyTitle}
            </h3>
            <p className="mt-1 max-w-md text-xs text-[#64748B]">{t.buckets.emptyBody}</p>
            {canWrite ? (
              <button
                type="button"
                onClick={() => setShowEditBucketsModal(true)}
                className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white hover:bg-[#E64D00]"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{t.buckets.configureCta}</span>
              </button>
            ) : null}
          </div>
        ) : (
          <div className="space-y-4">
            {/* Summary Strip & Stacked Comparison Bar */}
            <div className="qg-card space-y-5 rounded-2xl p-5">
              <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#E2E8F0] pb-4">
                <div className="flex flex-wrap items-center gap-6">
                  <div>
                    <span className="text-xs font-medium text-[#64748B]">
                      {t.buckets.totalAllocated}
                    </span>
                    <div className="font-display mt-1 text-2xl font-bold text-[#111317]">
                      <MoneyAmount
                        cents={bucketsSummary.total_allocated_assets_cents}
                        currency={bucketsCurrency}
                      />
                    </div>
                  </div>
                  <div className="hidden h-9 w-px bg-[#E2E8F0] sm:block" />
                  <div>
                    <span className="text-xs font-medium text-[#64748B]">
                      {t.buckets.activeScope}
                    </span>
                    <div className="mt-1.5 flex items-center gap-1.5">
                      <VisibilityBadge visibility={resolvedBucketVisibility} />
                      <Badge tone="orange">
                        <CheckCircle2 className="h-3 w-3" />
                        {formatPercentFromBps(bucketsSummary.target_bps_total)}
                      </Badge>
                    </div>
                  </div>
                </div>

                <div className="text-right">
                  <span className="text-xs font-medium text-[#64748B]">{t.buckets.maxDrift}</span>
                  <div className="mt-1">
                    <Badge tone={maxDriftTone} className="font-num px-2.5 py-1 text-xs font-semibold">
                      {bucketsSummary.max_abs_drift_bps === 0
                        ? t.buckets.onTargetZero
                        : `±${formatPercentFromBps(bucketsSummary.max_abs_drift_bps)}`}
                    </Badge>
                  </div>
                </div>
              </div>

              {/* Stacked Target vs Actual Horizontal Bars */}
              <div className="space-y-3">
                <div>
                  <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-[#111317]">
                      {t.buckets.targetStrategyLabel}
                    </span>
                    <span className="font-num text-[11px] text-[#64748B]">
                      {buckets
                        .map((b) => formatPercentFromBps(b.target_bps, { trimTrailingZeros: true }))
                        .join(' / ')}
                    </span>
                  </div>
                  <div className="flex h-3.5 w-full overflow-hidden rounded-full bg-[#F1F5F9]">
                    {buckets.map((bucket, idx) => {
                      const swatch = BUCKET_SWATCHES[idx % BUCKET_SWATCHES.length];
                      const widthPct = (bucket.target_bps / BASIS_POINTS_TOTAL) * 100;
                      if (widthPct <= 0) return null;
                      return (
                        <div
                          key={`target-${bucket.id}`}
                          className={`${swatch} h-full border-r border-white/80 transition-all last:border-r-0`}
                          style={{ width: `${widthPct}%` }}
                          title={`${bucket.name}: ${formatPercentFromBps(bucket.target_bps)}`}
                        />
                      );
                    })}
                  </div>
                </div>

                <div>
                  <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-[#111317]">
                      {t.buckets.actualPortfolioLabel}
                    </span>
                    <span className="font-num text-[11px] text-[#64748B]">
                      {hasPositiveActualAssets
                        ? buckets
                            .map((b) =>
                              formatPercentFromBps(b.actual_bps, { trimTrailingZeros: true }),
                            )
                            .join(' / ')
                        : t.buckets.noPositiveBalances}
                    </span>
                  </div>
                  <div className="flex h-3.5 w-full overflow-hidden rounded-full bg-[#F1F5F9]">
                    {hasPositiveActualAssets ? (
                      buckets.map((bucket, idx) => {
                        const swatch = BUCKET_SWATCHES[idx % BUCKET_SWATCHES.length];
                        const widthPct = (bucket.actual_bps / BASIS_POINTS_TOTAL) * 100;
                        if (widthPct <= 0) return null;
                        return (
                          <div
                            key={`actual-${bucket.id}`}
                            className={`${swatch} h-full border-r border-white/80 opacity-85 transition-all last:border-r-0`}
                            style={{ width: `${widthPct}%` }}
                            title={`${bucket.name}: ${formatPercentFromBps(bucket.actual_bps)}`}
                          />
                        );
                      })
                    ) : (
                      <div className="h-full w-full bg-[#E2E8F0]" />
                    )}
                  </div>
                </div>

                {/* Legend */}
                <div className="flex flex-wrap gap-x-4 gap-y-1.5 pt-1 text-[11px] text-[#64748B]">
                  {buckets.map((bucket, idx) => {
                    const swatch = BUCKET_SWATCHES[idx % BUCKET_SWATCHES.length];
                    return (
                      <span key={`legend-${bucket.id}`} className="inline-flex items-center gap-1.5">
                        <span className={`h-2.5 w-2.5 rounded-xs ${swatch}`} />
                        <span className="font-medium text-[#111317]">{bucket.name}</span>
                        <span className="font-num text-[#64748B]">
                          ({formatPercentFromBps(bucket.target_bps, { trimTrailingZeros: true })})
                        </span>
                      </span>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Per-Bucket Cards Grid */}
            <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
              {buckets.map((bucket, idx) => {
                const swatch = BUCKET_SWATCHES[idx % BUCKET_SWATCHES.length];
                return (
                  <BucketCard
                    key={bucket.id}
                    bucket={bucket}
                    currency={bucketsCurrency}
                    swatchClass={swatch ?? 'bg-[#FF5500]'}
                  />
                );
              })}
            </div>
          </div>
        )}
      </section>

      {/* SECTION B — SAVINGS GOALS & ETA TRACKER */}
      <section className="space-y-4 border-t border-[#E2E8F0] pt-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#FFF0E6] text-[#FF5500]">
              <Target className="h-4 w-4" />
            </div>
            <div>
              <h2 className="font-display text-sm font-semibold text-[#111317]">
                {t.goals.title}
              </h2>
              <p className="text-xs text-[#64748B]">{t.goals.subtitle}</p>
            </div>
          </div>

          <button
            type="button"
            disabled={!canWrite}
            onClick={() => {
              setEditingGoal(null);
              setShowGoalModal(true);
            }}
            title={canWrite ? t.goals.newGoalCta : t.common.readOnlyHint}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-3.5 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#E64D00] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{t.goals.newGoalCta.replace(/^\+\s*/, '')}</span>
          </button>
        </div>

        {/* Goals Aggregate Summary */}
        {goals.length > 0 ? (
          <div className="grid gap-3 sm:grid-cols-4">
            <div className="qg-card rounded-xl p-4">
              <span className="text-xs font-medium text-[#64748B]">{t.goals.totalSaved}</span>
              <div className="font-display mt-1 text-lg font-bold text-[#D9480F]">
                <MoneyAmount
                  cents={goalsSummary.total_current_cents}
                  currency={activeWorkspace.default_currency}
                />
              </div>
            </div>
            <div className="qg-card rounded-xl p-4">
              <span className="text-xs font-medium text-[#64748B]">{t.goals.totalTarget}</span>
              <div className="font-display mt-1 text-lg font-bold text-[#111317]">
                <MoneyAmount
                  cents={goalsSummary.total_target_cents}
                  currency={activeWorkspace.default_currency}
                />
              </div>
            </div>
            <div className="qg-card rounded-xl p-4">
              <span className="text-xs font-medium text-[#64748B]">{t.goals.remaining}</span>
              <div className="font-display mt-1 text-lg font-bold text-[#111317]">
                <MoneyAmount
                  cents={goalsSummary.total_remaining_cents}
                  currency={activeWorkspace.default_currency}
                />
              </div>
            </div>
            <div className="qg-card rounded-xl p-4">
              <span className="text-xs font-medium text-[#64748B]">{t.goals.milestones}</span>
              <div className="font-num mt-1.5 text-sm font-semibold text-[#111317]">
                {t.goals.completedOfActive(
                  goalsSummary.completed_count,
                  goalsSummary.active_count,
                )}
              </div>
            </div>
          </div>
        ) : null}

        {loading && !goalsData ? (
          <div className="qg-card flex h-40 items-center justify-center rounded-2xl text-xs text-[#64748B]">
            {t.goals.loadingGoals}
          </div>
        ) : goals.length === 0 ? (
          <div className="qg-card flex flex-col items-center justify-center rounded-2xl px-6 py-12 text-center">
            <div className="mb-3 rounded-2xl bg-[#FFF0E6] p-3 text-[#FF5500]">
              <Target className="h-6 w-6" />
            </div>
            <h3 className="font-display text-sm font-semibold text-[#111317]">
              {t.goals.emptyTitle}
            </h3>
            <p className="mt-1 max-w-md text-xs text-[#64748B]">{t.goals.emptyBody}</p>
            {canWrite ? (
              <button
                type="button"
                onClick={() => {
                  setEditingGoal(null);
                  setShowGoalModal(true);
                }}
                className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white hover:bg-[#E64D00]"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{t.goals.newGoalCta.replace(/^\+\s*/, '')}</span>
              </button>
            ) : null}
          </div>
        ) : (
          <div className="grid gap-4 lg:grid-cols-2">
            {goals.map((goal) => {
              const progressPct = Math.min(100, goal.progress_bps / 100);
              const linkedBucketName = goal.allocation_bucket_id
                ? bucketNameById.get(goal.allocation_bucket_id)
                : null;
              const isConfirmingDelete = confirmDeleteGoalId === goal.id;

              const barColor =
                goal.projection_status === 'COMPLETED'
                  ? 'bg-[#D9480F]'
                  : goal.projection_status === 'BEHIND'
                    ? 'bg-[#FF8533]'
                    : goal.projection_status === 'NO_CONTRIBUTION'
                      ? 'bg-[#94A3B8]'
                      : 'bg-[#FF5500]';

              return (
                <article
                  key={goal.id}
                  className="qg-card flex flex-col justify-between rounded-2xl p-5"
                >
                  <div>
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <h3 className="truncate text-sm font-semibold text-[#111317]">
                            {goal.name}
                          </h3>
                          {goal.status === 'PAUSED' ? (
                            <Badge tone="neutral">{t.enums.goalStatusPaused}</Badge>
                          ) : null}
                        </div>
                        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                          <GoalProjectionBadge status={goal.projection_status} />
                          <VisibilityBadge visibility={goal.visibility} />
                          {goal.linked_account_name ? (
                            <Badge tone="neutral">
                              <Landmark className="h-3 w-3 text-[#FF5500]" />
                              {goal.linked_account_name}
                            </Badge>
                          ) : (
                            <Badge tone="neutral">{t.goals.manualTrackingBadge}</Badge>
                          )}
                          {linkedBucketName ? (
                            <Badge tone="warm">{linkedBucketName}</Badge>
                          ) : null}
                        </div>
                      </div>

                      {canWrite ? (
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingGoal(goal);
                              setShowGoalModal(true);
                            }}
                            aria-label={t.goals.editAria(goal.name)}
                            className="rounded-lg p-1.5 text-[#64748B] transition-colors hover:bg-[#F1F5F9] hover:text-[#111317]"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setConfirmDeleteGoalId(isConfirmingDelete ? null : goal.id)
                            }
                            aria-label={t.goals.archiveAria(goal.name)}
                            className="rounded-lg p-1.5 text-[#64748B] transition-colors hover:bg-[#FEF2F2] hover:text-[#DC2626]"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ) : null}
                    </div>

                    {/* Progress Bar & Amounts */}
                    <div className="mt-4 space-y-1.5">
                      <div className="flex items-baseline justify-between text-xs">
                        <span className="font-semibold text-[#111317]">
                          <MoneyAmount cents={goal.current_cents} currency={goal.currency} />
                          <span className="mx-1 font-normal text-[#94A3B8]">/</span>
                          <MoneyAmount
                            cents={goal.target_cents}
                            currency={goal.currency}
                            className="font-normal text-[#64748B]"
                          />
                        </span>
                        <span className="font-num font-semibold text-[#D9480F]">
                          {formatPercentFromBps(goal.progress_bps)}
                        </span>
                      </div>
                      <div className="h-2 w-full overflow-hidden rounded-full bg-[#F1F5F9]">
                        <div
                          className={`h-full rounded-full transition-all ${barColor}`}
                          style={{ width: `${progressPct}%` }}
                        />
                      </div>
                    </div>

                    {/* ETA & Contribution Grid */}
                    <div className="qg-well mt-4 grid grid-cols-2 gap-3 rounded-xl p-3 text-xs sm:grid-cols-4">
                      <div>
                        <span className="text-[10px] font-medium text-[#64748B]">
                          {t.goals.remaining}
                        </span>
                        <div className="mt-0.5 font-semibold text-[#111317]">
                          <MoneyAmount cents={goal.remaining_cents} currency={goal.currency} />
                        </div>
                      </div>

                      <div>
                        <span className="text-[10px] font-medium text-[#64748B]">
                          {t.goals.monthlyPaceLabel}
                        </span>
                        <div className="mt-0.5 font-medium text-[#111317]">
                          <MoneyAmount
                            cents={goal.monthly_contribution_cents}
                            currency={goal.currency}
                          />
                        </div>
                      </div>

                      <div>
                        <span className="text-[10px] font-medium text-[#64748B]">
                          {t.goals.requiredMonthlyLabel}
                        </span>
                        <div className="mt-0.5 font-medium text-[#D9480F]">
                          {goal.required_monthly_cents !== null ? (
                            <MoneyAmount
                              cents={goal.required_monthly_cents}
                              currency={goal.currency}
                            />
                          ) : (
                            <span className="text-[#94A3B8]">—</span>
                          )}
                        </div>
                      </div>

                      <div>
                        <span className="text-[10px] font-medium text-[#64748B]">
                          {t.goals.estEtaLabel}
                        </span>
                        <div className="font-num mt-0.5 font-semibold text-[#111317]">
                          {goal.estimated_completion_month
                            ? formatMonthLabel(goal.estimated_completion_month)
                            : '—'}
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Footer: Target Date or Archive Confirmation */}
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[#F1F5F9] pt-3 text-[11px]">
                    {isConfirmingDelete ? (
                      <div className="flex w-full items-center justify-between gap-2 rounded-xl border border-red-200 bg-[#FEF2F2] px-3 py-2 text-xs text-[#DC2626]">
                        <span className="font-medium">{t.goals.archivePrompt}</span>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteGoalId(null)}
                            className="rounded-lg border border-[#E2E8F0] bg-white px-2.5 py-1 text-[11px] font-medium text-[#475569] hover:bg-[#F9FAFC]"
                          >
                            {t.common.cancel}
                          </button>
                          <button
                            type="button"
                            disabled={deletingGoalId === goal.id}
                            onClick={() => void handleConfirmDeleteGoal(goal.id)}
                            className="rounded-lg bg-[#DC2626] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-red-700 disabled:opacity-50"
                          >
                            {deletingGoalId === goal.id
                              ? t.goals.archivingCta
                              : t.goals.confirmArchiveCta}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <span className="inline-flex items-center gap-1.5 text-[#64748B]">
                          <CalendarClock className="h-3.5 w-3.5 text-[#94A3B8]" />
                          {goal.target_date ? (
                            <>
                              {t.goals.targetDatePrefix}{' '}
                              <span className="font-num font-medium text-[#111317]">
                                {formatDate(goal.target_date)}
                              </span>
                            </>
                          ) : (
                            t.goals.noTargetDate
                          )}
                        </span>
                        {goal.months_to_completion !== null ? (
                          <span className="font-num text-[#64748B]">
                            {goal.months_to_completion === 0
                              ? t.goals.goalAchieved
                              : t.goals.monthsToTarget(goal.months_to_completion)}
                          </span>
                        ) : null}
                      </>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* Modals */}
      <EditBucketsModal
        isOpen={showEditBucketsModal}
        onClose={() => setShowEditBucketsModal(false)}
        workspaceId={activeWorkspace.id}
        defaultCurrency={activeWorkspace.default_currency}
        initialCurrency={bucketsCurrency}
        initialVisibility={resolvedBucketVisibility}
        existingBuckets={buckets}
        assetAccounts={assetAccounts}
        onSaved={(savedVis) => {
          if (scopeFilter !== 'AUTO' && scopeFilter !== savedVis) {
            setScopeFilter(savedVis);
          } else {
            void loadData();
          }
        }}
      />

      <SplitIncomeModal
        isOpen={showSplitModal}
        onClose={() => setShowSplitModal(false)}
        workspaceId={activeWorkspace.id}
        currency={bucketsCurrency}
        visibility={resolvedBucketVisibility}
        assetAccounts={assetAccounts}
        assetBalances={assetBalances}
        onApplied={() => void loadData()}
      />

      <GoalModal
        isOpen={showGoalModal}
        onClose={() => {
          setShowGoalModal(false);
          setEditingGoal(null);
        }}
        workspaceId={activeWorkspace.id}
        defaultCurrency={activeWorkspace.default_currency}
        editingGoal={editingGoal}
        assetAccounts={assetAccounts}
        buckets={buckets}
        bucketsCurrency={bucketsCurrency}
        onSaved={() => void loadData()}
      />
    </div>
  );
}

function BucketCard({
  bucket,
  currency,
  swatchClass,
}: {
  bucket: AllocationBucketItem;
  currency: string;
  swatchClass: string;
}) {
  const { t, formatPercentFromBps } = useI18n();
  const absDrift = Math.abs(bucket.drift_bps);
  const driftTone =
    bucket.drift_bps === 0
      ? 'orange'
      : absDrift <= 300
        ? 'neutral'
        : absDrift <= 1000
          ? 'amber'
          : 'danger';

  const driftLabel =
    bucket.drift_bps === 0
      ? t.buckets.onTargetBadge
      : bucket.drift_bps > 0
        ? t.buckets.overBadge(formatPercentFromBps(bucket.drift_bps, { showSign: true }))
        : t.buckets.underBadge(formatPercentFromBps(bucket.drift_bps, { showSign: true }));

  return (
    <div className="qg-card flex flex-col justify-between rounded-2xl p-4">
      <div>
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${swatchClass}`} />
              <h3 className="truncate text-sm font-semibold text-[#111317]">{bucket.name}</h3>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              <BucketCategoryBadge category={bucket.category} />
              {bucket.linked_account_name ? (
                <Badge tone="neutral">
                  <Landmark className="h-3 w-3 text-[#FF5500]" />
                  {bucket.linked_account_name}
                </Badge>
              ) : (
                <Badge tone="amber">{t.buckets.unlinkedBadge}</Badge>
              )}
            </div>
          </div>

          <Badge tone={driftTone} className="font-num shrink-0">
            {driftLabel}
          </Badge>
        </div>

        {/* Balance & Weights */}
        <div className="mt-4 flex items-baseline justify-between gap-2">
          <div>
            <span className="text-[11px] text-[#64748B]">{t.buckets.actualBalanceLabel}</span>
            <div className="font-display text-lg font-bold text-[#111317]">
              <MoneyAmount
                cents={bucket.actual_cents}
                currency={currency}
                colorize={bucket.actual_cents < 0}
              />
            </div>
          </div>
          <div className="font-num text-right text-xs">
            <p className="text-[#111317]">
              {t.buckets.actualWeightLabel} <strong>{formatPercentFromBps(bucket.actual_bps)}</strong>
            </p>
            <p className="text-[#64748B]">
              {t.buckets.targetWeightLabel} {formatPercentFromBps(bucket.target_bps)}
            </p>
          </div>
        </div>
      </div>

      {/* Rebalance Delta Footer */}
      <div className="qg-well mt-4 flex items-center justify-between rounded-xl px-3 py-2 text-xs">
        <span className="text-[#64748B]">{t.buckets.rebalanceLabel}</span>
        {bucket.rebalance_delta_cents > 0 ? (
          <span className="font-semibold text-[#D9480F]">
            {t.buckets.rebalanceAdd}{' '}
            <MoneyAmount cents={bucket.rebalance_delta_cents} currency={currency} />
          </span>
        ) : bucket.rebalance_delta_cents < 0 ? (
          <span className="font-semibold text-[#475569]">
            {t.buckets.rebalanceTrim}{' '}
            <MoneyAmount cents={Math.abs(bucket.rebalance_delta_cents)} currency={currency} />
          </span>
        ) : (
          <span className="font-semibold text-[#D9480F]">{t.buckets.rebalanceBalanced}</span>
        )}
      </div>
    </div>
  );
}
