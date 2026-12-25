import {
  AlertTriangle,
  CheckCircle2,
  CheckSquare,
  Clock,
  Eye,
  FileText,
  Heading2,
  List,
  PenLine,
  RefreshCw,
  Save,
  Sparkles,
  StickyNote,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import { api } from '../../api/client';
import {
  MAX_NOTE_CONTENT_LENGTH,
  type Account,
  type NoteDriftAlert,
  type NoteFormat,
  type NoteHorizon,
  type NoteItem,
  type NoteScope,
  type ResolvedNoteMetric,
} from '../../api/types';
import { Badge } from '../../components/Badge';
import { useI18n } from '../../i18n/I18nContext';
import { LEDGER_CATEGORIES, getCategoryLabel } from '../../lib/categories';
import { getTodayIsoDate } from '../../lib/dates';
import {
  countChecklistStats,
  formatLocalizedTimestamp,
  hasLiveMetricTokens,
  resolveNoteFormat,
  toggleChecklistItemAtLine,
} from '../../lib/noteDocument';
import { MetricPickerPopover } from './LivingMetricChip';
import { NoteDocumentRenderer } from './NotePreviewCard';

export interface NoteEditorState {
  mode: 'create-free' | 'create-plan' | 'edit';
  initialHorizon?: NoteHorizon;
  editingNote?: NoteItem;
  readOnly?: boolean;
}

export interface NoteEditorModalProps {
  editorState: NoteEditorState;
  onClose: () => void;
  hasFamily: boolean;
  defaultScope: NoteScope;
  personalWorkspaceId: string;
  familyWorkspaceId: string;
  accounts: Account[];
  onSaved: () => Promise<void>;
  onAutoSaved?: (updated: NoteItem) => void;
}

const AUTO_SAVE_DEBOUNCE_MS = 1400;

export function NoteEditorModal({
  editorState,
  onClose,
  hasFamily,
  defaultScope,
  personalWorkspaceId,
  familyWorkspaceId,
  accounts,
  onSaved,
  onAutoSaved,
}: NoteEditorModalProps) {
  const { locale, t, formatApiError } = useI18n();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const isEdit = editorState.mode === 'edit' && Boolean(editorState.editingNote);
  const editing = editorState.editingNote;
  const isReadOnly = Boolean(editorState.readOnly);
  const isPlan =
    editorState.mode === 'create-plan' || editing?.source_type === 'plan';

  const initialFormat: NoteFormat = editing
    ? resolveNoteFormat(editing)
    : isPlan
      ? 'document'
      : 'sticky';

  const [scope, setScope] = useState<NoteScope>(editing?.scope ?? defaultScope);
  const [horizon, setHorizon] = useState<NoteHorizon>(
    editing?.horizon ?? editorState.initialHorizon ?? '1y',
  );
  const [format, setFormat] = useState<NoteFormat>(initialFormat);
  const [viewMode, setViewMode] = useState<'write' | 'preview'>(
    isReadOnly ? 'preview' : 'write',
  );

  const [title, setTitle] = useState(editing?.title ?? '');
  const [content, setContent] = useState(editing?.content ?? '');
  const [noteDate, setNoteDate] = useState(editing?.note_date ?? getTodayIsoDate());
  const [category, setCategory] = useState(editing?.category ?? '');
  const [accountId, setAccountId] = useState(editing?.account_id ?? '');

  const [saving, setSaving] = useState(false);
  const [autoSaveStatus, setAutoSaveStatus] = useState<
    'idle' | 'dirty' | 'saving' | 'saved'
  >('idle');
  const [lastUpdatedAt, setLastUpdatedAt] = useState<string | null>(
    editing?.updated_at ?? null,
  );
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Phase 12A Living Financial Notes: slash/toolbar metric picker & live resolved chips
  const [metricPickerOpen, setMetricPickerOpen] = useState(false);
  const [resolvedMetricsMap, setResolvedMetricsMap] = useState<Record<string, ResolvedNoteMetric>>(
    {},
  );
  const [staleAlerts, setStaleAlerts] = useState<NoteDriftAlert[]>([]);
  const [resolvingMetrics, setResolvingMetrics] = useState(false);

  // Track last persisted snapshot so debounced auto-save only fires on real changes
  const lastSavedSnapshotRef = useRef<string>(
    editing
      ? JSON.stringify({
          title: editing.title,
          content: editing.content,
          format: resolveNoteFormat(editing),
          category: editing.category ?? '',
          noteDate: editing.note_date,
          horizon: editing.horizon ?? '1y',
        })
      : '',
  );
  const autoSaveTimerRef = useRef<number | null>(null);
  const isSubmittingRef = useRef(false);

  const targetWorkspaceId =
    scope === 'family' ? familyWorkspaceId : personalWorkspaceId;

  const filteredAccounts = useMemo(
    () =>
      accounts.filter((a) => {
        if (a.workspace_id !== targetWorkspaceId) {
          return false;
        }
        if (scope === 'family' && a.visibility === 'PRIVATE') {
          return false;
        }
        return true;
      }),
    [accounts, targetWorkspaceId, scope],
  );

  // Escape key closes editor cleanly
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const currentSnapshot = useMemo(
    () =>
      JSON.stringify({
        title: title.trim(),
        content: content.trim(),
        format,
        category,
        noteDate,
        horizon,
      }),
    [title, content, format, category, noteDate, horizon],
  );

  // Debounced auto-save for existing editable notes
  useEffect(() => {
    if (!isEdit || !editing || isReadOnly) {
      return undefined;
    }

    if (currentSnapshot === lastSavedSnapshotRef.current) {
      return undefined;
    }

    const trimmedTitle = title.trim();
    const trimmedContent = content.trim();
    if (
      !trimmedTitle ||
      !trimmedContent ||
      trimmedContent.length > MAX_NOTE_CONTENT_LENGTH
    ) {
      setAutoSaveStatus('dirty');
      return undefined;
    }

    setAutoSaveStatus('dirty');

    autoSaveTimerRef.current = window.setTimeout(() => {
      if (isSubmittingRef.current) {
        return;
      }
      void (async () => {
        setAutoSaveStatus('saving');
        setErrorMsg(null);
        try {
          const updated = await api.updateNote(editing.id, {
            title: trimmedTitle,
            content: trimmedContent,
            format,
            category: category || null,
            note_date: noteDate,
            ...(editing.source_type === 'plan' ? { horizon } : {}),
          });
          lastSavedSnapshotRef.current = currentSnapshot;
          setLastUpdatedAt(updated.updated_at);
          setAutoSaveStatus('saved');
          onAutoSaved?.(updated);
        } catch (err) {
          setAutoSaveStatus('dirty');
          setErrorMsg(formatApiError(err));
        }
      })();
    }, AUTO_SAVE_DEBOUNCE_MS);

    return () => {
      if (autoSaveTimerRef.current !== null) {
        window.clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
      }
    };
  }, [
    isEdit,
    editing,
    isReadOnly,
    currentSnapshot,
    title,
    content,
    format,
    category,
    noteDate,
    horizon,
    onAutoSaved,
    formatApiError,
  ]);

  const insertSnippet = useCallback((prefix: string) => {
    const el = textareaRef.current;
    setContent((prev) => {
      if (!el) {
        const sep = prev.length > 0 && !prev.endsWith('\n') ? '\n' : '';
        return `${prev}${sep}${prefix}`;
      }
      const start = el.selectionStart ?? prev.length;
      const end = el.selectionEnd ?? prev.length;
      const before = prev.slice(0, start);
      const selected = prev.slice(start, end);
      const after = prev.slice(end);
      const needsNewline = before.length > 0 && !before.endsWith('\n');
      const insertion = `${needsNewline ? '\n' : ''}${prefix}${selected}`;
      const next = `${before}${insertion}${after}`;
      const nextCursor = before.length + insertion.length;

      requestAnimationFrame(() => {
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      });
      return next;
    });
  }, []);

  const insertMetricToken = useCallback((token: string) => {
    const el = textareaRef.current;
    setContent((prev) => {
      if (!el) {
        const sep = prev.length > 0 && !/\s$/.test(prev) ? ' ' : '';
        return `${prev}${sep}${token}`;
      }
      const start = el.selectionStart ?? prev.length;
      const end = el.selectionEnd ?? prev.length;
      let before = prev.slice(0, start);
      const after = prev.slice(end);
      // Replace trailing `/metric` slash trigger cleanly if present
      if (before.endsWith('/metric')) {
        before = before.slice(0, -'/metric'.length);
      }
      const next = `${before}${token}${after}`;
      const nextCursor = before.length + token.length;
      requestAnimationFrame(() => {
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      });
      return next;
    });
    setMetricPickerOpen(false);
  }, []);

  // Resolve embedded live metric tokens cleanly whenever content has tokens
  const contentHasLiveTokens = useMemo(() => hasLiveMetricTokens(content), [content]);

  useEffect(() => {
    if (!contentHasLiveTokens || !targetWorkspaceId) {
      setResolvedMetricsMap({});
      setStaleAlerts([]);
      return undefined;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setResolvingMetrics(true);
      api
        .resolveNoteMetrics({
          workspace_id: targetWorkspaceId,
          scope,
          content,
        })
        .then((res) => {
          if (!cancelled) {
            const map: Record<string, ResolvedNoteMetric> = {};
            for (const m of res.metrics) {
              map[m.token] = m;
            }
            setResolvedMetricsMap(map);
            setStaleAlerts(res.stale_alerts);
          }
        })
        .catch(() => {
          // Keep existing resolved map on transient error
        })
        .finally(() => {
          if (!cancelled) {
            setResolvingMetrics(false);
          }
        });
    }, 240);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [contentHasLiveTokens, targetWorkspaceId, scope, content]);

  const handleToggleChecklistLine = useCallback(
    (lineIndex: number) => {
      if (isReadOnly) {
        return;
      }
      setContent((prev) => toggleChecklistItemAtLine(prev, lineIndex));
    },
    [isReadOnly],
  );

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (isReadOnly) {
      onClose();
      return;
    }

    setErrorMsg(null);

    if (autoSaveTimerRef.current !== null) {
      window.clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }

    const trimmedTitle = title.trim();
    const trimmedContent = content.trim();
    if (!trimmedTitle) {
      setErrorMsg(t.notesPlans.errTitleRequired);
      return;
    }
    if (!trimmedContent) {
      setErrorMsg(t.notesPlans.errContentRequired);
      return;
    }
    if (trimmedContent.length > MAX_NOTE_CONTENT_LENGTH) {
      setErrorMsg(t.notesPhase3c.errContentTooLong(MAX_NOTE_CONTENT_LENGTH));
      return;
    }

    isSubmittingRef.current = true;
    setSaving(true);
    try {
      if (isEdit && editing) {
        const updated = await api.updateNote(editing.id, {
          title: trimmedTitle,
          content: trimmedContent,
          format,
          category: category || null,
          note_date: noteDate,
          ...(editing.source_type === 'plan' ? { horizon } : {}),
        });
        lastSavedSnapshotRef.current = currentSnapshot;
        setLastUpdatedAt(updated.updated_at);
      } else {
        if (scope === 'family' && !familyWorkspaceId) {
          setErrorMsg(t.notesPlans.errNoFamilyWorkspace);
          setSaving(false);
          isSubmittingRef.current = false;
          return;
        }
        await api.createNote({
          workspace_id: targetWorkspaceId,
          scope,
          source_type: isPlan ? 'plan' : 'free',
          format,
          ...(isPlan ? { horizon } : {}),
          account_id:
            accountId && filteredAccounts.some((a) => a.id === accountId)
              ? accountId
              : null,
          category: category || null,
          note_date: noteDate,
          title: trimmedTitle,
          content: trimmedContent,
        });
      }
      await onSaved();
    } catch (err) {
      setErrorMsg(formatApiError(err));
    } finally {
      setSaving(false);
      isSubmittingRef.current = false;
    }
  };

  const checklistStats = useMemo(() => countChecklistStats(content), [content]);
  const charCount = content.length;
  const isNearLimit = charCount >= MAX_NOTE_CONTENT_LENGTH * 0.9;
  const isOverLimit = charCount > MAX_NOTE_CONTENT_LENGTH;

  const modalTitle = isEdit
    ? isPlan
      ? t.notesPlans.editPlanModalTitle
      : t.notesPlans.editNoteModalTitle
    : isPlan
      ? t.notesPlans.createPlanModalTitle
      : t.notesPlans.createNoteModalTitle;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B0D11]/45 p-3 backdrop-blur-xs sm:p-5"
      role="dialog"
      aria-modal="true"
      aria-labelledby="dedicated-note-editor-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className={`qg-card-elevated qg-modal-enter flex max-h-[92vh] w-full flex-col overflow-hidden rounded-2xl transition-all ${
          format === 'document' ? 'max-w-3xl' : 'max-w-xl'
        }`}
      >
        {/* Dedicated Notebook Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-4 sm:px-6">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent-primary)]">
              {format === 'document' ? (
                <FileText className="h-4.5 w-4.5" />
              ) : (
                <StickyNote className="h-4.5 w-4.5" />
              )}
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2
                  id="dedicated-note-editor-title"
                  className="truncate font-display text-base font-bold text-[var(--text-primary)]"
                >
                  {modalTitle}
                </h2>
                {isReadOnly ? (
                  <Badge tone="neutral">{t.notesPhase3c.readOnlyBadge}</Badge>
                ) : null}
              </div>

              <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-secondary)]">
                {lastUpdatedAt ? (
                  <span className="font-num inline-flex items-center gap-1">
                    <Clock className="h-3 w-3" />
                    {t.notesPhase3c.lastUpdatedAt(
                      formatLocalizedTimestamp(lastUpdatedAt, locale),
                    )}
                  </span>
                ) : null}

                {isEdit && !isReadOnly && autoSaveStatus === 'saving' ? (
                  <span className="inline-flex items-center gap-1 font-medium text-[var(--accent-burnt)]">
                    <RefreshCw className="h-3 w-3 animate-spin" />
                    {t.notesPhase3c.autoSaving}
                  </span>
                ) : isEdit && !isReadOnly && autoSaveStatus === 'saved' ? (
                  <span className="inline-flex items-center gap-1 font-medium text-[var(--accent-burnt)]">
                    <CheckCircle2 className="h-3 w-3" />
                    {t.notesPhase3c.autoSaved}
                  </span>
                ) : isEdit && !isReadOnly && autoSaveStatus === 'dirty' ? (
                  <span className="text-[var(--text-secondary)]">
                    · {t.notesPhase3c.unsavedChanges}
                  </span>
                ) : null}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {/* Format Switcher: Sticky Note vs Long Document */}
            {!isReadOnly ? (
              <div
                role="group"
                aria-label={t.notesPhase3c.formatLabel}
                className="inline-flex rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-0.5 text-[11px] font-semibold"
              >
                <button
                  type="button"
                  onClick={() => {
                    setFormat('sticky');
                    setViewMode('write');
                  }}
                  aria-pressed={format === 'sticky'}
                  className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 transition-all ${
                    format === 'sticky'
                      ? 'bg-[var(--bg-surface)] text-[var(--accent-primary)] shadow-xs'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <StickyNote className="h-3 w-3" />
                  <span>{t.notesPhase3c.formatSticky}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setFormat('document')}
                  aria-pressed={format === 'document'}
                  className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 transition-all ${
                    format === 'document'
                      ? 'bg-[var(--bg-surface)] text-[var(--accent-primary)] shadow-xs'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <FileText className="h-3 w-3" />
                  <span>{t.notesPhase3c.formatDocument}</span>
                </button>
              </div>
            ) : null}

            <button
              type="button"
              onClick={onClose}
              aria-label={t.common.closeModalAria}
              className="rounded-lg p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Notebook Body */}
        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="flex flex-1 flex-col overflow-hidden"
        >
          <div className="flex-1 space-y-4 overflow-y-auto px-5 py-5 sm:px-6">
            {errorMsg ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-xl border border-red-200 bg-[#FEF2F2] px-3.5 py-2.5 text-xs text-[#DC2626]"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{errorMsg}</span>
              </div>
            ) : null}

            {/* Metadata Controls Strip */}
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {!isEdit && hasFamily && !isReadOnly ? (
                <div>
                  <span className="mb-1 block text-[11px] font-semibold text-[var(--text-secondary)]">
                    {t.notesPlans.noteScopeLabel}
                  </span>
                  <div className="grid grid-cols-2 gap-1.5">
                    {(['personal', 'family'] as const).map((sc) => (
                      <button
                        key={sc}
                        type="button"
                        onClick={() => {
                          setScope(sc);
                          setAccountId('');
                        }}
                        className={`rounded-xl border py-1.5 text-xs font-semibold transition-colors ${
                          scope === sc
                            ? 'border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-burnt)]'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-app)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {t.enums.noteScope[sc]}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              {isPlan ? (
                <div>
                  <label
                    htmlFor="note-editor-horizon"
                    className="mb-1 block text-[11px] font-semibold text-[var(--text-secondary)]"
                  >
                    {t.notesPlans.noteHorizonLabel}
                  </label>
                  <select
                    id="note-editor-horizon"
                    disabled={isReadOnly}
                    value={horizon}
                    onChange={(e) => setHorizon(e.target.value as NoteHorizon)}
                    className="qg-input w-full rounded-xl px-3 py-1.5 text-xs disabled:opacity-65"
                  >
                    <option value="1y">{t.enums.noteHorizon['1y']}</option>
                    <option value="5y">{t.enums.noteHorizon['5y']}</option>
                    <option value="10y">{t.enums.noteHorizon['10y']}</option>
                  </select>
                </div>
              ) : null}

              <div>
                <label
                  htmlFor="note-editor-date"
                  className="mb-1 block text-[11px] font-semibold text-[var(--text-secondary)]"
                >
                  {t.notesPlans.noteDateLabel}
                </label>
                <input
                  id="note-editor-date"
                  type="date"
                  required
                  disabled={isReadOnly}
                  value={noteDate}
                  onChange={(e) => setNoteDate(e.target.value)}
                  className="qg-input font-num w-full rounded-xl px-3 py-1.5 text-xs disabled:opacity-65"
                />
              </div>

              <div>
                <label
                  htmlFor="note-editor-category"
                  className="mb-1 block text-[11px] font-semibold text-[var(--text-secondary)]"
                >
                  {t.notesPlans.noteCategoryLabel}
                </label>
                <select
                  id="note-editor-category"
                  disabled={isReadOnly}
                  value={category}
                  onChange={(e) => setCategory(e.target.value)}
                  className="qg-input w-full rounded-xl px-3 py-1.5 text-xs disabled:opacity-65"
                >
                  <option value="">{t.ledgerInteractive.uncategorizedOption}</option>
                  {LEDGER_CATEGORIES.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {getCategoryLabel(cat.id, locale)}
                    </option>
                  ))}
                </select>
              </div>

              {!isEdit && !isReadOnly && filteredAccounts.length > 0 ? (
                <div>
                  <label
                    htmlFor="note-editor-account"
                    className="mb-1 block text-[11px] font-semibold text-[var(--text-secondary)]"
                  >
                    {t.notesPlans.noteAccountLabel}
                  </label>
                  <select
                    id="note-editor-account"
                    value={accountId}
                    onChange={(e) => setAccountId(e.target.value)}
                    className="qg-input w-full rounded-xl px-3 py-1.5 text-xs"
                  >
                    <option value="">{t.notesPlans.noAccountOption}</option>
                    {filteredAccounts.map((acct) => (
                      <option key={acct.id} value={acct.id}>
                        {acct.name} ({acct.currency})
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}
            </div>

            {/* Clean Notebook Sheet */}
            <div className="qg-well space-y-3 rounded-2xl p-4 sm:p-5">
              {/* Title Input */}
              <div>
                <label htmlFor="note-editor-title" className="sr-only">
                  {t.notesPlans.noteTitleLabel}
                </label>
                <input
                  id="note-editor-title"
                  type="text"
                  required
                  readOnly={isReadOnly}
                  maxLength={140}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder={t.notesPlans.noteTitlePlaceholder}
                  className="w-full border-b border-[var(--border-subtle)] bg-transparent pb-2.5 font-display text-lg font-bold tracking-tight text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)] focus:border-[var(--accent-primary)]"
                />
              </div>

              {/* Document Formatting Toolbar, Live Metric Picker & Write/Preview Switcher */}
              {format === 'document' || !isReadOnly || contentHasLiveTokens ? (
                <div className="space-y-2 border-b border-[var(--border-subtle)] pb-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    {!isReadOnly && viewMode === 'write' ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {format === 'document' ? (
                          <>
                            <button
                              type="button"
                              onClick={() => insertSnippet('## ')}
                              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--accent-primary)] hover:text-[var(--accent-primary)]"
                            >
                              <Heading2 className="h-3.5 w-3.5" />
                              <span>{t.notesPhase3c.toolbarHeading}</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => insertSnippet('- ')}
                              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--accent-primary)] hover:text-[var(--accent-primary)]"
                            >
                              <List className="h-3.5 w-3.5" />
                              <span>{t.notesPhase3c.toolbarBullet}</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => insertSnippet('- [ ] ')}
                              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--accent-primary)] hover:text-[var(--accent-primary)]"
                            >
                              <CheckSquare className="h-3.5 w-3.5" />
                              <span>{t.notesPhase3c.toolbarChecklist}</span>
                            </button>
                          </>
                        ) : null}

                        {targetWorkspaceId ? (
                          <button
                            type="button"
                            onClick={() => setMetricPickerOpen((v) => !v)}
                            className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                              metricPickerOpen
                                ? 'border-[#FF5500] bg-[#FF5500] text-white'
                                : 'border-[#FFD8BF] bg-[var(--accent-soft)] text-[var(--accent-burnt)] hover:border-[#FF5500]'
                            }`}
                          >
                            <Sparkles className="h-3.5 w-3.5" />
                            <span>{t.livingNotes.insertMetricBtn}</span>
                          </button>
                        ) : null}
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                        {checklistStats.total > 0 ? (
                          <Badge tone="orange" className="font-num">
                            <CheckSquare className="h-3 w-3" />
                            <span>
                              {t.notesPhase3c.checklistProgress(
                                checklistStats.done,
                                checklistStats.total,
                              )}
                            </span>
                          </Badge>
                        ) : null}
                        {contentHasLiveTokens ? (
                          <Badge tone="warm">
                            <Sparkles className="h-3 w-3" />
                            <span>
                              {resolvingMetrics
                                ? t.livingNotes.loadingMetrics
                                : t.livingNotes.liveTokenCount(
                                    Object.keys(resolvedMetricsMap).length,
                                  )}
                            </span>
                          </Badge>
                        ) : null}
                      </div>
                    )}

                    {!isReadOnly && (format === 'document' || contentHasLiveTokens) ? (
                      <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5 text-[11px] font-semibold">
                        <button
                          type="button"
                          onClick={() => setViewMode('write')}
                          aria-pressed={viewMode === 'write'}
                          className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 transition-colors ${
                            viewMode === 'write'
                              ? 'bg-[var(--accent-primary)] text-white'
                              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          <PenLine className="h-3 w-3" />
                          <span>{t.notesPhase3c.modeWrite}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setMetricPickerOpen(false);
                            setViewMode('preview');
                          }}
                          aria-pressed={viewMode === 'preview'}
                          className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 transition-colors ${
                            viewMode === 'preview'
                              ? 'bg-[var(--accent-primary)] text-white'
                              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          <Eye className="h-3 w-3" />
                          <span>{t.notesPhase3c.modePreview}</span>
                        </button>
                      </div>
                    ) : null}
                  </div>

                  {metricPickerOpen && !isReadOnly && targetWorkspaceId ? (
                    <MetricPickerPopover
                      workspaceId={targetWorkspaceId}
                      scope={scope}
                      onSelectToken={insertMetricToken}
                      onClose={() => setMetricPickerOpen(false)}
                    />
                  ) : null}
                </div>
              ) : null}

              {/* Content Area: Write Textarea OR Live Zero-XSS Interactive Preview */}
              {(format === 'document' || contentHasLiveTokens) &&
              (viewMode === 'preview' || isReadOnly) ? (
                <div className="min-h-[260px] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                  <NoteDocumentRenderer
                    content={content}
                    interactive={!isReadOnly}
                    onToggleChecklist={handleToggleChecklistLine}
                    resolvedMetrics={resolvedMetricsMap}
                    staleAlerts={staleAlerts}
                  />
                </div>
              ) : (
                <div>
                  <label htmlFor="note-editor-content" className="sr-only">
                    {t.notesPlans.noteContentLabel}
                  </label>
                  <textarea
                    ref={textareaRef}
                    id="note-editor-content"
                    rows={format === 'document' ? 14 : 6}
                    required
                    readOnly={isReadOnly}
                    maxLength={MAX_NOTE_CONTENT_LENGTH}
                    value={content}
                    onChange={(e) => {
                      const nextVal = e.target.value;
                      setContent(nextVal);
                      const cursor = e.target.selectionStart ?? nextVal.length;
                      if (
                        !isReadOnly &&
                        targetWorkspaceId &&
                        nextVal.slice(Math.max(0, cursor - 7), cursor) === '/metric'
                      ) {
                        setMetricPickerOpen(true);
                      }
                    }}
                    placeholder={
                      format === 'document'
                        ? t.notesPhase3c.documentContentPlaceholder
                        : t.notesPhase3c.stickyContentPlaceholder
                    }
                    className={`qg-input w-full resize-y rounded-xl px-3.5 py-3 leading-relaxed ${
                      format === 'document' ? 'min-h-[260px] text-sm' : 'min-h-[132px] text-xs'
                    }`}
                  />
                </div>
              )}

              {/* Footer stats inside sheet */}
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
                <span>
                  {checklistStats.total > 0 && viewMode === 'write'
                    ? t.notesPhase3c.checklistProgress(
                        checklistStats.done,
                        checklistStats.total,
                      )
                    : ''}
                </span>
                <span
                  className={`font-num font-medium ${
                    isOverLimit
                      ? 'text-[var(--danger-primary)]'
                      : isNearLimit
                        ? 'text-[var(--accent-burnt)]'
                        : 'text-[var(--text-secondary)]'
                  }`}
                >
                  {t.notesPhase3c.charsCounter(charCount, MAX_NOTE_CONTENT_LENGTH)}
                </span>
              </div>
            </div>
          </div>

          {/* Dedicated Modal Footer */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-3.5 sm:px-6">
            <span className="text-[11px] text-[var(--text-secondary)]">
              {editing?.author_display_name
                ? t.notesPlans.authorPrefix(editing.author_display_name)
                : ''}
            </span>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={onClose}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
              >
                {isReadOnly ? t.common.done : t.common.cancel}
              </button>

              {!isReadOnly ? (
                <button
                  type="submit"
                  disabled={saving || isOverLimit}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-primary)] px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-[var(--accent-primary-hover)] disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <Save className="h-3.5 w-3.5" />
                  <span>
                    {saving ? t.notesPlans.savingNoteCta : t.notesPlans.saveNoteCta}
                  </span>
                </button>
              ) : null}
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
