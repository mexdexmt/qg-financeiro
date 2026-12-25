import {
  Calendar,
  Check,
  ExternalLink,
  FileText,
  StickyNote,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { api } from '../../api/client';
import {
  NOTE_PREVIEW_DELAY_MS,
  NOTE_PREVIEW_INDICATOR_DELAY_MS,
  type NoteDriftAlert,
  type NoteItem,
  type ResolvedNoteMetric,
} from '../../api/types';
import { Badge } from '../../components/Badge';
import { useI18n } from '../../i18n/I18nContext';
import { getCategoryLabel } from '../../lib/categories';
import {
  formatLocalizedTimestamp,
  hasLiveMetricTokens,
  parseInlineMetricSegments,
  parseNoteDocumentBlocks,
  resolveNoteFormat,
} from '../../lib/noteDocument';
import { LivingMetricChip, LivingNoteDriftCallouts } from './LivingMetricChip';

const TOUCH_MOVE_CANCEL_PX = 10;

export interface NoteDocumentRendererProps {
  content: string;
  interactive?: boolean;
  onToggleChecklist?: (lineIndex: number) => void;
  compact?: boolean;
  resolvedMetrics?: Record<string, ResolvedNoteMetric>;
  staleAlerts?: readonly NoteDriftAlert[];
}

function renderInlineSegments(
  text: string,
  resolvedMetrics: Record<string, ResolvedNoteMetric> | undefined,
  compact: boolean,
): ReactNode {
  const segments = parseInlineMetricSegments(text);
  if (segments.length === 1 && segments[0]?.kind === 'text') {
    return text;
  }
  return segments.map((seg, idx) => {
    if (seg.kind === 'text') {
      return <span key={`txt-${idx}`}>{seg.text}</span>;
    }
    return (
      <LivingMetricChip
        key={`chip-${idx}-${seg.canonicalToken}`}
        canonicalToken={seg.canonicalToken}
        metric={resolvedMetrics?.[seg.canonicalToken]}
        compact={compact}
      />
    );
  });
}

/**
 * Pure React zero-XSS structured renderer for long financial plan documents.
 * Renders headings, bullet lists, interactive checklists, inline live metric chips,
 * and paragraphs strictly as escaped React nodes.
 */
export function NoteDocumentRenderer({
  content,
  interactive = false,
  onToggleChecklist,
  compact = false,
  resolvedMetrics,
  staleAlerts,
}: NoteDocumentRendererProps) {
  const { t } = useI18n();
  const blocks = useMemo(() => parseNoteDocumentBlocks(content), [content]);

  if (!content.trim()) {
    return (
      <p className="text-xs italic text-[var(--text-secondary)]">
        {t.notesPhase3c.previewEmptyDocument}
      </p>
    );
  }

  return (
    <div className={compact ? 'space-y-1.5 text-xs' : 'space-y-2 text-sm'}>
      {staleAlerts && staleAlerts.length > 0 ? (
        <LivingNoteDriftCallouts alerts={staleAlerts} compact={compact} />
      ) : null}
      {blocks.map((block) => {
        if (block.kind === 'spacer') {
          return <div key={`sp-${block.lineIndex}`} className={compact ? 'h-1' : 'h-2'} />;
        }

        if (block.kind === 'heading') {
          if (block.level === 1) {
            return (
              <h3
                key={`h1-${block.lineIndex}`}
                className={`font-display font-bold tracking-tight text-[var(--text-primary)] ${
                  compact ? 'pt-1 text-sm' : 'pt-2 text-base'
                }`}
              >
                {renderInlineSegments(block.text, resolvedMetrics, compact)}
              </h3>
            );
          }
          if (block.level === 2) {
            return (
              <h4
                key={`h2-${block.lineIndex}`}
                className={`font-display font-bold text-[var(--text-primary)] ${
                  compact ? 'pt-1 text-xs' : 'pt-1.5 text-sm'
                }`}
              >
                {renderInlineSegments(block.text, resolvedMetrics, compact)}
              </h4>
            );
          }
          return (
            <h5
              key={`h3-${block.lineIndex}`}
              className="font-display pt-0.5 text-xs font-semibold uppercase tracking-wide text-[var(--accent-burnt)]"
            >
              {renderInlineSegments(block.text, resolvedMetrics, compact)}
            </h5>
          );
        }

        if (block.kind === 'checklist') {
          return (
            <div
              key={`chk-${block.lineIndex}`}
              className="flex items-start gap-2.5 leading-relaxed"
            >
              {interactive && onToggleChecklist ? (
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={block.checked}
                  onClick={() => onToggleChecklist(block.lineIndex)}
                  className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors ${
                    block.checked
                      ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)] text-white'
                      : 'border-[var(--border-strong)] bg-[var(--bg-surface)] hover:border-[var(--accent-primary)]'
                  }`}
                >
                  {block.checked ? <Check className="h-3 w-3 stroke-[3]" /> : null}
                </button>
              ) : (
                <span
                  aria-hidden="true"
                  className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                    block.checked
                      ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)] text-white'
                      : 'border-[var(--border-strong)] bg-[var(--bg-surface)]'
                  }`}
                >
                  {block.checked ? <Check className="h-3 w-3 stroke-[3]" /> : null}
                </span>
              )}
              <span
                className={
                  block.checked
                    ? 'text-[var(--text-secondary)] line-through'
                    : 'text-[var(--text-primary)]'
                }
              >
                {renderInlineSegments(block.text, resolvedMetrics, compact)}
              </span>
            </div>
          );
        }

        if (block.kind === 'bullet') {
          return (
            <div
              key={`bul-${block.lineIndex}`}
              className="flex items-start gap-2 leading-relaxed text-[var(--text-primary)]"
            >
              <span
                aria-hidden="true"
                className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent-primary)]"
              />
              <span>{renderInlineSegments(block.text, resolvedMetrics, compact)}</span>
            </div>
          );
        }

        return (
          <p
            key={`p-${block.lineIndex}`}
            className="whitespace-pre-wrap leading-relaxed text-[var(--text-secondary)]"
          >
            {renderInlineSegments(block.text, resolvedMetrics, compact)}
          </p>
        );
      })}
    </div>
  );
}

interface PreviewPosition {
  top: number;
  left: number;
  isSheet: boolean;
}

export interface NotePreviewTriggerCardProps {
  note: NoteItem;
  onOpenEditor: () => void;
  className?: string;
  children: ReactNode;
}

/**
 * Interactive note card container with:
 * - Click-to-open dedicated NoteEditorModal
 * - 5-second desktop hover preview (NOTE_PREVIEW_DELAY_MS = 5000) with Escape / pointer-leave dismiss
 * - 5-second mobile touch long-press preview blocking native context menu & text selection while holding
 * - Subtle orange corner progress indicator starting after 1,000ms (NOTE_PREVIEW_INDICATOR_DELAY_MS)
 */
export function NotePreviewTriggerCard({
  note,
  onOpenEditor,
  className = '',
  children,
}: NotePreviewTriggerCardProps) {
  const { locale, t, formatDate } = useI18n();
  const cardRef = useRef<HTMLElement | null>(null);

  const indicatorTimerRef = useRef<number | null>(null);
  const previewTimerRef = useRef<number | null>(null);
  const hoverGraceTimerRef = useRef<number | null>(null);

  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const suppressNextClickRef = useRef(false);

  const [isCharging, setIsCharging] = useState(false);
  const [isHoldingTouch, setIsHoldingTouch] = useState(false);
  const [isPreviewOpen, setIsPreviewOpen] = useState(false);
  const [previewPos, setPreviewPos] = useState<PreviewPosition>({
    top: 80,
    left: 24,
    isSheet: false,
  });

  const clearTimers = useCallback(() => {
    if (indicatorTimerRef.current !== null) {
      window.clearTimeout(indicatorTimerRef.current);
      indicatorTimerRef.current = null;
    }
    if (previewTimerRef.current !== null) {
      window.clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
    if (hoverGraceTimerRef.current !== null) {
      window.clearTimeout(hoverGraceTimerRef.current);
      hoverGraceTimerRef.current = null;
    }
  }, []);

  const closePreview = useCallback(() => {
    clearTimers();
    setIsCharging(false);
    setIsHoldingTouch(false);
    setIsPreviewOpen(false);
  }, [clearTimers]);

  useEffect(() => {
    return () => {
      clearTimers();
    };
  }, [clearTimers]);

  // Escape key dismisses active preview immediately
  useEffect(() => {
    if (!isPreviewOpen) {
      return undefined;
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closePreview();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isPreviewOpen, closePreview]);

  const computePopoverPosition = useCallback((isTouchSheet: boolean): PreviewPosition => {
    if (typeof window === 'undefined') {
      return { top: 80, left: 24, isSheet: isTouchSheet };
    }
    if (isTouchSheet || window.innerWidth < 768) {
      return { top: 0, left: 0, isSheet: true };
    }

    const rect = cardRef.current?.getBoundingClientRect();
    const popoverW = 420;
    const popoverMaxH = Math.min(440, window.innerHeight * 0.65);
    const margin = 16;

    if (!rect) {
      return {
        top: Math.max(margin, (window.innerHeight - popoverMaxH) / 2),
        left: Math.max(margin, (window.innerWidth - popoverW) / 2),
        isSheet: false,
      };
    }

    // Prefer placing cleanly to the right, or left, or below the hovered card
    let left = rect.right + 12;
    if (left + popoverW > window.innerWidth - margin) {
      left = rect.left - popoverW - 12;
    }
    if (left < margin) {
      left = Math.max(
        margin,
        Math.min(rect.left, window.innerWidth - popoverW - margin),
      );
    }

    let top = rect.top;
    if (top + popoverMaxH > window.innerHeight - margin) {
      top = Math.max(margin, window.innerHeight - popoverMaxH - margin);
    }

    return { top, left, isSheet: false };
  }, []);

  const startHoldTimers = useCallback(
    (isTouch: boolean) => {
      clearTimers();
      setIsCharging(false);

      indicatorTimerRef.current = window.setTimeout(() => {
        setIsCharging(true);
      }, NOTE_PREVIEW_INDICATOR_DELAY_MS);

      previewTimerRef.current = window.setTimeout(() => {
        setIsCharging(false);
        setPreviewPos(computePopoverPosition(isTouch));
        setIsPreviewOpen(true);
        if (isTouch) {
          suppressNextClickRef.current = true;
        }
      }, NOTE_PREVIEW_DELAY_MS);
    },
    [clearTimers, computePopoverPosition],
  );

  // Desktop Hover Handlers
  const handlePointerEnter = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.pointerType !== 'mouse') {
      return;
    }
    if (hoverGraceTimerRef.current !== null) {
      window.clearTimeout(hoverGraceTimerRef.current);
      hoverGraceTimerRef.current = null;
    }
    if (!isPreviewOpen) {
      startHoldTimers(false);
    }
  };

  const handlePointerLeave = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.pointerType !== 'mouse') {
      return;
    }
    if (indicatorTimerRef.current !== null) {
      window.clearTimeout(indicatorTimerRef.current);
      indicatorTimerRef.current = null;
    }
    if (previewTimerRef.current !== null) {
      window.clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
    setIsCharging(false);

    if (isPreviewOpen && !previewPos.isSheet) {
      // Short grace period lets pointer smoothly travel onto the floating preview card to scroll long notes
      hoverGraceTimerRef.current = window.setTimeout(() => {
        setIsPreviewOpen(false);
      }, 180);
    }
  };

  // Mobile Long-Press Handlers
  const handlePointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.pointerType === 'mouse') {
      return;
    }
    touchStartRef.current = { x: e.clientX, y: e.clientY };
    suppressNextClickRef.current = false;
    setIsHoldingTouch(true);
    startHoldTimers(true);
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.pointerType === 'mouse' || !touchStartRef.current) {
      return;
    }
    const dist = Math.hypot(
      e.clientX - touchStartRef.current.x,
      e.clientY - touchStartRef.current.y,
    );
    if (dist > TOUCH_MOVE_CANCEL_PX) {
      touchStartRef.current = null;
      setIsHoldingTouch(false);
      if (indicatorTimerRef.current !== null) {
        window.clearTimeout(indicatorTimerRef.current);
        indicatorTimerRef.current = null;
      }
      if (previewTimerRef.current !== null) {
        window.clearTimeout(previewTimerRef.current);
        previewTimerRef.current = null;
      }
      setIsCharging(false);
    }
  };

  const handlePointerUpOrCancel = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.pointerType === 'mouse') {
      return;
    }
    touchStartRef.current = null;
    setIsHoldingTouch(false);
    if (indicatorTimerRef.current !== null) {
      window.clearTimeout(indicatorTimerRef.current);
      indicatorTimerRef.current = null;
    }
    if (previewTimerRef.current !== null) {
      window.clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
    setIsCharging(false);
  };

  const handleContextMenu = (e: ReactMouseEvent<HTMLElement>) => {
    // Prevent native long-press browser menu on mobile while holding for 5s preview
    if (isHoldingTouch || isCharging) {
      e.preventDefault();
    }
  };

  const handleCardClick = (e: ReactMouseEvent<HTMLElement>) => {
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      e.preventDefault();
      return;
    }
    // Ignore clicks originating from inner action buttons (edit/delete)
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, a, input, select, textarea')) {
      return;
    }
    closePreview();
    onOpenEditor();
  };

  const noteFormat = resolveNoteFormat(note);

  return (
    <>
      <article
        ref={cardRef}
        onClick={handleCardClick}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUpOrCancel}
        onPointerCancel={handlePointerUpOrCancel}
        onContextMenu={handleContextMenu}
        className={`relative overflow-hidden cursor-pointer ${
          isHoldingTouch ? 'select-none [-webkit-touch-callout:none]' : ''
        } ${className}`}
      >
        {children}

        {/* Subtle 1s -> 5s Orange Micro Progress Ring & Edge Bar */}
        {isCharging ? (
          <>
            <div
              aria-hidden="true"
              title={t.notesPhase3c.previewChargingHint}
              className="pointer-events-none absolute right-2.5 bottom-2.5 flex items-center gap-1.5 rounded-full border border-[var(--accent-border)] bg-[var(--bg-surface)]/95 px-2 py-0.5 shadow-xs backdrop-blur-xs"
            >
              <svg width="16" height="16" viewBox="0 0 22 22" className="-rotate-90">
                <circle
                  cx="11"
                  cy="11"
                  r="9"
                  fill="none"
                  stroke="var(--border-subtle)"
                  strokeWidth="2.4"
                />
                <circle
                  cx="11"
                  cy="11"
                  r="9"
                  fill="none"
                  stroke="var(--accent-primary)"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  className="qg-preview-ring-progress"
                />
              </svg>
              <span className="text-[10px] font-semibold text-[var(--accent-burnt)]">
                5s
              </span>
            </div>
            <div
              aria-hidden="true"
              className="qg-preview-bar-progress pointer-events-none absolute right-0 bottom-0 left-0 h-[2.5px] bg-[var(--accent-primary)]"
            />
          </>
        ) : null}
      </article>

      {/* Floating 5-Second Overlaid Preview Card (Desktop Popover / Mobile Sheet) */}
      {isPreviewOpen ? (
        previewPos.isSheet ? (
          <div
            role="presentation"
            className="fixed inset-0 z-50 flex items-end justify-center bg-[#0B0D11]/50 p-3 backdrop-blur-xs sm:items-center"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) {
                closePreview();
              }
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label={note.title}
              className="qg-card-elevated qg-modal-enter flex max-h-[78vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl"
            >
              <PreviewCardInner
                note={note}
                format={noteFormat}
                locale={locale}
                formattedDate={formatDate(note.note_date)}
                onClose={closePreview}
                onOpenEditor={() => {
                  closePreview();
                  onOpenEditor();
                }}
              />
            </div>
          </div>
        ) : (
          <div
            role="dialog"
            aria-label={note.title}
            style={{
              top: `${previewPos.top}px`,
              left: `${previewPos.left}px`,
            }}
            onPointerEnter={() => {
              if (hoverGraceTimerRef.current !== null) {
                window.clearTimeout(hoverGraceTimerRef.current);
                hoverGraceTimerRef.current = null;
              }
            }}
            onPointerLeave={() => {
              closePreview();
            }}
            className="qg-card-elevated qg-modal-enter fixed z-50 flex max-h-[65vh] w-[420px] max-w-[calc(100vw-32px)] flex-col overflow-hidden rounded-2xl border-[var(--accent-border)]"
          >
            <PreviewCardInner
              note={note}
              format={noteFormat}
              locale={locale}
              formattedDate={formatDate(note.note_date)}
              onClose={closePreview}
              onOpenEditor={() => {
                closePreview();
                onOpenEditor();
              }}
            />
          </div>
        )
      ) : null}
    </>
  );
}

function PreviewCardInner({
  note,
  format,
  locale,
  formattedDate,
  onClose,
  onOpenEditor,
}: {
  note: NoteItem;
  format: 'sticky' | 'document';
  locale: 'pt-BR' | 'en-US';
  formattedDate: string;
  onClose: () => void;
  onOpenEditor: () => void;
}) {
  const { t } = useI18n();
  const [resolvedMap, setResolvedMap] = useState<Record<string, ResolvedNoteMetric>>({});
  const [staleAlerts, setStaleAlerts] = useState<NoteDriftAlert[]>([]);

  useEffect(() => {
    if (!hasLiveMetricTokens(note.content)) {
      setResolvedMap({});
      setStaleAlerts([]);
      return;
    }
    let cancelled = false;
    api
      .resolveNoteMetrics({
        workspace_id: note.workspace_id,
        scope: note.scope,
        content: note.content,
      })
      .then((res) => {
        if (!cancelled) {
          const map: Record<string, ResolvedNoteMetric> = {};
          for (const m of res.metrics) {
            map[m.token] = m;
          }
          setResolvedMap(map);
          setStaleAlerts(res.stale_alerts);
        }
      })
      .catch(() => {
        // Silently degrade to token chip fallback on preview network error
      });
    return () => {
      cancelled = true;
    };
  }, [note.workspace_id, note.scope, note.content]);

  return (
    <>
      <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone="orange">
              {format === 'document' ? (
                <FileText className="h-2.5 w-2.5" />
              ) : (
                <StickyNote className="h-2.5 w-2.5" />
              )}
              <span>
                {format === 'document'
                  ? t.notesPhase3c.formatDocument
                  : t.notesPhase3c.formatSticky}
              </span>
            </Badge>
            <Badge tone="neutral">{t.notesPhase3c.previewTitleBadge}</Badge>
            {note.category ? (
              <Badge tone="warm">{getCategoryLabel(note.category, locale)}</Badge>
            ) : null}
          </div>
          <h3 className="mt-1.5 font-display text-sm font-bold text-[var(--text-primary)]">
            {note.title}
          </h3>
        </div>

        <button
          type="button"
          onClick={onClose}
          aria-label={t.notesPhase3c.closePreviewAria}
          className="rounded-lg p-1 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-3.5">
        {format === 'document' || hasLiveMetricTokens(note.content) ? (
          <NoteDocumentRenderer
            content={note.content}
            compact
            resolvedMetrics={resolvedMap}
            staleAlerts={staleAlerts}
          />
        ) : (
          <p className="whitespace-pre-wrap text-xs leading-relaxed text-[var(--text-primary)]">
            {note.content}
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-app)] px-4 py-2.5 text-[11px] text-[var(--text-secondary)]">
        <div className="flex flex-wrap items-center gap-2 font-num">
          <span className="inline-flex items-center gap-1">
            <Calendar className="h-3 w-3" />
            {formattedDate}
          </span>
          <span>·</span>
          <span>
            {t.notesPhase3c.lastUpdatedAt(
              formatLocalizedTimestamp(note.updated_at, locale),
            )}
          </span>
        </div>

        <button
          type="button"
          onClick={onOpenEditor}
          className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-primary)] px-2.5 py-1 text-[11px] font-semibold text-white transition-colors hover:bg-[var(--accent-primary-hover)]"
        >
          <ExternalLink className="h-3 w-3" />
          <span>{t.notesPhase3c.openInEditorCta}</span>
        </button>
      </div>
    </>
  );
}
