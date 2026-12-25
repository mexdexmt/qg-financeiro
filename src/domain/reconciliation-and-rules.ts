import { sanitizeImportDescription } from './statement-import';

export const RECONCILIATION_ERROR_CODES = {
  TRANSFER_LINK_NOT_FOUND: 'TRANSFER_LINK_NOT_FOUND',
  TRANSFER_INVALID_PAIR: 'TRANSFER_INVALID_PAIR',
  TRANSACTION_RULE_NOT_FOUND: 'TRANSACTION_RULE_NOT_FOUND',
  SUBSCRIPTION_NOT_FOUND: 'SUBSCRIPTION_NOT_FOUND',
  CATEGORY_BUDGET_NOT_FOUND: 'CATEGORY_BUDGET_NOT_FOUND',
} as const;
export type ReconciliationErrorCode =
  (typeof RECONCILIATION_ERROR_CODES)[keyof typeof RECONCILIATION_ERROR_CODES];

export const INTERNAL_TRANSFER_STATUSES = ['SUGGESTED', 'CONFIRMED', 'DISMISSED'] as const;
export type InternalTransferStatus = (typeof INTERNAL_TRANSFER_STATUSES)[number];

export const RULE_MATCH_FIELDS = ['DESCRIPTION', 'COUNTERPARTY', 'ANY'] as const;
export type RuleMatchField = (typeof RULE_MATCH_FIELDS)[number];

export const RULE_MATCH_OPERATORS = ['CONTAINS', 'EXACT', 'STARTS_WITH'] as const;
export type RuleMatchOperator = (typeof RULE_MATCH_OPERATORS)[number];

export const RULE_DIRECTION_FILTERS = ['INFLOW', 'OUTFLOW'] as const;
export type RuleDirectionFilter = (typeof RULE_DIRECTION_FILTERS)[number];

const MAX_NORMALIZED_MERCHANT_LENGTH = 120;

const TRANSFER_KEYWORDS: readonly string[] = [
  'PIX',
  'TED',
  'TRANSF',
  'CAIXINHA',
  'CDB',
  'RESGATE',
  'APLIC',
];

const PAYMENT_RAIL_PREFIXES: readonly string[] = [
  'pix enviado - ',
  'pix recebido - ',
  'pix enviado ',
  'pix recebido ',
  'pix transf ',
  'pix - ',
  'pix ',
  'ted - ',
  'ted ',
  'doc - ',
  'doc ',
  'compra no debito ',
  'compra debito ',
  'debito automatico ',
  'mercpago*',
  'pag *',
  'pag*',
  'mp *',
  'mp*',
  'pg *',
  'pg*',
  'ebw*',
  'dl*',
  'paypal *',
];

/**
 * Pure domain wrapper mirroring `sanitizeMetadataString` (CWE-1236 formula-prefix neutralization
 * and control/bidi stripping) with zero repository or external runtime dependencies.
 */
export function sanitizeMetadataString(raw: string, maxLength: number): string {
  return sanitizeImportDescription(raw, maxLength).slice(0, maxLength).trim();
}

/**
 * Strips combining diacritical marks (U+0300..U+036F) and lowercases using zero regular expressions.
 */
function foldLowercaseAscii(input: string): string {
  const nfd = input.normalize('NFD').toLowerCase();
  let out = '';
  for (let i = 0; i < nfd.length; i += 1) {
    const code = nfd.charCodeAt(i);
    if (code >= 0x0300 && code <= 0x036f) {
      continue;
    }
    out += nfd.charAt(i);
  }
  return out;
}

/**
 * Collapses non-alphanumeric characters into single ASCII spaces (zero regex -> ReDoS-proof).
 */
function collapseAlnumWords(input: string): string {
  let out = '';
  let prevSpace = true;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    const isAlnum =
      (code >= 0x61 && code <= 0x7a) || // a-z
      (code >= 0x30 && code <= 0x39); // 0-9
    if (isAlnum) {
      out += input.charAt(i);
      prevSpace = false;
    } else if (!prevSpace) {
      out += ' ';
      prevSpace = true;
    }
  }
  return out.trim();
}

/**
 * Normalizes a Brazilian merchant / statement description into a deterministic key:
 *   - Strips diacritics & lowercases
 *   - Strips common payment rail prefixes (`PIX `, `TED `, `DOC `, `PAG*`, `MP *`, `PG *`, etc.)
 *   - Preserves `UBER *TRIP` vs `UBER *EATS` as distinct `'uber trip'` vs `'uber eats'`
 *   - Collapses punctuation & whitespace using strictly deterministic non-regex scanning
 */
export function normalizeMerchantKey(raw: string): string {
  const folded = foldLowercaseAscii(raw).trim();
  if (folded.length === 0) {
    return '';
  }

  let stripped = folded;
  // Bounded fixed-point prefix stripping (max 4 passes prevents any pathological loop)
  for (let pass = 0; pass < 4; pass += 1) {
    let changed = false;
    const trimmed = stripped.trimStart();
    for (const prefix of PAYMENT_RAIL_PREFIXES) {
      if (trimmed.startsWith(prefix)) {
        const candidate = trimmed.slice(prefix.length).trimStart();
        if (candidate.length > 0) {
          stripped = candidate;
          changed = true;
          break;
        }
      }
    }
    if (!changed) {
      break;
    }
  }

  const normalized = collapseAlnumWords(stripped);
  if (normalized.length > 0) {
    return normalized.slice(0, MAX_NORMALIZED_MERCHANT_LENGTH).trim();
  }
  return collapseAlnumWords(folded).slice(0, MAX_NORMALIZED_MERCHANT_LENGTH).trim();
}

function parseIsoCalendarDay(isoDate: string): number | null {
  if (isoDate.length < 10) {
    return null;
  }
  const year = Number(isoDate.slice(0, 4));
  const month = Number(isoDate.slice(5, 7));
  const day = Number(isoDate.slice(8, 10));
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return null;
  }
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

function containsTransferKeyword(text: string): boolean {
  const upperFolded = foldLowercaseAscii(text).toUpperCase();
  for (const kw of TRANSFER_KEYWORDS) {
    if (upperFolded.includes(kw)) {
      return true;
    }
  }
  return false;
}

export interface AssetLedgerFlowInput {
  readonly transactionId: string;
  readonly workspaceId: string;
  readonly accountId: string;
  readonly accountName: string;
  readonly accountType: 'ASSET' | 'LIABILITY' | 'INCOME' | 'EXPENSE' | 'EQUITY';
  /** Signed ledger amount on this account: < 0 = outflow, > 0 = inflow. */
  readonly amountCents: number;
  readonly currency: string;
  readonly effectiveDate: string; // 'YYYY-MM-DD'
  readonly description: string;
  readonly counterparty?: string | null;
}

export interface ExistingTransferPairKey {
  readonly outflowTransactionId: string;
  readonly inflowTransactionId: string;
  readonly status: InternalTransferStatus;
}

export interface InternalTransferCandidate {
  readonly workspaceId: string;
  readonly outflowTransactionId: string;
  readonly inflowTransactionId: string;
  readonly outflowAccountId: string;
  readonly outflowAccountName: string;
  readonly inflowAccountId: string;
  readonly inflowAccountName: string;
  readonly outflowDescription: string;
  readonly inflowDescription: string;
  readonly amountCents: number;
  readonly currency: string;
  readonly transferDate: string;
  readonly matchConfidenceBps: number;
}

/**
 * Pure deterministic internal-transfer candidate detector (Spec 11A §2.1, INV-1101):
 *   - Pairs opposite-sign `ASSET` account flows across distinct accounts in the same workspace,
 *     identical currency, identical absolute `amountCents`, within ±2 calendar days.
 *   - Confidence scoring (bps):
 *       10_000: same day + transfer keyword (PIX/TED/TRANSF/CAIXINHA/CDB/RESGATE/APLIC)
 *        9_000: same day without keyword
 *        8_200: ±1 day + keyword
 *        7_500: ±1 day without keyword or ±2 days
 *   - Never self-matches a transaction (`outflow.transactionId !== inflow.transactionId`).
 *   - Excludes already-existing pairs and any transaction already locked in a `CONFIRMED` link.
 */
export function detectInternalTransferCandidates(
  flows: readonly AssetLedgerFlowInput[],
  existingPairs: readonly ExistingTransferPairKey[] = [],
): InternalTransferCandidate[] {
  const excludedPairKeys = new Set<string>();
  const confirmedTxIds = new Set<string>();

  for (const pair of existingPairs) {
    excludedPairKeys.add(`${pair.outflowTransactionId}:${pair.inflowTransactionId}`);
    if (pair.status === 'CONFIRMED') {
      confirmedTxIds.add(pair.outflowTransactionId);
      confirmedTxIds.add(pair.inflowTransactionId);
    }
  }

  const outflows: Array<AssetLedgerFlowInput & { readonly epochDay: number; readonly absCents: number }> = [];
  const inflows: Array<AssetLedgerFlowInput & { readonly epochDay: number; readonly absCents: number }> = [];

  for (const flow of flows) {
    if (flow.accountType !== 'ASSET') {
      continue;
    }
    if (!Number.isSafeInteger(flow.amountCents) || flow.amountCents === 0) {
      continue;
    }
    if (confirmedTxIds.has(flow.transactionId)) {
      continue;
    }
    const epochDay = parseIsoCalendarDay(flow.effectiveDate);
    if (epochDay === null) {
      continue;
    }
    const enriched = {
      ...flow,
      currency: flow.currency.trim().toUpperCase(),
      epochDay,
      absCents: Math.abs(flow.amountCents),
    };
    if (flow.amountCents < 0) {
      outflows.push(enriched);
    } else {
      inflows.push(enriched);
    }
  }

  interface ScoredPair {
    readonly candidate: InternalTransferCandidate;
    readonly dayDiff: number;
  }

  const rawPairs: ScoredPair[] = [];

  for (const out of outflows) {
    for (const inp of inflows) {
      if (out.workspaceId !== inp.workspaceId) {
        continue;
      }
      if (out.transactionId === inp.transactionId) {
        continue;
      }
      if (out.accountId === inp.accountId) {
        continue;
      }
      if (out.currency !== inp.currency) {
        continue;
      }
      if (out.absCents !== inp.absCents) {
        continue;
      }
      if (excludedPairKeys.has(`${out.transactionId}:${inp.transactionId}`)) {
        continue;
      }

      const dayDiff = Math.abs(inp.epochDay - out.epochDay);
      if (dayDiff > 2) {
        continue;
      }

      const hasKeyword = containsTransferKeyword(
        `${out.description} ${out.counterparty ?? ''} ${inp.description} ${inp.counterparty ?? ''}`,
      );

      let matchConfidenceBps: number;
      if (dayDiff === 0) {
        matchConfidenceBps = hasKeyword ? 10_000 : 9_000;
      } else if (dayDiff === 1 && hasKeyword) {
        matchConfidenceBps = 8_200;
      } else {
        matchConfidenceBps = 7_500;
      }

      rawPairs.push({
        dayDiff,
        candidate: {
          workspaceId: out.workspaceId,
          outflowTransactionId: out.transactionId,
          inflowTransactionId: inp.transactionId,
          outflowAccountId: out.accountId,
          outflowAccountName: out.accountName,
          inflowAccountId: inp.accountId,
          inflowAccountName: inp.accountName,
          outflowDescription: out.description,
          inflowDescription: inp.description,
          amountCents: out.absCents,
          currency: out.currency,
          transferDate: out.effectiveDate,
          matchConfidenceBps,
        },
      });
    }
  }

  // Deterministic ranking: highest confidence, smallest date gap, newest date, lexicographic IDs
  rawPairs.sort((a, b) => {
    if (a.candidate.matchConfidenceBps !== b.candidate.matchConfidenceBps) {
      return b.candidate.matchConfidenceBps - a.candidate.matchConfidenceBps;
    }
    if (a.dayDiff !== b.dayDiff) {
      return a.dayDiff - b.dayDiff;
    }
    if (a.candidate.transferDate !== b.candidate.transferDate) {
      return b.candidate.transferDate.localeCompare(a.candidate.transferDate);
    }
    if (a.candidate.outflowTransactionId !== b.candidate.outflowTransactionId) {
      return a.candidate.outflowTransactionId.localeCompare(b.candidate.outflowTransactionId);
    }
    return a.candidate.inflowTransactionId.localeCompare(b.candidate.inflowTransactionId);
  });

  // Greedy 1-to-1 assignment so a single transaction is never suggested twice simultaneously
  const usedOutflowTxIds = new Set<string>();
  const usedInflowTxIds = new Set<string>();
  const selected: InternalTransferCandidate[] = [];

  for (const item of rawPairs) {
    const { outflowTransactionId, inflowTransactionId } = item.candidate;
    if (usedOutflowTxIds.has(outflowTransactionId) || usedInflowTxIds.has(inflowTransactionId)) {
      continue;
    }
    usedOutflowTxIds.add(outflowTransactionId);
    usedInflowTxIds.add(inflowTransactionId);
    selected.push(item.candidate);
  }

  return selected;
}

export interface EvaluableTransactionRule {
  readonly id: string;
  readonly name: string;
  readonly priority: number;
  readonly matchField: RuleMatchField;
  readonly matchOperator: RuleMatchOperator;
  readonly matchPattern: string;
  readonly directionFilter: RuleDirectionFilter | null;
  readonly minAmountCents: number | null;
  readonly maxAmountCents: number | null;
  readonly targetCategory: string;
  readonly targetCounterparty: string | null;
  readonly markAsInternalTransfer: boolean;
  readonly isActive: boolean;
  readonly createdAt: string;
  readonly revokedAt?: string | null;
}

export interface RuleEvaluationTransactionInput {
  readonly description: string;
  readonly customDescription?: string | null;
  readonly counterparty?: string | null;
  readonly direction: 'INFLOW' | 'OUTFLOW' | 'TRANSFER' | 'inflow' | 'outflow' | 'transfer';
  readonly amountCents: number;
}

export interface EvaluatedRuleMatch {
  readonly ruleId: string;
  readonly ruleName: string;
  readonly targetCategory: string;
  readonly targetCounterparty: string | null;
  readonly markAsInternalTransfer: boolean;
}

function matchesNonRegexPattern(
  haystackRaw: string,
  needleFolded: string,
  operator: RuleMatchOperator,
): boolean {
  const haystackFolded = foldLowercaseAscii(haystackRaw).trim();
  if (haystackFolded.length === 0 || needleFolded.length === 0) {
    return false;
  }
  switch (operator) {
    case 'CONTAINS':
      return haystackFolded.includes(needleFolded);
    case 'EXACT':
      return haystackFolded === needleFolded;
    case 'STARTS_WITH':
      return haystackFolded.startsWith(needleFolded);
  }
}

/**
 * Pure deterministic non-regex auto-categorization rule evaluator (Spec 11A §2.1, INV-1102):
 *   - Evaluates active, non-revoked rules strictly in `(priority ASC, createdAt ASC, id ASC)` order.
 *   - Strictly deterministic string matching (`CONTAINS` / `EXACT` / `STARTS_WITH`) — zero user regexes (ReDoS-proof).
 *   - Enforces optional `directionFilter`, `minAmountCents`, and `maxAmountCents`.
 *   - Sanitizes output `targetCategory`, `targetCounterparty`, and `ruleName` against CWE-1236.
 */
export function evaluateTransactionRules(
  rules: readonly EvaluableTransactionRule[],
  tx: RuleEvaluationTransactionInput,
): EvaluatedRuleMatch | null {
  const activeRules = rules
    .filter((rule) => rule.isActive && (rule.revokedAt === undefined || rule.revokedAt === null))
    .sort((a, b) => {
      if (a.priority !== b.priority) {
        return a.priority - b.priority;
      }
      if (a.createdAt !== b.createdAt) {
        return a.createdAt.localeCompare(b.createdAt);
      }
      return a.id.localeCompare(b.id);
    });

  const normalizedDirection = tx.direction.toUpperCase();
  const absAmountCents = Math.abs(Math.trunc(tx.amountCents));

  const descCandidates: string[] = [tx.description];
  if (tx.customDescription !== undefined && tx.customDescription !== null && tx.customDescription.trim().length > 0) {
    descCandidates.push(tx.customDescription);
  }
  const counterpartyCandidates: string[] =
    tx.counterparty !== undefined && tx.counterparty !== null && tx.counterparty.trim().length > 0
      ? [tx.counterparty]
      : [];

  for (const rule of activeRules) {
    if (rule.directionFilter !== null && normalizedDirection !== rule.directionFilter) {
      continue;
    }
    if (rule.minAmountCents !== null && absAmountCents < rule.minAmountCents) {
      continue;
    }
    if (rule.maxAmountCents !== null && absAmountCents > rule.maxAmountCents) {
      continue;
    }

    const needleFolded = foldLowercaseAscii(rule.matchPattern).trim();
    if (needleFolded.length === 0) {
      continue;
    }

    const haystacks =
      rule.matchField === 'DESCRIPTION'
        ? descCandidates
        : rule.matchField === 'COUNTERPARTY'
          ? counterpartyCandidates
          : [...descCandidates, ...counterpartyCandidates];

    const matched = haystacks.some((h) => matchesNonRegexPattern(h, needleFolded, rule.matchOperator));
    if (!matched) {
      continue;
    }

    const sanitizedCategory = sanitizeMetadataString(rule.targetCategory, 64);
    if (sanitizedCategory.length === 0) {
      continue;
    }
    const sanitizedCounterparty =
      rule.targetCounterparty !== null
        ? sanitizeMetadataString(rule.targetCounterparty, 120) || null
        : null;
    const sanitizedRuleName = sanitizeMetadataString(rule.name, 100) || 'Rule';

    return {
      ruleId: rule.id,
      ruleName: sanitizedRuleName,
      targetCategory: sanitizedCategory,
      targetCounterparty: sanitizedCounterparty,
      markAsInternalTransfer: rule.markAsInternalTransfer,
    };
  }

  return null;
}
