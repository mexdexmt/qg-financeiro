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
import { formatIsoDateShort, formatYearMonthLabel } from '../lib/dates';
import { formatApiError } from '../lib/errors';
import { BASIS_POINTS_TOTAL, formatBpsPercent } from '../lib/money';
import { EditBucketsModal } from './buckets/EditBucketsModal';
import { GoalModal } from './buckets/GoalModal';
import { SplitIncomeModal } from './buckets/SplitIncomeModal';

const BUCKET_SWATCHES = [
  'bg-emerald-500',
  'bg-sky-500',
  'bg-teal-400',
  'bg-indigo-400',
  'bg-amber-400',
  'bg-cyan-400',
  'bg-violet-400',
  'bg-rose-400',
] as const;

type ScopeFilter = 'AUTO' | Visibility;

export function BucketsGoalsView() {
  const { activeWorkspace, canWrite } = useAuth();

  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>('AUTO');
  const [bucketsData, setBucketsData] = useState<ListBucketsResponse | null>(null);
  const [goalsData, setGoalsData] = useState<ListGoalsResponse | null>(null);
  const [assetAccounts, setAssetAccounts] = useState<Account[]>([]);
  const [assetBalances, setAssetBalances] = useState<Record<string, AccountBalanceResponse>>({});

  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Modals & Delete confirm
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
  }, [activeWorkspace, scopeFilter]);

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
      ? 'emerald'
      : bucketsSummary.max_abs_drift_bps <= 1000
        ? 'amber'
        : 'rose';

  const hasPositiveActualAssets = bucketsSummary.total_allocated_assets_cents > 0;

  return (
    <div className="space-y-8">
      {/* Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-100">
            Allocation Buckets &amp; Savings Goals
          </h1>
          <p className="mt-0.5 text-xs text-slate-400">
            Configure exact 100.00% (10,000 bps) allocation rules, split income atomically, and
            track savings goal ETAs.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="Bucket visibility scope"
            className="inline-flex rounded-lg border border-slate-700/80 bg-[#111827] p-0.5 text-xs"
          >
            {(['AUTO', 'PRIVATE', 'SHARED'] as const).map((scope) => (
              <button
                key={scope}
                type="button"
                onClick={() => setScopeFilter(scope)}
                className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                  scopeFilter === scope
                    ? 'bg-slate-800 text-slate-100'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {scope === 'AUTO' ? 'Auto' : scope}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => void loadData()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-[#111827] px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800/80 disabled:opacity-60"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {errorMsg ? (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-rose-500/35 bg-rose-500/10 px-4 py-3 text-xs text-rose-200"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
          <span>{errorMsg}</span>
        </div>
      ) : null}

      {/* ===================================================================== */}
      {/* SECTION A — ALLOCATION STRATEGY & DRIFT DASHBOARD                     */}
      {/* ===================================================================== */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <PieChart className="h-4 w-4 text-emerald-400" />
            <div>
              <h2 className="text-sm font-semibold text-slate-100">
                Allocation Strategy &amp; Portfolio Drift
              </h2>
              <p className="text-xs text-slate-400">
                Target weights summing to 10,000 bps compared against live linked ASSET balances.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!canWrite}
              onClick={() => setShowEditBucketsModal(true)}
              title={canWrite ? 'Configure allocation buckets' : 'VIEWER role is read-only'}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-[#151e31] px-3.5 py-2 text-xs font-semibold text-slate-100 transition-colors hover:border-emerald-500/50 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <SlidersHorizontal className="h-3.5 w-3.5 text-emerald-400" />
              <span>Edit Allocation Rules</span>
            </button>

            <button
              type="button"
              disabled={!canWrite || !bucketsSummary.is_configured}
              onClick={() => setShowSplitModal(true)}
              title={
                !canWrite
                  ? 'VIEWER role is read-only'
                  : !bucketsSummary.is_configured
                    ? 'Configure allocation rules first'
                    : 'Preview and apply an atomic multi-leg income split'
              }
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <ArrowRightLeft className="h-3.5 w-3.5" />
              <span>Split Incoming Income</span>
            </button>
          </div>
        </div>

        {loading && !bucketsData ? (
          <div className="bank-surface flex h-44 items-center justify-center rounded-2xl text-xs text-slate-400">
            Loading allocation buckets and live drift...
          </div>
        ) : !bucketsSummary.is_configured ? (
          <div className="bank-surface flex flex-col items-center justify-center rounded-2xl px-6 py-12 text-center">
            <div className="mb-3 rounded-2xl border border-slate-700/80 bg-slate-800/60 p-3 text-emerald-400">
              <PieChart className="h-6 w-6" />
            </div>
            <h3 className="text-sm font-semibold text-slate-100">
              No allocation rules configured yet
            </h3>
            <p className="mt-1 max-w-md text-xs text-slate-400">
              Split your cash inflows cleanly across essentials, emergency reserve, investments,
              and goals using exact 10,000 basis-point rules (100.00%).
            </p>
            {canWrite ? (
              <button
                type="button"
                onClick={() => setShowEditBucketsModal(true)}
                className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>Configure Allocation Buckets</span>
              </button>
            ) : null}
          </div>
        ) : (
          <div className="space-y-4">
            {/* Summary Strip & Stacked Comparison Bar */}
            <div className="bank-surface space-y-5 rounded-2xl p-5">
              <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800/80 pb-4">
                <div className="flex flex-wrap items-center gap-6">
                  <div>
                    <span className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
                      Total Allocated Assets
                    </span>
                    <div className="mt-1 text-xl font-semibold text-slate-100">
                      <MoneyAmount
                        cents={bucketsSummary.total_allocated_assets_cents}
                        currency={bucketsCurrency}
                      />
                    </div>
                  </div>
                  <div className="hidden h-9 w-px bg-slate-800 sm:block" />
                  <div>
                    <span className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
                      Active Scope
                    </span>
                    <div className="mt-1.5 flex items-center gap-1.5">
                      <VisibilityBadge visibility={resolvedBucketVisibility} />
                      <Badge tone="emerald">
                        <CheckCircle2 className="h-3 w-3" />
                        {formatBpsPercent(bucketsSummary.target_bps_total)}
                      </Badge>
                    </div>
                  </div>
                </div>

                <div className="text-right">
                  <span className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
                    Max Portfolio Drift
                  </span>
                  <div className="mt-1">
                    <Badge tone={maxDriftTone} className="font-num px-2.5 py-1 text-xs font-semibold">
                      {bucketsSummary.max_abs_drift_bps === 0
                        ? 'On Target (0.00%)'
                        : `±${formatBpsPercent(bucketsSummary.max_abs_drift_bps)}`}
                    </Badge>
                  </div>
                </div>
              </div>

              {/* Stacked Target vs Actual Horizontal Bars */}
              <div className="space-y-3">
                <div>
                  <div className="mb-1.5 flex items-center justify-between text-xs">
                    <span className="font-medium text-slate-300">Target Strategy (100.00%)</span>
                    <span className="font-num text-[11px] text-slate-400">
                      {buckets.map((b) => formatBpsPercent(b.target_bps, { trimTrailingZeros: true })).join(' / ')}
                    </span>
                  </div>
                  <div className="flex h-3.5 w-full overflow-hidden rounded-full bg-slate-900">
                    {buckets.map((bucket, idx) => {
                      const swatch = BUCKET_SWATCHES[idx % BUCKET_SWATCHES.length];
                      const widthPct = (bucket.target_bps / BASIS_POINTS_TOTAL) * 100;
                      if (widthPct <= 0) return null;
                      return (
                        <div
                          key={`target-${bucket.id}`}
                          className={`${swatch} h-full border-r border-[#0b1120]/70 transition-all last:border-r-0`}
                          style={{ width: `${widthPct}%` }}
                          title={`${bucket.name} Target: ${formatBpsPercent(bucket.target_bps)}`}
                        />
                      );
                    })}
                  </div>
                </div>

                <div>
                  <div className="mb-1.5 flex items-center justify-between text-xs">
                    <span className="font-medium text-slate-300">Actual Linked Portfolio</span>
                    <span className="font-num text-[11px] text-slate-400">
                      {hasPositiveActualAssets
                        ? buckets
                            .map((b) =>
                              formatBpsPercent(b.actual_bps, { trimTrailingZeros: true }),
                            )
                            .join(' / ')
                        : 'No positive balances in linked accounts yet'}
                    </span>
                  </div>
                  <div className="flex h-3.5 w-full overflow-hidden rounded-full bg-slate-900">
                    {hasPositiveActualAssets ? (
                      buckets.map((bucket, idx) => {
                        const swatch = BUCKET_SWATCHES[idx % BUCKET_SWATCHES.length];
                        const widthPct = (bucket.actual_bps / BASIS_POINTS_TOTAL) * 100;
                        if (widthPct <= 0) return null;
                        return (
                          <div
                            key={`actual-${bucket.id}`}
                            className={`${swatch} h-full border-r border-[#0b1120]/70 opacity-85 transition-all last:border-r-0`}
                            style={{ width: `${widthPct}%` }}
                            title={`${bucket.name} Actual: ${formatBpsPercent(bucket.actual_bps)}`}
                          />
                        );
                      })
                    ) : (
                      <div className="h-full w-full bg-slate-800/60" />
                    )}
                  </div>
                </div>

                {/* Legend */}
                <div className="flex flex-wrap gap-x-4 gap-y-1.5 pt-1 text-[11px] text-slate-400">
                  {buckets.map((bucket, idx) => {
                    const swatch = BUCKET_SWATCHES[idx % BUCKET_SWATCHES.length];
                    return (
                      <span key={`legend-${bucket.id}`} className="inline-flex items-center gap-1.5">
                        <span className={`h-2.5 w-2.5 rounded-sm ${swatch}`} />
                        <span className="text-slate-300">{bucket.name}</span>
                        <span className="font-num text-slate-500">
                          ({formatBpsPercent(bucket.target_bps, { trimTrailingZeros: true })})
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
                    swatchClass={swatch ?? 'bg-emerald-500'}
                  />
                );
              })}
            </div>
          </div>
        )}
      </section>

      {/* ===================================================================== */}
      {/* SECTION B — SAVINGS GOALS & ETA TRACKER                               */}
      {/* ===================================================================== */}
      <section className="space-y-4 border-t border-slate-800/80 pt-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Target className="h-4 w-4 text-teal-400" />
            <div>
              <h2 className="text-sm font-semibold text-slate-100">
                Savings Goals &amp; ETA Tracker
              </h2>
              <p className="text-xs text-slate-400">
                Live ASSET-backed or manual milestones with exact required monthly pace and
                completion ETA.
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={!canWrite}
            onClick={() => {
              setEditingGoal(null);
              setShowGoalModal(true);
            }}
            title={canWrite ? 'Create a new savings goal' : 'VIEWER role is read-only'}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>+ New Goal</span>
          </button>
        </div>

        {/* Goals Aggregate Summary */}
        {goals.length > 0 ? (
          <div className="grid gap-3 sm:grid-cols-4">
            <div className="bank-surface rounded-xl p-3.5">
              <span className="text-[10px] font-medium uppercase tracking-wider text-slate-400">
                Total Saved
              </span>
              <div className="mt-1 text-base font-semibold text-emerald-300">
                <MoneyAmount
                  cents={goalsSummary.total_current_cents}
                  currency={activeWorkspace.default_currency}
                />
              </div>
            </div>
            <div className="bank-surface rounded-xl p-3.5">
              <span className="text-[10px] font-medium uppercase tracking-wider text-slate-400">
                Total Target
              </span>
              <div className="mt-1 text-base font-semibold text-slate-100">
                <MoneyAmount
                  cents={goalsSummary.total_target_cents}
                  currency={activeWorkspace.default_currency}
                />
              </div>
            </div>
            <div className="bank-surface rounded-xl p-3.5">
              <span className="text-[10px] font-medium uppercase tracking-wider text-slate-400">
                Remaining
              </span>
              <div className="mt-1 text-base font-semibold text-amber-300">
                <MoneyAmount
                  cents={goalsSummary.total_remaining_cents}
                  currency={activeWorkspace.default_currency}
                />
              </div>
            </div>
            <div className="bank-surface rounded-xl p-3.5">
              <span className="text-[10px] font-medium uppercase tracking-wider text-slate-400">
                Milestones
              </span>
              <div className="font-num mt-1 text-base font-semibold text-slate-100">
                {goalsSummary.completed_count}{' '}
                <span className="text-xs font-normal text-slate-400">
                  completed / {goalsSummary.active_count} active
                </span>
              </div>
            </div>
          </div>
        ) : null}

        {loading && !goalsData ? (
          <div className="bank-surface flex h-40 items-center justify-center rounded-2xl text-xs text-slate-400">
            Loading savings goals...
          </div>
        ) : goals.length === 0 ? (
          <div className="bank-surface flex flex-col items-center justify-center rounded-2xl px-6 py-12 text-center">
            <div className="mb-3 rounded-2xl border border-slate-700/80 bg-slate-800/60 p-3 text-teal-400">
              <Target className="h-6 w-6" />
            </div>
            <h3 className="text-sm font-semibold text-slate-100">No active savings goals yet</h3>
            <p className="mt-1 max-w-md text-xs text-slate-400">
              Create your first milestone (such as a 6-month emergency reserve or travel fund) and
              link it to a live ASSET account to automatically track ETA progress.
            </p>
            {canWrite ? (
              <button
                type="button"
                onClick={() => {
                  setEditingGoal(null);
                  setShowGoalModal(true);
                }}
                className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>+ New Goal</span>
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
                  ? 'bg-emerald-500'
                  : goal.projection_status === 'ON_TRACK'
                    ? 'bg-sky-400'
                    : goal.projection_status === 'BEHIND'
                      ? 'bg-amber-400'
                      : 'bg-slate-500';

              return (
                <article
                  key={goal.id}
                  className="bank-surface flex flex-col justify-between rounded-2xl p-5"
                >
                  <div>
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <h3 className="truncate text-sm font-semibold text-slate-100">
                            {goal.name}
                          </h3>
                          {goal.status === 'PAUSED' ? <Badge tone="slate">PAUSED</Badge> : null}
                        </div>
                        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                          <GoalProjectionBadge status={goal.projection_status} />
                          <VisibilityBadge visibility={goal.visibility} />
                          {goal.linked_account_name ? (
                            <Badge tone="teal">
                              <Landmark className="h-3 w-3" />
                              {goal.linked_account_name}
                            </Badge>
                          ) : (
                            <Badge tone="slate">Manual Tracking</Badge>
                          )}
                          {linkedBucketName ? (
                            <Badge tone="indigo">{linkedBucketName}</Badge>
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
                            aria-label={`Edit ${goal.name}`}
                            className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-slate-800 hover:text-slate-100"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setConfirmDeleteGoalId(isConfirmingDelete ? null : goal.id)
                            }
                            aria-label={`Archive ${goal.name}`}
                            className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-rose-500/15 hover:text-rose-300"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ) : null}
                    </div>

                    {/* Progress Bar & Amounts */}
                    <div className="mt-4 space-y-1.5">
                      <div className="flex items-baseline justify-between text-xs">
                        <span className="font-semibold text-slate-100">
                          <MoneyAmount cents={goal.current_cents} currency={goal.currency} />
                          <span className="mx-1 font-normal text-slate-500">/</span>
                          <MoneyAmount
                            cents={goal.target_cents}
                            currency={goal.currency}
                            className="font-normal text-slate-400"
                          />
                        </span>
                        <span className="font-num font-semibold text-emerald-300">
                          {formatBpsPercent(goal.progress_bps)}
                        </span>
                      </div>
                      <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-800">
                        <div
                          className={`h-full rounded-full transition-all ${barColor}`}
                          style={{ width: `${progressPct}%` }}
                        />
                      </div>
                    </div>

                    {/* ETA & Contribution Grid */}
                    <div className="bank-well mt-4 grid grid-cols-2 gap-3 rounded-xl p-3 text-xs sm:grid-cols-4">
                      <div>
                        <span className="text-[10px] uppercase tracking-wider text-slate-500">
                          Remaining
                        </span>
                        <div className="mt-0.5 font-semibold text-slate-200">
                          <MoneyAmount cents={goal.remaining_cents} currency={goal.currency} />
                        </div>
                      </div>

                      <div>
                        <span className="text-[10px] uppercase tracking-wider text-slate-500">
                          Monthly Pace
                        </span>
                        <div className="mt-0.5 font-medium text-slate-200">
                          <MoneyAmount
                            cents={goal.monthly_contribution_cents}
                            currency={goal.currency}
                          />
                        </div>
                      </div>

                      <div>
                        <span className="text-[10px] uppercase tracking-wider text-slate-500">
                          Req. Monthly
                        </span>
                        <div className="mt-0.5 font-medium text-amber-300">
                          {goal.required_monthly_cents !== null ? (
                            <MoneyAmount
                              cents={goal.required_monthly_cents}
                              currency={goal.currency}
                            />
                          ) : (
                            <span className="text-slate-500">—</span>
                          )}
                        </div>
                      </div>

                      <div>
                        <span className="text-[10px] uppercase tracking-wider text-slate-500">
                          Est. ETA
                        </span>
                        <div className="font-num mt-0.5 font-semibold text-teal-300">
                          {goal.estimated_completion_month
                            ? formatYearMonthLabel(goal.estimated_completion_month)
                            : '—'}
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Footer: Target Date or Delete Confirmation */}
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 pt-3 text-[11px]">
                    {isConfirmingDelete ? (
                      <div className="flex w-full items-center justify-between gap-2 rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                        <span>Archive this savings goal?</span>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteGoalId(null)}
                            className="rounded border border-slate-600 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-slate-800"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            disabled={deletingGoalId === goal.id}
                            onClick={() => void handleConfirmDeleteGoal(goal.id)}
                            className="rounded bg-rose-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
                          >
                            {deletingGoalId === goal.id ? 'Archiving...' : 'Confirm Archive'}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <span className="inline-flex items-center gap-1.5 text-slate-400">
                          <CalendarClock className="h-3.5 w-3.5 text-slate-500" />
                          {goal.target_date ? (
                            <>
                              Target:{' '}
                              <span className="font-num text-slate-200">
                                {formatIsoDateShort(goal.target_date)}
                              </span>
                            </>
                          ) : (
                            'No target deadline set'
                          )}
                        </span>
                        {goal.months_to_completion !== null ? (
                          <span className="font-num text-slate-400">
                            {goal.months_to_completion === 0
                              ? 'Goal achieved'
                              : `${goal.months_to_completion} ${
                                  goal.months_to_completion === 1 ? 'month' : 'months'
                                } to target`}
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
  const absDrift = Math.abs(bucket.drift_bps);
  const driftTone =
    bucket.drift_bps === 0
      ? 'emerald'
      : absDrift <= 300
        ? 'sky'
        : absDrift <= 1000
          ? 'amber'
          : 'rose';

  const driftLabel =
    bucket.drift_bps === 0
      ? 'On Target'
      : bucket.drift_bps > 0
        ? `Over ${formatBpsPercent(bucket.drift_bps, { showSign: true })}`
        : `Under ${formatBpsPercent(bucket.drift_bps, { showSign: true })}`;

  return (
    <div className="bank-surface flex flex-col justify-between rounded-2xl p-4">
      <div>
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${swatchClass}`} />
              <h3 className="truncate text-sm font-semibold text-slate-100">{bucket.name}</h3>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              <BucketCategoryBadge category={bucket.category} />
              {bucket.linked_account_name ? (
                <Badge tone="teal">
                  <Landmark className="h-3 w-3" />
                  {bucket.linked_account_name}
                </Badge>
              ) : (
                <Badge tone="amber">Unlinked</Badge>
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
            <span className="text-[10px] uppercase tracking-wider text-slate-500">
              Actual Balance
            </span>
            <div className="text-lg font-semibold text-slate-100">
              <MoneyAmount
                cents={bucket.actual_cents}
                currency={currency}
                colorize={bucket.actual_cents < 0}
              />
            </div>
          </div>
          <div className="font-num text-right text-xs">
            <p className="text-slate-200">
              Actual: <strong>{formatBpsPercent(bucket.actual_bps)}</strong>
            </p>
            <p className="text-slate-400">Target: {formatBpsPercent(bucket.target_bps)}</p>
          </div>
        </div>
      </div>

      {/* Rebalance Delta Footer */}
      <div className="bank-well mt-4 flex items-center justify-between rounded-xl px-3 py-2 text-xs">
        <span className="text-slate-400">Rebalance Guidance</span>
        {bucket.rebalance_delta_cents > 0 ? (
          <span className="font-semibold text-emerald-300">
            Add <MoneyAmount cents={bucket.rebalance_delta_cents} currency={currency} />
          </span>
        ) : bucket.rebalance_delta_cents < 0 ? (
          <span className="font-semibold text-amber-300">
            Trim{' '}
            <MoneyAmount cents={Math.abs(bucket.rebalance_delta_cents)} currency={currency} />
          </span>
        ) : (
          <span className="font-medium text-emerald-400">Balanced</span>
        )}
      </div>
    </div>
  );
}
