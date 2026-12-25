import {
  buildCanonicalMetricToken,
  buildRestrictedMetric,
  evaluateLivingNoteDriftAlerts,
  parseLiveMetricTokens,
  type ResolvedNoteMetric,
  type ResolvedNoteMetricHealth,
} from '../domain/living-notes';
import type { NoteScope } from '../domain/notes-facets';
import type { CardRepository } from './m2-types';
import type { BucketRepository, GoalRepository } from './m3-types';
import type {
  GetNoteMetricCatalogResult,
  NoteMetricCatalogItem,
  ResolveNoteMetricsResult,
} from './m11-collaboration-types';
import {
  parseSafeBigIntCents,
  type AccountRepository,
  type Visibility,
} from './types';

export interface LiveMetricsResolverDeps {
  readonly accounts: AccountRepository;
  readonly buckets: BucketRepository;
  readonly goals: GoalRepository;
  readonly cards: CardRepository;
}

function currentUtcYearMonth(): string {
  return new Date().toISOString().slice(0, 7);
}

function computeUtilizationBps(usedCents: number, capCents: number): number {
  if (usedCents <= 0 || capCents <= 0) {
    return 0;
  }
  const bpsBig = (BigInt(usedCents) * 10_000n + BigInt(Math.floor(capCents / 2))) / BigInt(capCents);
  return parseSafeBigIntCents(bpsBig, 'utilization_bps');
}

function isEntityAllowedInNoteScope(visibility: Visibility, scope: NoteScope): boolean {
  if (scope === 'family') {
    return visibility === 'SHARED';
  }
  return true;
}

export async function buildWorkspaceMetricCatalog(params: {
  readonly workspaceId: string;
  readonly userId: string;
  readonly scope: NoteScope;
  readonly defaultCurrency: string;
  readonly deps: LiveMetricsResolverDeps;
}): Promise<GetNoteMetricCatalogResult> {
  const { workspaceId, userId, scope, defaultCurrency, deps } = params;
  const visibilityFilter: Visibility | undefined = scope === 'family' ? 'SHARED' : undefined;

  const [visibleAccounts, bucketsRes, goalsRes, cardsRes] = await Promise.all([
    deps.accounts.listVisibleAccounts({
      workspaceId,
      userId,
      visibility: visibilityFilter,
      includeArchived: false,
    }),
    deps.buckets.getBuckets({
      workspaceId,
      userId,
      currency: defaultCurrency,
      visibility: visibilityFilter,
    }),
    deps.goals.listGoals({
      workspaceId,
      userId,
      includeInactive: false,
      currentMonth: currentUtcYearMonth(),
    }),
    deps.cards.listVisibleCards({
      workspaceId,
      userId,
      includeArchived: false,
    }),
  ]);

  const scopedAccounts = visibleAccounts.filter((a) =>
    isEntityAllowedInNoteScope(a.visibility, scope),
  );
  const accountBalances = await Promise.all(
    scopedAccounts.map(async (acct) => {
      const bal = await deps.accounts.getAccountBalance({
        accountId: acct.id,
        userId,
        asOf: null,
      });
      return { acct, balanceCents: bal.balanceCents };
    }),
  );

  let netWorthBig = 0n;
  for (const { acct, balanceCents } of accountBalances) {
    if (acct.currency !== defaultCurrency) {
      continue;
    }
    if (acct.type === 'ASSET') {
      netWorthBig += BigInt(balanceCents);
    } else if (acct.type === 'LIABILITY') {
      netWorthBig -= BigInt(balanceCents);
    }
  }
  const netWorthCents = parseSafeBigIntCents(netWorthBig, 'net_worth_cents');

  const networth: NoteMetricCatalogItem = {
    token: '{{networth}}',
    target_type: 'networth',
    target_id: null,
    label: scope === 'family' ? 'Patrimônio Líquido da Família' : 'Patrimônio Líquido',
    subtitle: defaultCurrency,
    currency: defaultCurrency,
    primary_cents: netWorthCents,
    ratio_bps: null,
    visibility: scope === 'family' ? 'SHARED' : 'PRIVATE',
  };

  const accounts: NoteMetricCatalogItem[] = accountBalances
    .filter(({ acct }) => acct.type === 'ASSET' || acct.type === 'LIABILITY')
    .map(({ acct, balanceCents }) => ({
      token: buildCanonicalMetricToken('account', acct.id),
      target_type: 'account',
      target_id: acct.id,
      label: acct.name,
      subtitle: acct.subtype,
      currency: acct.currency,
      primary_cents: balanceCents,
      ratio_bps: null,
      visibility: acct.visibility,
    }));

  const buckets: NoteMetricCatalogItem[] = bucketsRes.buckets
    .filter((b) => isEntityAllowedInNoteScope(b.visibility, scope))
    .map((b) => ({
      token: buildCanonicalMetricToken('bucket', b.id),
      target_type: 'bucket',
      target_id: b.id,
      label: b.name,
      subtitle: b.category,
      currency: bucketsRes.currency,
      primary_cents: b.actualCents,
      ratio_bps: b.actualBps,
      visibility: b.visibility,
    }));

  const goals: NoteMetricCatalogItem[] = goalsRes.goals
    .filter((g) => isEntityAllowedInNoteScope(g.visibility, scope))
    .map((g) => ({
      token: buildCanonicalMetricToken('goal', g.id),
      target_type: 'goal',
      target_id: g.id,
      label: g.name,
      subtitle: g.projectionStatus,
      currency: g.currency,
      primary_cents: g.currentCents,
      ratio_bps: g.progressBps,
      visibility: g.visibility,
    }));

  const cards: NoteMetricCatalogItem[] = cardsRes
    .filter((c) => isEntityAllowedInNoteScope(c.visibility, scope))
    .map((c) => {
      const cap = c.monthlyCeilingCents ?? c.creditLimitCents;
      const balance =
        c.nextStatementRemainingCents > 0 ? c.nextStatementRemainingCents : c.usedLimitCents;
      return {
        token: buildCanonicalMetricToken('card', c.id),
        target_type: 'card',
        target_id: c.id,
        label: c.name,
        subtitle: c.lastFour !== null ? `•••• ${c.lastFour}` : null,
        currency: c.currency,
        primary_cents: balance,
        ratio_bps: computeUtilizationBps(balance, cap),
        visibility: c.visibility,
      };
    });

  return {
    workspace_id: workspaceId,
    currency: defaultCurrency,
    scope,
    networth,
    accounts,
    buckets,
    goals,
    cards,
  };
}

export async function resolveWorkspaceNoteMetrics(params: {
  readonly workspaceId: string;
  readonly userId: string;
  readonly scope: NoteScope;
  readonly defaultCurrency: string;
  readonly content: string;
  readonly deps: LiveMetricsResolverDeps;
}): Promise<ResolveNoteMetricsResult> {
  const { workspaceId, userId, scope, defaultCurrency, content, deps } = params;
  const tokens = parseLiveMetricTokens(content);
  if (tokens.length === 0) {
    return {
      workspace_id: workspaceId,
      currency: defaultCurrency,
      metrics: [],
      stale_alerts: [],
    };
  }

  const needAccounts = tokens.some(
    (t) => t.targetType === 'account' || t.targetType === 'networth',
  );
  const needBuckets = tokens.some((t) => t.targetType === 'bucket');
  const needGoals = tokens.some((t) => t.targetType === 'goal');
  const needCards = tokens.some((t) => t.targetType === 'card');
  const visibilityFilter: Visibility | undefined = scope === 'family' ? 'SHARED' : undefined;

  const [visibleAccounts, bucketsRes, goalsRes, cardsRes] = await Promise.all([
    needAccounts
      ? deps.accounts.listVisibleAccounts({
          workspaceId,
          userId,
          visibility: visibilityFilter,
          includeArchived: true,
        })
      : Promise.resolve([]),
    needBuckets
      ? deps.buckets.getBuckets({
          workspaceId,
          userId,
          currency: defaultCurrency,
          visibility: visibilityFilter,
        })
      : Promise.resolve(null),
    needGoals
      ? deps.goals.listGoals({
          workspaceId,
          userId,
          includeInactive: true,
          currentMonth: currentUtcYearMonth(),
        })
      : Promise.resolve(null),
    needCards
      ? deps.cards.listVisibleCards({
          workspaceId,
          userId,
          includeArchived: true,
        })
      : Promise.resolve([]),
  ]);

  const scopedAccounts = visibleAccounts.filter((a) =>
    isEntityAllowedInNoteScope(a.visibility, scope),
  );
  const accountBalanceById = new Map<string, number>();
  let netWorthBig = 0n;

  if (needAccounts) {
    const requestedAcctIds = new Set(
      tokens
        .filter((t) => t.targetType === 'account' && t.targetId !== null)
        .map((t) => t.targetId as string),
    );
    const needNetWorth = tokens.some((t) => t.targetType === 'networth');

    const toFetch = scopedAccounts.filter(
      (a) =>
        requestedAcctIds.has(a.id.toLowerCase()) ||
        (needNetWorth &&
          !a.isArchived &&
          a.currency === defaultCurrency &&
          (a.type === 'ASSET' || a.type === 'LIABILITY')),
    );

    const fetched = await Promise.all(
      toFetch.map(async (acct) => {
        const bal = await deps.accounts.getAccountBalance({
          accountId: acct.id,
          userId,
          asOf: null,
        });
        return { acct, balanceCents: bal.balanceCents };
      }),
    );

    for (const { acct, balanceCents } of fetched) {
      accountBalanceById.set(acct.id.toLowerCase(), balanceCents);
      if (needNetWorth && !acct.isArchived && acct.currency === defaultCurrency) {
        if (acct.type === 'ASSET') {
          netWorthBig += BigInt(balanceCents);
        } else if (acct.type === 'LIABILITY') {
          netWorthBig -= BigInt(balanceCents);
        }
      }
    }
  }

  const accountById = new Map(scopedAccounts.map((a) => [a.id.toLowerCase(), a]));
  const bucketById = new Map(
    (bucketsRes?.buckets ?? [])
      .filter((b) => isEntityAllowedInNoteScope(b.visibility, scope))
      .map((b) => [b.id.toLowerCase(), b]),
  );
  const goalById = new Map(
    (goalsRes?.goals ?? [])
      .filter((g) => isEntityAllowedInNoteScope(g.visibility, scope))
      .map((g) => [g.id.toLowerCase(), g]),
  );
  const cardById = new Map(
    cardsRes
      .filter((c) => isEntityAllowedInNoteScope(c.visibility, scope))
      .map((c) => [c.id.toLowerCase(), c]),
  );

  const resolved: ResolvedNoteMetric[] = tokens.map((token) => {
    if (token.targetType === 'networth') {
      const netWorthCents = parseSafeBigIntCents(netWorthBig, 'net_worth_cents');
      return {
        token: token.canonicalToken,
        target_type: 'networth',
        target_id: null,
        status: 'RESOLVED',
        label: scope === 'family' ? 'Patrimônio Líquido da Família' : 'Patrimônio Líquido',
        currency: defaultCurrency,
        primary_cents: netWorthCents,
        secondary_cents: null,
        ratio_bps: null,
        target_bps: null,
        drift_bps: null,
        health: netWorthCents >= 0 ? 'OK' : 'CRITICAL',
        subtitle: defaultCurrency,
      };
    }

    const idKey = token.targetId ?? '';

    if (token.targetType === 'account') {
      const acct = accountById.get(idKey);
      if (acct === undefined) {
        return buildRestrictedMetric(token);
      }
      const balCents = accountBalanceById.get(idKey) ?? 0;
      const health: ResolvedNoteMetricHealth =
        acct.type === 'LIABILITY'
          ? balCents > 0
            ? 'WARNING'
            : 'OK'
          : balCents < 0
            ? 'CRITICAL'
            : 'OK';
      return {
        token: token.canonicalToken,
        target_type: 'account',
        target_id: acct.id,
        status: 'RESOLVED',
        label: acct.name,
        currency: acct.currency,
        primary_cents: balCents,
        secondary_cents: null,
        ratio_bps: null,
        target_bps: null,
        drift_bps: null,
        health,
        subtitle: acct.subtype,
      };
    }

    if (token.targetType === 'bucket') {
      const bucket = bucketById.get(idKey);
      if (bucket === undefined || bucketsRes === null) {
        return buildRestrictedMetric(token);
      }
      const health: ResolvedNoteMetricHealth =
        bucket.driftBps <= -1000
          ? 'CRITICAL'
          : bucket.driftBps <= -300
            ? 'WARNING'
            : 'OK';
      return {
        token: token.canonicalToken,
        target_type: 'bucket',
        target_id: bucket.id,
        status: 'RESOLVED',
        label: bucket.name,
        currency: bucketsRes.currency,
        primary_cents: bucket.actualCents,
        secondary_cents: bucket.targetCents,
        ratio_bps: bucket.actualBps,
        target_bps: bucket.targetBps,
        drift_bps: bucket.driftBps,
        health,
        subtitle: bucket.category,
      };
    }

    if (token.targetType === 'goal') {
      const goal = goalById.get(idKey);
      if (goal === undefined) {
        return buildRestrictedMetric(token);
      }
      const health: ResolvedNoteMetricHealth =
        goal.projectionStatus === 'COMPLETED' || goal.projectionStatus === 'ON_TRACK'
          ? 'OK'
          : goal.projectionStatus === 'BEHIND'
            ? 'WARNING'
            : 'NEUTRAL';
      return {
        token: token.canonicalToken,
        target_type: 'goal',
        target_id: goal.id,
        status: 'RESOLVED',
        label: goal.name,
        currency: goal.currency,
        primary_cents: goal.currentCents,
        secondary_cents: goal.targetCents,
        ratio_bps: goal.progressBps,
        target_bps: 10_000,
        drift_bps: null,
        health,
        subtitle: goal.targetDate ?? goal.projectionStatus,
      };
    }

    // card
    const card = cardById.get(idKey);
    if (card === undefined) {
      return buildRestrictedMetric(token);
    }
    const capCents = card.monthlyCeilingCents ?? card.creditLimitCents;
    const balanceCents =
      card.nextStatementRemainingCents > 0 ? card.nextStatementRemainingCents : card.usedLimitCents;
    const utilBps = computeUtilizationBps(balanceCents, capCents);
    const health: ResolvedNoteMetricHealth =
      utilBps >= 10_000 ? 'CRITICAL' : utilBps >= 8000 ? 'WARNING' : 'OK';

    return {
      token: token.canonicalToken,
      target_type: 'card',
      target_id: card.id,
      status: 'RESOLVED',
      label: card.name,
      currency: card.currency,
      primary_cents: balanceCents,
      secondary_cents: capCents,
      ratio_bps: utilBps,
      target_bps: 10_000,
      drift_bps: null,
      health,
      subtitle: card.lastFour !== null ? `•••• ${card.lastFour}` : null,
    };
  });

  const staleAlerts = evaluateLivingNoteDriftAlerts(resolved);

  return {
    workspace_id: workspaceId,
    currency: defaultCurrency,
    metrics: resolved,
    stale_alerts: staleAlerts,
  };
}
