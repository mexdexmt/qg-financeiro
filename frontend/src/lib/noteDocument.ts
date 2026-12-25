import type { NoteFormat, NoteItem } from '../api/types';
import type { Locale } from '../i18n/types';

export type NoteDocumentBlock =
  | { kind: 'heading'; level: 1 | 2 | 3; text: string; lineIndex: number }
  | { kind: 'checklist'; checked: boolean; text: string; lineIndex: number }
  | { kind: 'bullet'; text: string; lineIndex: number }
  | { kind: 'paragraph'; text: string; lineIndex: number }
  | { kind: 'spacer'; lineIndex: number };

export type InlineNoteSegment =
  | { kind: 'text'; text: string }
  | { kind: 'metric'; rawToken: string; canonicalToken: string };

const INLINE_METRIC_TOKEN_RE =
  /\{\{(networth|(?:account|bucket|goal|card):[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\}\}/g;

/**
 * Pure React Zero-XSS inline splitter for Phase 12A Living Financial Notes.
 * Splits plain text into escaped text runs and canonical `{{entity:uuid}}` / `{{networth}}` chips.
 */
export function parseInlineMetricSegments(text: string): InlineNoteSegment[] {
  if (!text.includes('{{')) {
    return [{ kind: 'text', text }];
  }

  const segments: InlineNoteSegment[] = [];
  INLINE_METRIC_TOKEN_RE.lastIndex = 0;
  let lastIdx = 0;
  let match: RegExpExecArray | null;

  while ((match = INLINE_METRIC_TOKEN_RE.exec(text)) !== null) {
    if (match.index > lastIdx) {
      segments.push({ kind: 'text', text: text.slice(lastIdx, match.index) });
    }
    const rawToken = match[0];
    const inner = (match[1] ?? '').toLowerCase();
    segments.push({
      kind: 'metric',
      rawToken,
      canonicalToken: `{{${inner}}}`,
    });
    lastIdx = match.index + rawToken.length;
  }

  if (lastIdx < text.length) {
    segments.push({ kind: 'text', text: text.slice(lastIdx) });
  }
  return segments.length > 0 ? segments : [{ kind: 'text', text }];
}

export function hasLiveMetricTokens(content: string): boolean {
  if (!content.includes('{{')) {
    return false;
  }
  INLINE_METRIC_TOKEN_RE.lastIndex = 0;
  return INLINE_METRIC_TOKEN_RE.test(content);
}

/**
 * Resolves effective note format following Spec 08 BR-803:
 * defaults to 'document' for strategic plans, otherwise 'sticky'.
 */
export function resolveNoteFormat(
  note: Pick<NoteItem, 'format' | 'source_type'>,
): NoteFormat {
  if (note.format === 'document' || note.format === 'sticky') {
    return note.format;
  }
  return note.source_type === 'plan' ? 'document' : 'sticky';
}

/**
 * Strict Zero-XSS line parser for structured financial plan documents.
 * Converts plain text lines into safe React-renderable blocks without ever parsing raw HTML.
 */
export function parseNoteDocumentBlocks(content: string): NoteDocumentBlock[] {
  const normalized = content.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const blocks: NoteDocumentBlock[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? '';
    const trimmed = rawLine.trim();

    if (trimmed.length === 0) {
      blocks.push({ kind: 'spacer', lineIndex: i });
      continue;
    }

    const checklistMatch = /^[-*]\s+\[([ xX])\]\s*(.*)$/.exec(trimmed);
    if (checklistMatch) {
      blocks.push({
        kind: 'checklist',
        checked: (checklistMatch[1] ?? '').toLowerCase() === 'x',
        text: checklistMatch[2] ?? '',
        lineIndex: i,
      });
      continue;
    }

    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const hashes = headingMatch[1]?.length ?? 2;
      const level = (hashes === 1 ? 1 : hashes === 3 ? 3 : 2) as 1 | 2 | 3;
      blocks.push({
        kind: 'heading',
        level,
        text: headingMatch[2] ?? '',
        lineIndex: i,
      });
      continue;
    }

    const bulletMatch = /^[-*•]\s+(.+)$/.exec(trimmed);
    if (bulletMatch) {
      blocks.push({
        kind: 'bullet',
        text: bulletMatch[1] ?? '',
        lineIndex: i,
      });
      continue;
    }

    blocks.push({
      kind: 'paragraph',
      text: rawLine,
      lineIndex: i,
    });
  }

  return blocks;
}

/**
 * Toggles a markdown checklist line `- [ ]` <-> `- [x]` at exact lineIndex.
 */
export function toggleChecklistItemAtLine(content: string, lineIndex: number): string {
  const normalized = content.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const line = lines[lineIndex];
  if (typeof line !== 'string') {
    return content;
  }

  const updated = line.replace(/^(\s*[-*]\s+\[)([ xX])(\]\s*.*)$/, (_full, p1: string, state: string, p3: string) => {
    const nextState = state.toLowerCase() === 'x' ? ' ' : 'x';
    return `${p1}${nextState}${p3}`;
  });

  lines[lineIndex] = updated;
  return lines.join('\n');
}

export function countChecklistStats(content: string): { done: number; total: number } {
  const blocks = parseNoteDocumentBlocks(content);
  let done = 0;
  let total = 0;
  for (const b of blocks) {
    if (b.kind === 'checklist') {
      total += 1;
      if (b.checked) {
        done += 1;
      }
    }
  }
  return { done, total };
}

export function formatLocalizedTimestamp(iso: string, locale: Locale): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return new Intl.DateTimeFormat(locale, {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}
