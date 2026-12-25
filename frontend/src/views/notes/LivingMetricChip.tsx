import {
  AlertTriangle,
  CreditCard,
  Landmark,
  Layers,
  Lock,
  NotebookPen,
  Search,
  Sparkles,
  Target,
  Wallet,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { api } from '../../api/client';
import type {
  GetNoteMetricCatalogResponse,
  NoteBacklinkItem,
  NoteDriftAlert,
  NoteMetricCatalogItem,
  NoteMetricTargetType,
  NoteScope,
  ResolvedNoteMetric,
} from '../../api/types';
import { Badge } from '../../components/Badge';
import { MoneyAmount } from '../../components/MoneyAmount';
import { useI18n } from '../../i18n/I18nContext';

function targetIcon(targetType: NoteMetricTargetType) {
  switch (targetType) {
    case 'networth':
      return <Wallet className="h-3 w-3 shrink-0" />;
    case 'account':
      return <Landmark className="h-3 w-3 shrink-0" />;
    case 'bucket':
      return <Layers className="h-3 w-3 shrink-0" />;
    case 'goal':
      return <Target className="h-3 w-3 shrink-0" />;
    case 'card':
      return <CreditCard className="h-3 w-3 shrink-0" />;
  }
}

export interface LivingMetricChipProps {
  canonicalToken: string;
  metric?: ResolvedNoteMetric;
  compact?: boolean;
}

/**
 * Pure React zero-XSS inline live metric pill rendered inside Living Financial Notes.
 * Respects Privacy Mask (`MoneyAmount`) while preserving live percentage/drift telemetry.
 */
export function LivingMetricChip({
  canonicalToken,
  metric,
  compact = false,
}: LivingMetricChipProps) {
  const { t, formatPercentFromBps } = useI18n();

  if (!metric) {
    return (
      <span className="mx-0.5 inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
        <Sparkles className="h-3 w-3 text-[var(--accent-primary)]" />
        <span>{canonicalToken}</span>
      </span>
    );
  }

  if (metric.status === 'RESTRICTED' || metric.label === null) {
    return (
      <span className="mx-0.5 inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
        <Lock className="h-3 w-3 shrink-0" />
        <span>{t.livingNotes.restrictedChipLabel}</span>
      </span>
    );
  }

  const toneClasses =
    metric.health === 'CRITICAL'
      ? 'border-[#FECACA] bg-[#FEF2F2] text-[#B91C1C] dark:border-[#7F1D1D] dark:bg-[#450A0A]/45 dark:text-[#FCA5A5]'
      : metric.health === 'WARNING'
        ? 'border-[#FDE68A] bg-[#FFFBEB] text-[#92400E] dark:border-[#78350F] dark:bg-[#451A03]/45 dark:text-[#FCD34D]'
        : 'border-[#FFD8BF] bg-[var(--accent-soft)] text-[var(--accent-burnt)] dark:border-[#FF5500]/35';

  const hasRatio = metric.ratio_bps !== null;

  return (
    <span
      className={`mx-0.5 inline-flex flex-wrap items-center gap-1.5 rounded-lg border align-baseline font-medium ${
        compact ? 'px-1.5 py-0.5 text-[11px]' : 'px-2 py-0.5 text-xs'
      } ${toneClasses}`}
      title={`${t.livingNotes.chipTargetPrefix[metric.target_type]} · ${metric.label}`}
    >
      {targetIcon(metric.target_type)}
      <span className="font-semibold text-[var(--text-primary)]">{metric.label}</span>
      {metric.primary_cents !== null && metric.currency !== null ? (
        <span className="font-num font-bold">
          · <MoneyAmount cents={metric.primary_cents} currency={metric.currency} />
        </span>
      ) : null}
      {hasRatio && metric.ratio_bps !== null ? (
        <span className="font-num text-[10px] font-semibold opacity-90">
          ({formatPercentFromBps(metric.ratio_bps)}
          {metric.target_type === 'bucket' && metric.target_bps !== null
            ? ` / ${formatPercentFromBps(metric.target_bps)}`
            : ''}
          )
        </span>
      ) : null}
    </span>
  );
}

export interface LivingNoteDriftCalloutsProps {
  alerts: readonly NoteDriftAlert[];
  compact?: boolean;
}

export function LivingNoteDriftCallouts({
  alerts,
  compact = false,
}: LivingNoteDriftCalloutsProps) {
  const { t, formatPercentFromBps } = useI18n();
  if (alerts.length === 0) {
    return null;
  }

  return (
    <div
      className={`rounded-xl border border-[#FFD8BF] bg-[var(--accent-soft)]/70 ${
        compact ? 'p-2.5 text-[11px]' : 'p-3 text-xs'
      }`}
    >
      <div className="flex items-center gap-1.5 font-semibold text-[var(--accent-burnt)]">
        <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
        <span>{t.livingNotes.staleAlertsTitle}</span>
      </div>
      <ul className="mt-1.5 space-y-1 text-[var(--text-primary)]">
        {alerts.map((alert) => {
          const pct = formatPercentFromBps(Math.abs(alert.metric_bps));
          const text =
            alert.code === 'BUCKET_NEGATIVE_DRIFT'
              ? t.livingNotes.alertBucketDrift(alert.label, `-${pct}`)
              : alert.code === 'CARD_CEILING_PRESSURE'
                ? t.livingNotes.alertCardPressure(alert.label, pct)
                : t.livingNotes.alertGoalBehind(alert.label, pct);
          return (
            <li key={`${alert.code}:${alert.token}`} className="flex items-start gap-1.5">
              <span
                aria-hidden="true"
                className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${
                  alert.severity === 'CRITICAL' ? 'bg-[#DC2626]' : 'bg-[#FF5500]'
                }`}
              />
              <span>{text}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

type CatalogTab = 'all' | NoteMetricTargetType;

export interface MetricPickerPopoverProps {
  workspaceId: string;
  scope: NoteScope;
  onSelectToken: (token: string) => void;
  onClose: () => void;
}

export function MetricPickerPopover({
  workspaceId,
  scope,
  onSelectToken,
  onClose,
}: MetricPickerPopoverProps) {
  const { t, formatPercentFromBps, formatApiError } = useI18n();
  const [catalog, setCatalog] = useState<GetNoteMetricCatalogResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [tab, setTab] = useState<CatalogTab>('all');
  const [query, setQuery] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setErrorMsg(null);
    api
      .getNoteMetricCatalog({ workspace_id: workspaceId, scope })
      .then((res) => {
        if (!cancelled) {
          setCatalog(res);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setErrorMsg(formatApiError(err));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceId, scope, formatApiError]);

  const items = useMemo<NoteMetricCatalogItem[]>(() => {
    if (!catalog) {
      return [];
    }
    const all: NoteMetricCatalogItem[] = [
      catalog.networth,
      ...catalog.accounts,
      ...catalog.buckets,
      ...catalog.goals,
      ...catalog.cards,
    ];
    const q = query.trim().toLowerCase();
    return all.filter((item) => {
      if (tab !== 'all' && item.target_type !== tab) {
        return false;
      }
      if (q.length > 0) {
        const hay = `${item.label} ${item.subtitle ?? ''} ${item.target_type}`.toLowerCase();
        return hay.includes(q);
      }
      return true;
    });
  }, [catalog, tab, query]);

  const tabs: Array<{ id: CatalogTab; label: string }> = [
    { id: 'all', label: t.livingNotes.tabAll },
    { id: 'networth', label: t.livingNotes.tabNetworth },
    { id: 'account', label: t.livingNotes.tabAccounts },
    { id: 'bucket', label: t.livingNotes.tabBuckets },
    { id: 'goal', label: t.livingNotes.tabGoals },
    { id: 'card', label: t.livingNotes.tabCards },
  ];

  return (
    <div
      role="dialog"
      aria-label={t.livingNotes.insertMetricTitle}
      className="mt-2 rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-3.5 shadow-lg"
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="font-display text-xs font-bold text-[var(--text-primary)]">
            {t.livingNotes.insertMetricTitle}
          </p>
          <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
            {t.livingNotes.insertMetricHint}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t.common.closeModalAria}
          className="rounded-lg p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="relative mt-2.5">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-secondary)]" />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t.livingNotes.searchPlaceholder}
          className="qg-input w-full py-1.5 pr-3 pl-8 text-xs"
          autoFocus
        />
      </div>

      <div className="mt-2 flex flex-wrap gap-1">
        {tabs.map((entry) => (
          <button
            key={entry.id}
            type="button"
            onClick={() => setTab(entry.id)}
            className={`rounded-lg px-2 py-1 text-[11px] font-semibold transition-colors ${
              tab === entry.id
                ? 'bg-[#FF5500] text-white'
                : 'bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            {entry.label}
          </button>
        ))}
      </div>

      {errorMsg ? (
        <p className="mt-2.5 text-xs text-[#DC2626]">{errorMsg}</p>
      ) : loading ? (
        <p className="mt-3 text-xs text-[var(--text-secondary)]">
          {t.livingNotes.loadingMetrics}
        </p>
      ) : items.length === 0 ? (
        <p className="mt-3 text-xs text-[var(--text-secondary)]">
          {t.livingNotes.emptyCatalog}
        </p>
      ) : (
        <div className="mt-2.5 max-h-52 space-y-1 overflow-y-auto pr-1">
          {items.map((item) => (
            <button
              key={item.token}
              type="button"
              onClick={() => onSelectToken(item.token)}
              className="flex w-full items-center justify-between gap-2 rounded-xl border border-transparent px-2.5 py-2 text-left transition-colors hover:border-[#FFD8BF] hover:bg-[var(--accent-soft)]/60"
            >
              <div className="flex min-w-0 items-center gap-2">
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent-primary)]">
                  {targetIcon(item.target_type)}
                </span>
                <div className="min-w-0">
                  <p className="truncate text-xs font-semibold text-[var(--text-primary)]">
                    {item.label}
                  </p>
                  <p className="truncate text-[10px] text-[var(--text-secondary)]">
                    {t.livingNotes.chipTargetPrefix[item.target_type]}
                    {item.subtitle ? ` · ${item.subtitle}` : ''}
                  </p>
                </div>
              </div>
              <div className="shrink-0 text-right">
                <p className="font-num text-xs font-bold text-[var(--text-primary)]">
                  <MoneyAmount cents={item.primary_cents} currency={item.currency} />
                </p>
                {item.ratio_bps !== null ? (
                  <p className="font-num text-[10px] font-medium text-[var(--accent-burnt)]">
                    {formatPercentFromBps(item.ratio_bps)}
                  </p>
                ) : null}
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export interface NoteBacklinksSectionProps {
  workspaceId: string;
  targetType: NoteMetricTargetType;
  targetId?: string;
  onOpenNotes?: () => void;
}

/**
 * Displays live backlinks ("Mencionado em Planos & Notas") inside Account, Bucket, or Card panels.
 */
export function NoteBacklinksSection({
  workspaceId,
  targetType,
  targetId,
  onOpenNotes,
}: NoteBacklinksSectionProps) {
  const { t, formatDate } = useI18n();
  const [backlinks, setBacklinks] = useState<NoteBacklinkItem[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api
      .listNoteBacklinks({
        workspace_id: workspaceId,
        target_type: targetType,
        target_id: targetType === 'networth' ? undefined : targetId,
      })
      .then((res) => {
        if (!cancelled) {
          setBacklinks(res.backlinks);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setBacklinks([]);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceId, targetType, targetId]);

  if (loading || backlinks.length === 0) {
    return null;
  }

  return (
    <div className="rounded-xl border border-[#FFD8BF] bg-[var(--accent-soft)]/50 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <NotebookPen className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          <span className="font-display text-xs font-bold text-[var(--text-primary)]">
            {t.livingNotes.backlinksTitle}
          </span>
          <Badge tone="orange">{t.livingNotes.backlinksCount(backlinks.length)}</Badge>
        </div>
        {onOpenNotes ? (
          <button
            type="button"
            onClick={onOpenNotes}
            className="text-[11px] font-semibold text-[var(--accent-burnt)] hover:underline"
          >
            {t.livingNotes.openNotesCta}
          </button>
        ) : null}
      </div>

      <div className="mt-2 space-y-1.5">
        {backlinks.slice(0, 4).map((item) => (
          <div
            key={item.id}
            className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs"
          >
            <div className="min-w-0">
              <p className="truncate font-semibold text-[var(--text-primary)]">{item.title}</p>
              <p className="text-[10px] text-[var(--text-secondary)]">
                {item.horizon ? `${item.horizon.toUpperCase()} · ` : ''}
                {item.author_display_name} · {formatDate(item.note_date)}
              </p>
            </div>
            <Badge tone={item.scope === 'family' ? 'warm' : 'neutral'}>
              {item.scope === 'family' ? t.notesPlans.scopeFamily : t.notesPlans.scopePersonal}
            </Badge>
          </div>
        ))}
      </div>
    </div>
  );
}
