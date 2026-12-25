import {
  AlertTriangle,
  Calendar,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Compass,
  CreditCard,
  FileText,
  Filter,
  Landmark,
  NotebookPen,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sparkles,
  StickyNote,
  Tag,
  Trash2,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { api } from '../api/client';
import type {
  Account,
  NoteDriftAlert,
  NoteHorizon,
  NoteItem,
  NoteSourceType,
  NotesFacets,
  ResolvedNoteMetric,
} from '../api/types';
import { Badge } from '../components/Badge';
import { ConfirmDeleteModal } from '../components/ConfirmDeleteModal';
import { useAuth } from '../context/AuthContext';
import { useI18n } from '../i18n/I18nContext';
import { getCategoryLabel } from '../lib/categories';
import {
  countChecklistStats,
  hasLiveMetricTokens,
  resolveNoteFormat,
} from '../lib/noteDocument';
import { NoteEditorModal, type NoteEditorState } from './notes/NoteEditorModal';
import { NoteDocumentRenderer, NotePreviewTriggerCard } from './notes/NotePreviewCard';

type ScopeToggle = 'personal' | 'family' | 'both';

const HORIZONS: readonly NoteHorizon[] = ['1y', '5y', '10y'];

const EMPTY_FACETS: NotesFacets = {
  scope: [],
  account: [],
  year: [],
  month: [],
  category: [],
  source_type: [],
  horizon: [],
};

export function NotesPlansView() {
  const { user, workspaces, activeWorkspace } = useAuth();
  const { locale, t, formatDate, formatMonthLabel, formatApiError } = useI18n();

  const personalWorkspace = useMemo(
    () => workspaces.find((w) => w.type === 'PERSONAL') ?? null,
    [workspaces],
  );
  const familyWorkspace = useMemo(
    () =>
      (activeWorkspace?.type === 'FAMILY' ? activeWorkspace : null) ??
      workspaces.find((w) => w.type === 'FAMILY') ??
      null,
    [activeWorkspace, workspaces],
  );
  const hasFamily = Boolean(familyWorkspace);

  // Top scope toggle (Individual | Família | Ambos)
  const [scopeFilter, setScopeFilter] = useState<ScopeToggle>(
    hasFamily ? 'both' : 'personal',
  );

  // Sync scope default if family membership changes
  useEffect(() => {
    if (!hasFamily && scopeFilter !== 'personal') {
      setScopeFilter('personal');
    }
  }, [hasFamily, scopeFilter]);

  // Upper block: 1 / 5 / 10 year plans
  const [planNotes, setPlanNotes] = useState<NoteItem[]>([]);
  const [loadingPlans, setLoadingPlans] = useState(true);
  const [planLiveMetricsByNoteId, setPlanLiveMetricsByNoteId] = useState<
    Record<
      string,
      { metrics: Record<string, ResolvedNoteMetric>; alerts: NoteDriftAlert[] }
    >
  >({});

  useEffect(() => {
    const livingPlans = planNotes.filter((p) => hasLiveMetricTokens(p.content));
    if (livingPlans.length === 0) {
      setPlanLiveMetricsByNoteId({});
      return;
    }
    let cancelled = false;
    void Promise.all(
      livingPlans.map(async (plan) => {
        try {
          const res = await api.resolveNoteMetrics({
            workspace_id: plan.workspace_id,
            scope: plan.scope,
            content: plan.content,
          });
          const map: Record<string, ResolvedNoteMetric> = {};
          for (const m of res.metrics) {
            map[m.token] = m;
          }
          return [plan.id, { metrics: map, alerts: res.stale_alerts }] as const;
        } catch {
          return null;
        }
      }),
    ).then((entries) => {
      if (!cancelled) {
        const next: Record<
          string,
          { metrics: Record<string, ResolvedNoteMetric>; alerts: NoteDriftAlert[] }
        > = {};
        for (const entry of entries) {
          if (entry !== null) {
            next[entry[0]] = entry[1];
          }
        }
        setPlanLiveMetricsByNoteId(next);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [planNotes]);

  // Lower block: Faceted Notes Center
  const [notes, setNotes] = useState<NoteItem[]>([]);
  const [totalNotes, setTotalNotes] = useState(0);
  const [facets, setFacets] = useState<NotesFacets>(EMPTY_FACETS);
  const [loadingNotes, setLoadingNotes] = useState(true);

  // Faceted filter states
  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [facetAccountId, setFacetAccountId] = useState<string>('');
  const [facetYear, setFacetYear] = useState<number | undefined>(undefined);
  const [facetMonth, setFacetMonth] = useState<number | undefined>(undefined);
  const [facetCategory, setFacetCategory] = useState<string>('');
  const [facetSourceType, setFacetSourceType] = useState<NoteSourceType | ''>('');
  const [facetHorizon, setFacetHorizon] = useState<NoteHorizon | ''>('');

  // Mobile filters drawer & Desktop facet accordion state
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({
    scope: true,
    source: true,
    horizon: true,
    account: true,
    year: true,
    month: false,
    category: true,
  });

  // Accounts list for optional linking when creating a note
  const [availableAccounts, setAvailableAccounts] = useState<Account[]>([]);

  // Global error
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Dedicated notebook editor modal state
  const [editorState, setEditorState] = useState<NoteEditorState | null>(null);

  // Delete confirmation via ConfirmDeleteModal
  const [deleteTarget, setDeleteTarget] = useState<NoteItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // Debounce search text (~220ms)
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
    }, 220);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  // Load accessible accounts for linking dropdown in Note Editor
  useEffect(() => {
    let cancelled = false;
    async function loadAccounts() {
      const wsIds = [personalWorkspace?.id, familyWorkspace?.id].filter(
        (id): id is string => Boolean(id),
      );
      if (wsIds.length === 0) {
        return;
      }
      try {
        const results = await Promise.all(
          wsIds.map((workspace_id) => api.listAccounts({ workspace_id })),
        );
        if (!cancelled) {
          setAvailableAccounts(
            results.flatMap((r) => r.accounts).filter((a) => !a.is_archived),
          );
        }
      } catch {
        // Non-blocking for notes viewing
      }
    }
    void loadAccounts();
    return () => {
      cancelled = true;
    };
  }, [personalWorkspace?.id, familyWorkspace?.id]);

  // Fetch strategic plans (upper 3-column block)
  const loadPlans = useCallback(async () => {
    setLoadingPlans(true);
    try {
      const res = await api.listNotes({
        scope: hasFamily ? scopeFilter : 'personal',
        source_type: 'plan',
        limit: 100,
      });
      setPlanNotes(res.items);
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setLoadingPlans(false);
    }
  }, [hasFamily, scopeFilter, formatApiError]);

  // Fetch unified faceted notes (lower block)
  const loadFacetedNotes = useCallback(async () => {
    setLoadingNotes(true);
    setErrorMsg(null);
    try {
      const res = await api.listNotes({
        scope: hasFamily ? scopeFilter : 'personal',
        account_id: facetAccountId || undefined,
        year: facetYear,
        month: facetMonth,
        category: facetCategory || undefined,
        source_type: facetSourceType || undefined,
        horizon: facetHorizon || undefined,
        q: debouncedQuery || undefined,
        limit: 100,
      });
      setNotes(res.items);
      setTotalNotes(res.total);
      setFacets(res.facets);
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setLoadingNotes(false);
    }
  }, [
    hasFamily,
    scopeFilter,
    facetAccountId,
    facetYear,
    facetMonth,
    facetCategory,
    facetSourceType,
    facetHorizon,
    debouncedQuery,
    formatApiError,
  ]);

  useEffect(() => {
    void loadPlans();
  }, [loadPlans]);

  useEffect(() => {
    void loadFacetedNotes();
  }, [loadFacetedNotes]);

  const handleRefreshAll = async () => {
    await Promise.all([loadPlans(), loadFacetedNotes()]);
  };

  const handleNoteAutoSaved = useCallback((updated: NoteItem) => {
    setPlanNotes((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
    setNotes((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
  }, []);

  const plansByHorizon = useMemo(() => {
    const grouped: Record<NoteHorizon, NoteItem[]> = {
      '1y': [],
      '5y': [],
      '10y': [],
    };
    for (const note of planNotes) {
      if (note.horizon && note.horizon in grouped) {
        grouped[note.horizon].push(note);
      }
    }
    return grouped;
  }, [planNotes]);

  const activeFilterCount = useMemo(() => {
    let count = 0;
    if (facetAccountId) count += 1;
    if (facetYear !== undefined) count += 1;
    if (facetMonth !== undefined) count += 1;
    if (facetCategory) count += 1;
    if (facetSourceType) count += 1;
    if (facetHorizon) count += 1;
    if (debouncedQuery) count += 1;
    return count;
  }, [
    facetAccountId,
    facetYear,
    facetMonth,
    facetCategory,
    facetSourceType,
    facetHorizon,
    debouncedQuery,
  ]);

  const clearAllFilters = () => {
    setSearchInput('');
    setDebouncedQuery('');
    setFacetAccountId('');
    setFacetYear(undefined);
    setFacetMonth(undefined);
    setFacetCategory('');
    setFacetSourceType('');
    setFacetHorizon('');
  };

  const canModifyNote = (note: NoteItem): boolean => {
    const ws = workspaces.find((w) => w.id === note.workspace_id);
    if (!ws || ws.role === 'VIEWER') {
      return false;
    }
    if (note.scope === 'personal') {
      return note.author_user_id === user?.id;
    }
    if (note.source_type === 'plan') {
      return ws.role === 'OWNER' || ws.role === 'PARTNER';
    }
    return ws.role === 'OWNER' || note.author_user_id === user?.id;
  };

  const canCreateAnywhere = useMemo(
    () =>
      workspaces.some((w) => w.role === 'OWNER' || w.role === 'PARTNER'),
    [workspaces],
  );

  const handleConfirmDelete = async () => {
    if (!deleteTarget) {
      return;
    }
    setDeleteError(null);
    setDeleting(true);
    try {
      await api.deleteNote(deleteTarget.id);
      setDeleteTarget(null);
      await handleRefreshAll();
    } catch (err) {
      setDeleteError(formatApiError(err));
    } finally {
      setDeleting(false);
    }
  };

  const formatMonthNumber = (monthNum: number): string => {
    const padded = String(monthNum).padStart(2, '0');
    return formatMonthLabel(`2026-${padded}`, true);
  };

  const selectedAccountName = useMemo(() => {
    if (!facetAccountId) return '';
    return (
      facets.account.find((a) => a.id === facetAccountId)?.name ??
      availableAccounts.find((a) => a.id === facetAccountId)?.name ??
      facetAccountId.slice(0, 8)
    );
  }, [facetAccountId, facets.account, availableAccounts]);

  const toggleGroup = (key: string) => {
    setOpenGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const renderFacetControls = () => (
    <div className="space-y-3">
      {hasFamily ? (
        <FacetAccordion
          title={t.notesPlans.facetScope}
          isOpen={openGroups.scope ?? true}
          onToggle={() => toggleGroup('scope')}
        >
          {facets.scope.length === 0 ? (
            <p className="text-[11px] text-[#94A3B8]">{t.notesPlans.noFacetOptions}</p>
          ) : (
            facets.scope.map((item) => {
              const active = scopeFilter === item.value;
              return (
                <FacetOptionRow
                  key={item.value}
                  label={t.enums.noteScope[item.value]}
                  count={item.count}
                  active={active}
                  onClick={() => setScopeFilter(active ? 'both' : item.value)}
                />
              );
            })
          )}
        </FacetAccordion>
      ) : null}

      <FacetAccordion
        title={t.notesPlans.facetSource}
        isOpen={openGroups.source ?? true}
        onToggle={() => toggleGroup('source')}
      >
        {facets.source_type.length === 0 ? (
          <p className="text-[11px] text-[#94A3B8]">{t.notesPlans.noFacetOptions}</p>
        ) : (
          facets.source_type.map((item) => {
            const active = facetSourceType === item.value;
            return (
              <FacetOptionRow
                key={item.value}
                label={t.enums.noteSourceType[item.value]}
                count={item.count}
                active={active}
                onClick={() => {
                  const next = active ? '' : item.value;
                  setFacetSourceType(next);
                  if (next !== 'plan') {
                    setFacetHorizon('');
                  }
                }}
              />
            );
          })
        )}
      </FacetAccordion>

      {facets.horizon.length > 0 || facetHorizon ? (
        <FacetAccordion
          title={t.notesPlans.facetHorizon}
          isOpen={openGroups.horizon ?? true}
          onToggle={() => toggleGroup('horizon')}
        >
          {facets.horizon.map((item) => {
            const active = facetHorizon === item.value;
            return (
              <FacetOptionRow
                key={item.value}
                label={t.enums.noteHorizon[item.value]}
                count={item.count}
                active={active}
                onClick={() => setFacetHorizon(active ? '' : item.value)}
              />
            );
          })}
        </FacetAccordion>
      ) : null}

      <FacetAccordion
        title={t.notesPlans.facetAccount}
        isOpen={openGroups.account ?? true}
        onToggle={() => toggleGroup('account')}
      >
        {facets.account.length === 0 ? (
          <p className="text-[11px] text-[#94A3B8]">{t.notesPlans.noFacetOptions}</p>
        ) : (
          facets.account.map((item) => {
            const active = facetAccountId === item.id;
            return (
              <FacetOptionRow
                key={item.id}
                label={item.name}
                count={item.count}
                active={active}
                onClick={() => setFacetAccountId(active ? '' : item.id)}
              />
            );
          })
        )}
      </FacetAccordion>

      <FacetAccordion
        title={t.notesPlans.facetYear}
        isOpen={openGroups.year ?? true}
        onToggle={() => toggleGroup('year')}
      >
        {facets.year.length === 0 ? (
          <p className="text-[11px] text-[#94A3B8]">{t.notesPlans.noFacetOptions}</p>
        ) : (
          facets.year.map((item) => {
            const active = facetYear === item.value;
            return (
              <FacetOptionRow
                key={item.value}
                label={String(item.value)}
                count={item.count}
                active={active}
                onClick={() => setFacetYear(active ? undefined : item.value)}
              />
            );
          })
        )}
      </FacetAccordion>

      <FacetAccordion
        title={t.notesPlans.facetMonth}
        isOpen={openGroups.month ?? false}
        onToggle={() => toggleGroup('month')}
      >
        {facets.month.length === 0 ? (
          <p className="text-[11px] text-[#94A3B8]">{t.notesPlans.noFacetOptions}</p>
        ) : (
          facets.month.map((item) => {
            const active = facetMonth === item.value;
            return (
              <FacetOptionRow
                key={item.value}
                label={formatMonthNumber(item.value)}
                count={item.count}
                active={active}
                onClick={() => setFacetMonth(active ? undefined : item.value)}
              />
            );
          })
        )}
      </FacetAccordion>

      <FacetAccordion
        title={t.notesPlans.facetCategory}
        isOpen={openGroups.category ?? true}
        onToggle={() => toggleGroup('category')}
      >
        {facets.category.length === 0 ? (
          <p className="text-[11px] text-[#94A3B8]">{t.notesPlans.noFacetOptions}</p>
        ) : (
          facets.category.map((item) => {
            const active = facetCategory === item.value;
            return (
              <FacetOptionRow
                key={item.value}
                label={getCategoryLabel(item.value, locale)}
                count={item.count}
                active={active}
                onClick={() => setFacetCategory(active ? '' : item.value)}
              />
            );
          })
        )}
      </FacetAccordion>
    </div>
  );

  return (
    <div className="space-y-7">
      {/* Page Header & Scope Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="font-display text-2xl font-bold tracking-tight text-[#111317]">
            {t.notesPlans.title}
          </h1>
          <p className="mt-0.5 text-xs text-[#64748B]">{t.notesPlans.subtitle}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {hasFamily ? (
            <div
              role="group"
              aria-label={t.notesPlans.scopeSwitcherAria}
              className="inline-flex rounded-xl border border-[#FFD8BF] bg-[#FFF0E6] p-0.5 text-xs font-semibold"
            >
              {(
                [
                  { id: 'personal', label: t.notesPlans.scopePersonal },
                  { id: 'family', label: t.notesPlans.scopeFamily },
                  { id: 'both', label: t.notesPlans.scopeBoth },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={scopeFilter === opt.id}
                  onClick={() => setScopeFilter(opt.id)}
                  className={`rounded-lg px-3 py-1.5 transition-all ${
                    scopeFilter === opt.id
                      ? 'bg-[#FF5500] text-white shadow-xs'
                      : 'text-[#D9480F] hover:text-[#111317]'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          ) : null}

          <button
            type="button"
            onClick={() => void handleRefreshAll()}
            disabled={loadingPlans || loadingNotes}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[#E2E8F0] bg-white px-3 py-2 text-xs font-medium text-[#475569] hover:bg-[#F9FAFC] hover:text-[#111317] disabled:opacity-60"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${
                loadingPlans || loadingNotes ? 'animate-spin text-[#FF5500]' : ''
              }`}
            />
            <span>{t.common.refresh}</span>
          </button>

          {canCreateAnywhere ? (
            <button
              type="button"
              onClick={() => setEditorState({ mode: 'create-free' })}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#FF5500] px-3.5 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#E64D00]"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t.notesPlans.newFreeNoteCta.replace(/^\+\s*/, '')}</span>
            </button>
          ) : null}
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

      {/* UPPER BLOCK — FINANCIAL PLAN BY HORIZON (1 / 5 / 10 YEARS) */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#FFF0E6] text-[#FF5500]">
              <Compass className="h-4 w-4" />
            </div>
            <div>
              <h2 className="font-display text-base font-semibold text-[#111317]">
                {t.notesPlans.plansSectionTitle}
              </h2>
              <p className="text-xs text-[#64748B]">{t.notesPlans.plansSectionSubtitle}</p>
            </div>
          </div>

          <p className="hidden text-[11px] text-[#94A3B8] lg:block">
            {t.notesPhase3c.previewDesktopTip}
          </p>
          <p className="text-[11px] text-[#94A3B8] lg:hidden">
            {t.notesPhase3c.previewMobileTip}
          </p>
        </div>

        <div className="grid gap-4 lg:grid-cols-3">
          {HORIZONS.map((horizon) => {
            const items = plansByHorizon[horizon];
            const title =
              horizon === '1y'
                ? t.notesPlans.horizon1yTitle
                : horizon === '5y'
                  ? t.notesPlans.horizon5yTitle
                  : t.notesPlans.horizon10yTitle;
            const badgeText =
              horizon === '1y'
                ? t.notesPlans.horizon1yBadge
                : horizon === '5y'
                  ? t.notesPlans.horizon5yBadge
                  : t.notesPlans.horizon10yBadge;

            return (
              <div
                key={horizon}
                className="qg-card flex flex-col rounded-2xl p-4"
              >
                <div className="mb-3 flex items-center justify-between gap-2 border-b border-[#F1F5F9] pb-3">
                  <div className="flex items-center gap-2">
                    <Badge tone="orange">{badgeText}</Badge>
                    <h3 className="font-display text-sm font-bold text-[#111317]">
                      {title}
                    </h3>
                  </div>

                  {canCreateAnywhere ? (
                    <button
                      type="button"
                      onClick={() =>
                        setEditorState({ mode: 'create-plan', initialHorizon: horizon })
                      }
                      className="inline-flex items-center gap-1 rounded-lg border border-[#FFD8BF] bg-[#FFF8F3] px-2.5 py-1 text-[11px] font-semibold text-[#D9480F] transition-colors hover:bg-[#FFF0E6]"
                    >
                      <Plus className="h-3 w-3" />
                      <span>{t.notesPlans.newDirectiveCta.replace(/^\+\s*/, '')}</span>
                    </button>
                  ) : null}
                </div>

                {loadingPlans && items.length === 0 ? (
                  <div className="qg-well flex flex-1 items-center justify-center rounded-xl py-8 text-xs text-[#64748B]">
                    {t.common.loading}
                  </div>
                ) : items.length === 0 ? (
                  <div className="qg-well flex flex-1 flex-col items-center justify-center rounded-xl px-4 py-8 text-center text-xs text-[#64748B]">
                    <p>{t.notesPlans.emptyHorizonHint}</p>
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {items.map((plan) => {
                      const editable = canModifyNote(plan);
                      const planFormat = resolveNoteFormat(plan);
                      const checklist = countChecklistStats(plan.content);
                      return (
                        <NotePreviewTriggerCard
                          key={plan.id}
                          note={plan}
                          onOpenEditor={() =>
                            setEditorState({
                              mode: 'edit',
                              editingNote: plan,
                              readOnly: !editable,
                            })
                          }
                          className="qg-well rounded-xl p-3.5 transition-colors hover:border-[#FFD8BF]"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <h4 className="text-xs font-bold text-[#111317]">
                                {plan.title}
                              </h4>
                              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                <Badge tone={plan.scope === 'family' ? 'orange' : 'neutral'}>
                                  {t.enums.noteScope[plan.scope]}
                                </Badge>
                                <Badge tone="neutral">
                                  {planFormat === 'document' ? (
                                    <FileText className="h-2.5 w-2.5" />
                                  ) : (
                                    <StickyNote className="h-2.5 w-2.5" />
                                  )}
                                  <span>
                                    {planFormat === 'document'
                                      ? t.notesPhase3c.formatDocument
                                      : t.notesPhase3c.formatSticky}
                                  </span>
                                </Badge>
                                {plan.category ? (
                                  <Badge tone="warm">
                                    {getCategoryLabel(plan.category, locale)}
                                  </Badge>
                                ) : null}
                                {checklist.total > 0 ? (
                                  <Badge tone="orange" className="font-num">
                                    <CheckSquare className="h-2.5 w-2.5" />
                                    <span>
                                      {t.notesPhase3c.checklistProgress(
                                        checklist.done,
                                        checklist.total,
                                      )}
                                    </span>
                                  </Badge>
                                ) : null}
                                {hasLiveMetricTokens(plan.content) ? (
                                  <Badge tone="warm">
                                    <Sparkles className="h-2.5 w-2.5" />
                                    <span>{t.livingNotes.liveChipBadge}</span>
                                  </Badge>
                                ) : null}
                              </div>
                            </div>

                            {editable ? (
                              <div className="flex shrink-0 items-center gap-0.5">
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setEditorState({ mode: 'edit', editingNote: plan });
                                  }}
                                  aria-label={t.notesPlans.editPlanModalTitle}
                                  className="rounded-lg p-1 text-[#64748B] hover:bg-white hover:text-[#111317]"
                                >
                                  <Pencil className="h-3.5 w-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setDeleteError(null);
                                    setDeleteTarget(plan);
                                  }}
                                  aria-label={t.ledgerInteractive.deleteNoteAria(plan.title)}
                                  className="rounded-lg p-1 text-[#64748B] hover:bg-[#FEF2F2] hover:text-[#DC2626]"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            ) : null}
                          </div>

                          {hasLiveMetricTokens(plan.content) ? (
                            <div className="mt-2 max-h-36 overflow-hidden">
                              <NoteDocumentRenderer
                                content={plan.content}
                                compact
                                resolvedMetrics={planLiveMetricsByNoteId[plan.id]?.metrics}
                                staleAlerts={planLiveMetricsByNoteId[plan.id]?.alerts}
                              />
                            </div>
                          ) : (
                            <p className="mt-2 line-clamp-4 whitespace-pre-line text-xs leading-relaxed text-[#475569]">
                              {plan.content}
                            </p>
                          )}

                          <p className="font-num mt-2.5 text-[10px] text-[#94A3B8]">
                            {formatDate(plan.note_date)} ·{' '}
                            {t.notesPlans.authorPrefix(plan.author_display_name)}
                          </p>
                        </NotePreviewTriggerCard>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* LOWER BLOCK — AMAZON / MERCADO LIVRE FACETED NOTES CENTER */}
      <section className="space-y-4 border-t border-[#E2E8F0] pt-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#FFF0E6] text-[#FF5500]">
              <NotebookPen className="h-4 w-4" />
            </div>
            <div>
              <h2 className="font-display text-base font-semibold text-[#111317]">
                {t.notesPlans.notesCenterTitle}
              </h2>
              <p className="font-num text-xs text-[#64748B]">
                {t.notesPlans.notesCenterSubtitle(totalNotes)}
              </p>
            </div>
          </div>

          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            <div className="relative min-w-[220px] flex-1 sm:w-72">
              <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-[#94A3B8]" />
              <input
                type="search"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder={t.notesPlans.searchPlaceholder}
                aria-label={t.notesPlans.searchAria}
                className="qg-input w-full rounded-xl py-2 pr-3 pl-9 text-xs"
              />
            </div>

            <button
              type="button"
              onClick={() => setMobileFiltersOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[#E2E8F0] bg-white px-3 py-2 text-xs font-semibold text-[#111317] hover:bg-[#F9FAFC] lg:hidden"
            >
              <SlidersHorizontal className="h-3.5 w-3.5 text-[#FF5500]" />
              <span>{t.notesPlans.mobileFiltersCta(activeFilterCount)}</span>
            </button>

            {activeFilterCount > 0 ? (
              <button
                type="button"
                onClick={clearAllFilters}
                className="rounded-xl border border-[#FFD8BF] bg-[#FFF8F3] px-3 py-2 text-xs font-semibold text-[#D9480F] hover:bg-[#FFF0E6]"
              >
                {t.notesPlans.clearFiltersCta}
              </button>
            ) : null}
          </div>
        </div>

        {/* Removable Active Filter Chips */}
        {activeFilterCount > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {facetSourceType ? (
              <ActiveFilterChip
                label={`${t.notesPlans.facetSource}: ${t.enums.noteSourceType[facetSourceType]}`}
                onRemove={() => setFacetSourceType('')}
              />
            ) : null}
            {facetHorizon ? (
              <ActiveFilterChip
                label={`${t.notesPlans.facetHorizon}: ${t.enums.noteHorizon[facetHorizon]}`}
                onRemove={() => setFacetHorizon('')}
              />
            ) : null}
            {facetAccountId ? (
              <ActiveFilterChip
                label={`${t.notesPlans.facetAccount}: ${selectedAccountName}`}
                onRemove={() => setFacetAccountId('')}
              />
            ) : null}
            {facetYear !== undefined ? (
              <ActiveFilterChip
                label={`${t.notesPlans.facetYear}: ${facetYear}`}
                onRemove={() => setFacetYear(undefined)}
              />
            ) : null}
            {facetMonth !== undefined ? (
              <ActiveFilterChip
                label={`${t.notesPlans.facetMonth}: ${formatMonthNumber(facetMonth)}`}
                onRemove={() => setFacetMonth(undefined)}
              />
            ) : null}
            {facetCategory ? (
              <ActiveFilterChip
                label={`${t.notesPlans.facetCategory}: ${getCategoryLabel(facetCategory, locale)}`}
                onRemove={() => setFacetCategory('')}
              />
            ) : null}
            {debouncedQuery ? (
              <ActiveFilterChip
                label={`"${debouncedQuery}"`}
                onRemove={() => {
                  setSearchInput('');
                  setDebouncedQuery('');
                }}
              />
            ) : null}
          </div>
        ) : null}

        {/* Desktop Faceted Sidebar + Unified Notes Feed */}
        <div className="flex items-start gap-5">
          {/* Desktop Left Collapsible Facet Sidebar */}
          <aside className="qg-card hidden w-64 shrink-0 rounded-2xl p-4 lg:block">
            <div className="mb-3 flex items-center justify-between border-b border-[#E2E8F0] pb-2.5">
              <div className="flex items-center gap-1.5 text-xs font-bold text-[#111317]">
                <Filter className="h-3.5 w-3.5 text-[#FF5500]" />
                <span>{t.notesPlans.filtersDrawerTitle}</span>
              </div>
              {activeFilterCount > 0 ? (
                <button
                  type="button"
                  onClick={clearAllFilters}
                  className="text-[11px] font-semibold text-[#D9480F] hover:underline"
                >
                  {t.common.clear}
                </button>
              ) : null}
            </div>
            {renderFacetControls()}
          </aside>

          {/* Notes List */}
          <div className="min-w-0 flex-1 space-y-3">
            {loadingNotes && notes.length === 0 ? (
              <div className="qg-card flex h-44 items-center justify-center rounded-2xl text-xs text-[#64748B]">
                {t.notesPlans.loadingNotes}
              </div>
            ) : notes.length === 0 ? (
              <div className="qg-card flex flex-col items-center justify-center rounded-2xl px-6 py-12 text-center">
                <div className="mb-3 rounded-2xl bg-[#FFF0E6] p-3 text-[#FF5500]">
                  <NotebookPen className="h-6 w-6" />
                </div>
                <h3 className="font-display text-sm font-semibold text-[#111317]">
                  {t.notesPlans.emptyNotesTitle}
                </h3>
                <p className="mt-1 max-w-md text-xs text-[#64748B]">
                  {activeFilterCount > 0
                    ? t.notesPlans.emptyNotesFilteredBody
                    : t.notesPlans.emptyNotesInitialBody}
                </p>
                {activeFilterCount > 0 ? (
                  <button
                    type="button"
                    onClick={clearAllFilters}
                    className="mt-4 rounded-xl border border-[#FFD8BF] bg-[#FFF8F3] px-4 py-2 text-xs font-semibold text-[#D9480F] hover:bg-[#FFF0E6]"
                  >
                    {t.notesPlans.clearFiltersCta}
                  </button>
                ) : null}
              </div>
            ) : (
              notes.map((note) => {
                const editable = canModifyNote(note);
                const sourceBadgeLabel =
                  note.source_type === 'plan' && note.horizon
                    ? t.enums.noteHorizonShort[note.horizon]
                    : t.enums.noteSourceType[note.source_type];

                const sourceBadgeTone =
                  note.source_type === 'plan'
                    ? 'orange'
                    : note.source_type === 'transaction'
                      ? 'warm'
                      : note.source_type === 'card'
                        ? 'amber'
                        : 'neutral';

                const SourceIcon =
                  note.source_type === 'plan'
                    ? Compass
                    : note.source_type === 'transaction'
                      ? FileText
                      : note.source_type === 'card'
                        ? CreditCard
                        : NotebookPen;

                const noteFormat = resolveNoteFormat(note);
                const checklist = countChecklistStats(note.content);

                return (
                  <NotePreviewTriggerCard
                    key={note.id}
                    note={note}
                    onOpenEditor={() =>
                      setEditorState({
                        mode: 'edit',
                        editingNote: note,
                        readOnly: !editable,
                      })
                    }
                    className="qg-card rounded-2xl p-4 transition-colors hover:border-[#FFD8BF]"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge tone={sourceBadgeTone}>
                            <SourceIcon className="h-3 w-3" />
                            <span>{sourceBadgeLabel}</span>
                          </Badge>
                          <Badge tone={note.scope === 'family' ? 'orange' : 'neutral'}>
                            {t.enums.noteScope[note.scope]}
                          </Badge>
                          <Badge tone="neutral">
                            {noteFormat === 'document' ? (
                              <FileText className="h-2.5 w-2.5" />
                            ) : (
                              <StickyNote className="h-2.5 w-2.5" />
                            )}
                            <span>
                              {noteFormat === 'document'
                                ? t.notesPhase3c.formatDocument
                                : t.notesPhase3c.formatSticky}
                            </span>
                          </Badge>
                          {note.account_name ? (
                            <Badge tone="neutral">
                              <Landmark className="h-3 w-3 text-[#FF5500]" />
                              <span>{note.account_name}</span>
                            </Badge>
                          ) : null}
                          {note.category ? (
                            <Badge tone="warm">
                              <Tag className="h-2.5 w-2.5" />
                              <span>{getCategoryLabel(note.category, locale)}</span>
                            </Badge>
                          ) : null}
                          {checklist.total > 0 ? (
                            <Badge tone="orange" className="font-num">
                              <CheckSquare className="h-2.5 w-2.5" />
                              <span>
                                {t.notesPhase3c.checklistProgress(
                                  checklist.done,
                                  checklist.total,
                                )}
                              </span>
                            </Badge>
                          ) : null}
                        </div>

                        <h3 className="mt-2 font-display text-sm font-bold text-[#111317]">
                          {note.title}
                        </h3>
                      </div>

                      {editable ? (
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setEditorState({ mode: 'edit', editingNote: note });
                            }}
                            aria-label={t.notesPlans.editNoteModalTitle}
                            className="rounded-lg p-1.5 text-[#64748B] transition-colors hover:bg-[#F1F5F9] hover:text-[#111317]"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setDeleteError(null);
                              setDeleteTarget(note);
                            }}
                            aria-label={t.ledgerInteractive.deleteNoteAria(note.title)}
                            className="rounded-lg p-1.5 text-[#64748B] transition-colors hover:bg-[#FEF2F2] hover:text-[#DC2626]"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ) : null}
                    </div>

                    <p className="mt-2 line-clamp-4 whitespace-pre-line text-xs leading-relaxed text-[#475569]">
                      {note.content}
                    </p>

                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[#F1F5F9] pt-2.5 text-[11px] text-[#64748B]">
                      <span className="inline-flex items-center gap-1 font-num">
                        <Calendar className="h-3 w-3 text-[#94A3B8]" />
                        <span>{formatDate(note.note_date)}</span>
                      </span>
                      <span>{t.notesPlans.authorPrefix(note.author_display_name)}</span>
                    </div>
                  </NotePreviewTriggerCard>
                );
              })
            )}
          </div>
        </div>
      </section>

      {/* Mobile Faceted Filters Slide-Over Drawer */}
      {mobileFiltersOpen ? (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-[#111317]/30 backdrop-blur-[2px] lg:hidden"
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) {
              setMobileFiltersOpen(false);
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={t.notesPlans.filtersDrawerTitle}
            className="qg-drawer-enter flex h-full w-full max-w-[340px] flex-col border-l border-[#E2E8F0] bg-white shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-[#E2E8F0] px-5 py-4">
              <div className="flex items-center gap-2">
                <Filter className="h-4 w-4 text-[#FF5500]" />
                <h2 className="font-display text-sm font-semibold text-[#111317]">
                  {t.notesPlans.filtersDrawerTitle}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setMobileFiltersOpen(false)}
                aria-label={t.common.closeModalAria}
                className="rounded-lg p-1.5 text-[#64748B] hover:bg-[#F1F5F9]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto px-5 py-4">
              {renderFacetControls()}
            </div>
            <div className="flex items-center justify-between gap-2 border-t border-[#E2E8F0] bg-[#F9FAFC] px-5 py-3.5">
              <button
                type="button"
                onClick={clearAllFilters}
                className="rounded-xl border border-[#E2E8F0] bg-white px-3.5 py-2 text-xs font-medium text-[#475569]"
              >
                {t.notesPlans.clearFiltersCta}
              </button>
              <button
                type="button"
                onClick={() => setMobileFiltersOpen(false)}
                className="rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white"
              >
                {t.common.done}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Dedicated Notebook Note / Plan Editor Modal */}
      {editorState ? (
        <NoteEditorModal
          editorState={editorState}
          onClose={() => setEditorState(null)}
          hasFamily={hasFamily}
          defaultScope={
            scopeFilter === 'family' && hasFamily
              ? 'family'
              : activeWorkspace?.type === 'FAMILY' && scopeFilter !== 'personal'
                ? 'family'
                : 'personal'
          }
          personalWorkspaceId={personalWorkspace?.id ?? activeWorkspace?.id ?? ''}
          familyWorkspaceId={familyWorkspace?.id ?? ''}
          accounts={availableAccounts}
          onAutoSaved={handleNoteAutoSaved}
          onSaved={async () => {
            setEditorState(null);
            await handleRefreshAll();
          }}
        />
      ) : null}

      {/* Global ConfirmDeleteModal */}
      <ConfirmDeleteModal
        isOpen={Boolean(deleteTarget)}
        onClose={() => {
          setDeleteTarget(null);
          setDeleteError(null);
        }}
        onConfirm={handleConfirmDelete}
        title={
          deleteTarget?.source_type === 'plan'
            ? t.confirmDelete.planTitle
            : t.confirmDelete.noteTitle
        }
        itemSummary={deleteTarget ? deleteTarget.title : null}
        impactWarning={
          deleteTarget?.source_type === 'plan'
            ? t.confirmDelete.planImpact
            : t.confirmDelete.noteImpact
        }
        errorMessage={deleteError}
        isBusy={deleting}
      />
    </div>
  );
}

function FacetAccordion({
  title,
  isOpen,
  onToggle,
  children,
}: {
  title: string;
  isOpen: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <div className="border-b border-[#F1F5F9] pb-3 last:border-b-0 last:pb-0">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={isOpen}
        className="flex w-full items-center justify-between gap-2 py-1 text-left text-[11px] font-bold uppercase tracking-wider text-[#64748B] hover:text-[#111317]"
      >
        <span>{title}</span>
        {isOpen ? (
          <ChevronDown className="h-3.5 w-3.5 text-[#94A3B8]" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 text-[#94A3B8]" />
        )}
      </button>
      {isOpen ? <div className="mt-1.5 space-y-1">{children}</div> : null}
    </div>
  );
}

function FacetOptionRow({
  label,
  count,
  active,
  onClick,
}: {
  label: string;
  count: number;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors ${
        active
          ? 'bg-[#FFF0E6] font-semibold text-[#D9480F]'
          : 'text-[#475569] hover:bg-[#F9FAFC] hover:text-[#111317]'
      }`}
    >
      <span className="truncate">{label}</span>
      <span
        className={`font-num shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${
          active ? 'bg-[#FF5500] text-white' : 'bg-[#F1F5F9] text-[#64748B]'
        }`}
      >
        {count}
      </span>
    </button>
  );
}

function ActiveFilterChip({
  label,
  onRemove,
}: {
  label: string;
  onRemove: () => void;
}) {
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-[#FFD8BF] bg-[#FFF0E6] py-1 pr-2 pl-2.5 text-[11px] font-semibold text-[#D9480F]">
      <span>{label}</span>
      <button
        type="button"
        onClick={onRemove}
        className="rounded-full p-0.5 hover:bg-[#FFD8BF]/60"
      >
        <X className="h-3 w-3" />
      </button>
    </span>
  );
}
