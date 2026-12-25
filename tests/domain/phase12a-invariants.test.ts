import fs from 'node:fs';
import path from 'node:path';
import {
  matchesOwnershipFilter,
  summarizeReviewInbox,
} from '../../src/domain/family-collaboration';
import {
  buildCanonicalMetricToken,
  buildRestrictedMetric,
  evaluateLivingNoteDriftAlerts,
  MAX_NOTE_METRIC_TOKENS,
  parseLiveMetricTokens,
  type ResolvedNoteMetric,
} from '../../src/domain/living-notes';

const REPO_ROOT = path.resolve(__dirname, '../..');

describe('Phase 7A / Stage 12A Domain & Migration Invariants (INV-1201..INV-1206)', () => {
  describe('INV-1201 & INV-1202: parseLiveMetricTokens & buildRestrictedMetric', () => {
    it('parses canonical networth/account/bucket/goal/card tokens in deterministic order, lowercases UUIDs, and deduplicates', () => {
      const acctUuid = '11111111-2222-4333-8444-555555555555';
      const bucketUuid = 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE';
      const goalUuid = '12345678-90ab-4cde-8f01-234567890abc';
      const cardUuid = 'fedcba98-7654-4321-8fed-cba987654321';

      const content = [
        `Patrimônio: {{networth}} e conta {{account:${acctUuid}}}.`,
        `Balde {{bucket:${bucketUuid}}} e repetido {{bucket:${bucketUuid.toLowerCase()}}}.`,
        `Meta {{goal:${goalUuid}}} e cartão {{card:${cardUuid}}}.`,
        'Ignorados: {{unknown:11111111-2222-4333-8444-555555555555}}, {{account:not-a-uuid}}, {{networth:extra}}.',
      ].join('\n');

      const parsed = parseLiveMetricTokens(content);
      expect(parsed).toHaveLength(5);
      expect(parsed.map((t) => t.canonicalToken)).toEqual([
        '{{networth}}',
        `{{account:${acctUuid}}}`,
        `{{bucket:${bucketUuid.toLowerCase()}}}`,
        `{{goal:${goalUuid}}}`,
        `{{card:${cardUuid}}}`,
      ]);
      expect(parsed[0]).toMatchObject({
        targetType: 'networth',
        targetId: null,
        targetKey: 'networth',
      });
      expect(parsed[2]).toMatchObject({
        targetType: 'bucket',
        targetId: bucketUuid.toLowerCase(),
        targetKey: bucketUuid.toLowerCase(),
      });
    });

    it('enforces MAX_NOTE_METRIC_TOKENS (50) cap and executes ReDoS stress payloads in linear time (<25ms)', () => {
      const manyTokens = Array.from({ length: 80 }, (_, idx) => {
        const suffix = String(idx).padStart(12, '0');
        return `{{account:00000000-0000-4000-8000-${suffix}}}`;
      }).join(' ');

      const capped = parseLiveMetricTokens(manyTokens);
      expect(capped).toHaveLength(MAX_NOTE_METRIC_TOKENS);

      const t0 = Date.now();
      const evilInput = '{{account:'.repeat(10_000) + 'a'.repeat(40_000) + '}}'.repeat(5_000);
      const res = parseLiveMetricTokens(evilInput);
      const elapsed = Date.now() - t0;
      expect(res).toHaveLength(0);
      expect(elapsed).toBeLessThan(25);
    });

    it('builds zero-oracle RESTRICTED metrics with null financial fields', () => {
      const token = parseLiveMetricTokens('{{account:11111111-2222-4333-8444-555555555555}}')[0]!;
      const restricted = buildRestrictedMetric(token);
      expect(restricted).toEqual({
        token: '{{account:11111111-2222-4333-8444-555555555555}}',
        target_type: 'account',
        target_id: '11111111-2222-4333-8444-555555555555',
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
      });
      expect(buildCanonicalMetricToken('networth', null)).toBe('{{networth}}');
    });
  });

  describe('INV-1204: evaluateLivingNoteDriftAlerts', () => {
    it('flags bucket negative drift, card ceiling pressure, and goals behind pace while ignoring RESTRICTED or healthy metrics', () => {
      const metrics: ResolvedNoteMetric[] = [
        {
          token: '{{bucket:11111111-1111-4111-8111-111111111111}}',
          target_type: 'bucket',
          target_id: '11111111-1111-4111-8111-111111111111',
          status: 'RESOLVED',
          label: 'Reserva Emergência',
          currency: 'BRL',
          primary_cents: 100_000,
          secondary_cents: 250_000,
          ratio_bps: 3800,
          target_bps: 5000,
          drift_bps: -1200,
          health: 'CRITICAL',
          subtitle: 'EMERGENCY_RESERVE',
        },
        {
          token: '{{card:22222222-2222-4222-8222-222222222222}}',
          target_type: 'card',
          target_id: '22222222-2222-4222-8222-222222222222',
          status: 'RESOLVED',
          label: 'Cartão Black',
          currency: 'BRL',
          primary_cents: 450_000,
          secondary_cents: 500_000,
          ratio_bps: 9000,
          target_bps: 10_000,
          drift_bps: null,
          health: 'WARNING',
          subtitle: '•••• 4242',
        },
        {
          token: '{{goal:33333333-3333-4333-8333-333333333333}}',
          target_type: 'goal',
          target_id: '33333333-3333-4333-8333-333333333333',
          status: 'RESOLVED',
          label: 'Viagem Europa',
          currency: 'BRL',
          primary_cents: 500_000,
          secondary_cents: 2_000_000,
          ratio_bps: 2500,
          target_bps: 10_000,
          drift_bps: null,
          health: 'WARNING',
          subtitle: '2027-06-01',
        },
        {
          token: '{{bucket:44444444-4444-4444-8444-444444444444}}',
          target_type: 'bucket',
          target_id: '44444444-4444-4444-8444-444444444444',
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
        },
      ];

      const alerts = evaluateLivingNoteDriftAlerts(metrics);
      expect(alerts).toHaveLength(3);
      expect(alerts[0]).toMatchObject({
        code: 'BUCKET_NEGATIVE_DRIFT',
        severity: 'CRITICAL',
        metric_bps: -1200,
      });
      expect(alerts[1]).toMatchObject({
        code: 'CARD_CEILING_PRESSURE',
        severity: 'WARNING',
        metric_bps: 9000,
      });
      expect(alerts[2]).toMatchObject({
        code: 'GOAL_BEHIND_PACE',
        severity: 'WARNING',
        metric_bps: 2500,
      });
    });
  });

  describe('INV-1206: matchesOwnershipFilter & summarizeReviewInbox', () => {
    const ownerId = 'user-owner';
    const partnerId = 'user-partner';

    it('NEVER exposes another member PRIVATE transaction under any ownership filter', () => {
      const partnerPrivate = { ownerUserId: partnerId, visibility: 'PRIVATE' as const };
      expect(matchesOwnershipFilter(partnerPrivate, ownerId, 'all')).toBe(false);
      expect(matchesOwnershipFilter(partnerPrivate, ownerId, 'mine')).toBe(false);
      expect(matchesOwnershipFilter(partnerPrivate, ownerId, 'partner')).toBe(false);
      expect(matchesOwnershipFilter(partnerPrivate, ownerId, 'shared')).toBe(false);

      const ownerPrivate = { ownerUserId: ownerId, visibility: 'PRIVATE' as const };
      expect(matchesOwnershipFilter(ownerPrivate, ownerId, 'all')).toBe(true);
      expect(matchesOwnershipFilter(ownerPrivate, ownerId, 'mine')).toBe(true);
      expect(matchesOwnershipFilter(ownerPrivate, ownerId, 'partner')).toBe(false);
      expect(matchesOwnershipFilter(ownerPrivate, ownerId, 'shared')).toBe(false);

      const partnerShared = { ownerUserId: partnerId, visibility: 'SHARED' as const };
      expect(matchesOwnershipFilter(partnerShared, ownerId, 'all')).toBe(true);
      expect(matchesOwnershipFilter(partnerShared, ownerId, 'mine')).toBe(false);
      expect(matchesOwnershipFilter(partnerShared, ownerId, 'partner')).toBe(true);
      expect(matchesOwnershipFilter(partnerShared, ownerId, 'shared')).toBe(true);

      const ownerShared = { ownerUserId: ownerId, visibility: 'SHARED' as const };
      expect(matchesOwnershipFilter(ownerShared, ownerId, 'all')).toBe(true);
      expect(matchesOwnershipFilter(ownerShared, ownerId, 'mine')).toBe(true);
      expect(matchesOwnershipFilter(ownerShared, ownerId, 'partner')).toBe(false);
      expect(matchesOwnershipFilter(ownerShared, ownerId, 'shared')).toBe(true);
    });

    it('summarizes review inbox statuses and commented counts deterministically', () => {
      const summary = summarizeReviewInbox([
        { reviewStatus: 'FLAGGED', commentsCount: 2 },
        { reviewStatus: 'NEEDS_REVIEW', commentsCount: 0 },
        { reviewStatus: 'NEEDS_REVIEW', commentsCount: 1 },
        { reviewStatus: 'REVIEWED', commentsCount: 3 },
      ]);
      expect(summary).toEqual({
        needsReviewCount: 2,
        flaggedCount: 1,
        reviewedCount: 1,
        commentedCount: 3,
      });
    });
  });

  describe('INV-1205: Migration 014 Static Contract', () => {
    const sqlPath = path.join(
      REPO_ROOT,
      'db/migrations/014_phase7a_living_notes_family_inbox.sql',
    );
    const sql = fs.readFileSync(sqlPath, 'utf8');

    it('creates financial_note_references, transaction_reviews and transaction_comments idempotently with composite workspace-safe FKs', () => {
      expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.financial_note_references/i);
      expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.transaction_reviews/i);
      expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.transaction_comments/i);
      expect(sql).toMatch(
        /FOREIGN KEY \(transaction_id, workspace_id\)\s+REFERENCES public\.ledger_transactions \(id, workspace_id\)/i,
      );
    });

    it('extends chk_security_audit_logs_action with all 56 canonical actions matching SecurityAuditAction', () => {
      const m4TypesSrc = fs.readFileSync(
        path.join(REPO_ROOT, 'src/repositories/m4-types.ts'),
        'utf8',
      );
      const unionBlock = m4TypesSrc.match(
        /export type SecurityAuditAction =([\s\S]*?);/,
      )?.[1];
      expect(unionBlock).toBeDefined();
      const tsActions = [...unionBlock!.matchAll(/'([A-Z0-9_]+)'/g)].map((m) => m[1]!);
      expect(tsActions.length).toBeGreaterThanOrEqual(56);

      const checkBlock = sql.match(/action IN \(([\s\S]*?)\n\s*\)/)?.[1];
      expect(checkBlock).toBeDefined();
      const sqlActions = [...checkBlock!.matchAll(/'([A-Z0-9_]+)'/g)].map((m) => m[1]!);
      expect(sqlActions).toHaveLength(56);
      for (const action of sqlActions) {
        expect(tsActions).toContain(action);
      }
    });

    it('grants ONLY SELECT, INSERT, UPDATE on the 3 new tables to qg_app with ZERO DELETE/TRUNCATE/ALL', () => {
      expect(sql).toMatch(
        /GRANT SELECT, INSERT, UPDATE ON TABLE\s+public\.financial_note_references,\s+public\.transaction_reviews,\s+public\.transaction_comments\s+TO qg_app;/i,
      );
      expect(sql).not.toMatch(/GRANT[^;]*\b(DELETE|TRUNCATE|ALL)\b[^;]*TO qg_app/i);
    });
  });
});
