import type { BasisPoints, Cents } from './money';

export const NOTE_METRIC_TARGET_TYPES = [
  'account',
  'bucket',
  'goal',
  'card',
  'networth',
] as const;

export type NoteMetricTargetType = (typeof NOTE_METRIC_TARGET_TYPES)[number];

/** Maximum unique live-metric tokens resolved per note/request (API4 defense). */
export const MAX_NOTE_METRIC_TOKENS = 50;

/**
 * Strict linear fixed-width regex (zero nested quantifiers — ReDoS-proof).
 * Matches strictly:
 *   {{networth}}
 *   {{account:<uuid>}}
 *   {{bucket:<uuid>}}
 *   {{goal:<uuid>}}
 *   {{card:<uuid>}}
 */
const LIVE_METRIC_TOKEN_RE =
  /\{\{(networth|(account|bucket|goal|card):([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}))\}\}/g;

export interface ParsedNoteMetricToken {
  readonly rawToken: string;
  readonly canonicalToken: string;
  readonly targetType: NoteMetricTargetType;
  readonly targetId: string | null;
  readonly targetKey: string;
}

export type ResolvedNoteMetricStatus = 'RESOLVED' | 'RESTRICTED';

export type ResolvedNoteMetricHealth = 'OK' | 'WARNING' | 'CRITICAL' | 'NEUTRAL';

export interface ResolvedNoteMetric {
  readonly token: string;
  readonly target_type: NoteMetricTargetType;
  readonly target_id: string | null;
  readonly status: ResolvedNoteMetricStatus;
  readonly label: string | null;
  readonly currency: string | null;
  readonly primary_cents: Cents | null;
  readonly secondary_cents: Cents | null;
  readonly ratio_bps: BasisPoints | null;
  readonly target_bps: BasisPoints | null;
  readonly drift_bps: BasisPoints | null;
  readonly health: ResolvedNoteMetricHealth;
  readonly subtitle: string | null;
}

export type NoteDriftAlertCode =
  | 'BUCKET_NEGATIVE_DRIFT'
  | 'CARD_CEILING_PRESSURE'
  | 'GOAL_BEHIND_PACE';

export type NoteDriftAlertSeverity = 'WARNING' | 'CRITICAL';

export interface NoteDriftAlert {
  readonly code: NoteDriftAlertCode;
  readonly severity: NoteDriftAlertSeverity;
  readonly token: string;
  readonly target_type: NoteMetricTargetType;
  readonly target_id: string | null;
  readonly label: string;
  readonly metric_bps: BasisPoints;
  readonly amount_cents: Cents | null;
  readonly currency: string | null;
}

export function buildCanonicalMetricToken(
  targetType: NoteMetricTargetType,
  targetId: string | null,
): string {
  if (targetType === 'networth' || targetId === null) {
    return '{{networth}}';
  }
  return `{{${targetType}:${targetId.toLowerCase()}}}`;
}

/**
 * Linear, ReDoS-proof parser that extracts unique canonical live-metric tokens
 * in deterministic order of first appearance, capped at `MAX_NOTE_METRIC_TOKENS`.
 */
export function parseLiveMetricTokens(
  content: string,
  maxTokens = MAX_NOTE_METRIC_TOKENS,
): ParsedNoteMetricToken[] {
  if (content.length === 0 || maxTokens <= 0) {
    return [];
  }

  const results: ParsedNoteMetricToken[] = [];
  const seenKeys = new Set<string>();

  LIVE_METRIC_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = LIVE_METRIC_TOKEN_RE.exec(content)) !== null) {
    const rawToken = match[0];
    const body = match[1];
    if (body === undefined) {
      continue;
    }

    let targetType: NoteMetricTargetType;
    let targetId: string | null;
    let targetKey: string;

    if (body === 'networth') {
      targetType = 'networth';
      targetId = null;
      targetKey = 'networth';
    } else {
      const entityKind = match[2] as Exclude<NoteMetricTargetType, 'networth'> | undefined;
      const entityUuid = match[3];
      if (entityKind === undefined || entityUuid === undefined) {
        continue;
      }
      targetType = entityKind;
      targetId = entityUuid.toLowerCase();
      targetKey = targetId;
    }

    const dedupeKey = `${targetType}:${targetKey}`;
    if (seenKeys.has(dedupeKey)) {
      continue;
    }
    seenKeys.add(dedupeKey);

    results.push({
      rawToken,
      canonicalToken: buildCanonicalMetricToken(targetType, targetId),
      targetType,
      targetId,
      targetKey,
    });

    if (results.length >= maxTokens) {
      break;
    }
  }

  return results;
}

/**
 * Constructs a zero-oracle RESTRICTED metric DTO (identical for cross-workspace,
 * non-existent, foreign PRIVATE, and PRIVATE-in-family tokens — INV-1201).
 */
export function buildRestrictedMetric(token: ParsedNoteMetricToken): ResolvedNoteMetric {
  return {
    token: token.canonicalToken,
    target_type: token.targetType,
    target_id: token.targetId,
    status: 'RESTRICTED',
    label: null,
    currency: null,
    primary_cents: null,
    secondary_cents: null,
    ratio_bps: null,
    target_bps: null,
    drift_bps: null,
    health: 'NEUTRAL',
    subtitle: null,
  };
}

/**
 * Evaluates resolved live metrics for actionable plan drift/pressure callouts
 * rendered calmly inside Living Financial Notes.
 */
export function evaluateLivingNoteDriftAlerts(
  metrics: readonly ResolvedNoteMetric[],
): NoteDriftAlert[] {
  const alerts: NoteDriftAlert[] = [];

  for (const m of metrics) {
    if (m.status !== 'RESOLVED' || m.label === null) {
      continue;
    }

    if (m.target_type === 'bucket' && m.drift_bps !== null && m.drift_bps <= -300) {
      alerts.push({
        code: 'BUCKET_NEGATIVE_DRIFT',
        severity: m.drift_bps <= -1000 ? 'CRITICAL' : 'WARNING',
        token: m.token,
        target_type: m.target_type,
        target_id: m.target_id,
        label: m.label,
        metric_bps: m.drift_bps,
        amount_cents: m.primary_cents,
        currency: m.currency,
      });
    } else if (m.target_type === 'card' && m.ratio_bps !== null && m.ratio_bps >= 8000) {
      alerts.push({
        code: 'CARD_CEILING_PRESSURE',
        severity: m.ratio_bps >= 10_000 ? 'CRITICAL' : 'WARNING',
        token: m.token,
        target_type: m.target_type,
        target_id: m.target_id,
        label: m.label,
        metric_bps: m.ratio_bps,
        amount_cents: m.primary_cents,
        currency: m.currency,
      });
    } else if (m.target_type === 'goal' && m.health === 'WARNING') {
      alerts.push({
        code: 'GOAL_BEHIND_PACE',
        severity: 'WARNING',
        token: m.token,
        target_type: m.target_type,
        target_id: m.target_id,
        label: m.label,
        metric_bps: m.ratio_bps ?? 0,
        amount_cents: m.primary_cents,
        currency: m.currency,
      });
    }
  }

  return alerts;
}
