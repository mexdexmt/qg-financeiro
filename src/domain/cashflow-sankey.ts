import { BASIS_POINTS_TOTAL, type BasisPoints, type Cents } from './money';
import { sanitizeMetadataString } from './reconciliation-and-rules';

export const SANKEY_NODE_GROUPS = [
  'INCOME',
  'DEFICIT',
  'POOL',
  'EXPENSE',
  'CARD',
  'RESERVE',
  'NET_SAVINGS',
] as const;

export type SankeyNodeGroup = (typeof SANKEY_NODE_GROUPS)[number];
export type SankeyLinkGroup = Exclude<SankeyNodeGroup, 'POOL'>;
export type SankeyFlowKind = 'INCOME' | 'EXPENSE' | 'CARD' | 'RESERVE';

export interface CashFlowSankeyFlowInput {
  readonly transactionId: string;
  readonly kind: SankeyFlowKind;
  readonly category: string;
  /** Strictly positive safe integer cents (> 0). */
  readonly amountCents: Cents;
  /** Optional ISO date ('YYYY-MM-DD') for date-window filtering. */
  readonly effectiveDate?: string;
}

export interface BuildCashFlowSankeyInput {
  readonly flows: readonly CashFlowSankeyFlowInput[];
  readonly confirmedTransferTxIds: ReadonlySet<string> | readonly string[];
  readonly currency: string;
  readonly fromDate: string; // 'YYYY-MM-DD'
  readonly toDate: string; // 'YYYY-MM-DD'
}

export interface SankeyNodeItem {
  readonly id: string;
  readonly label: string;
  readonly column: 0 | 1 | 2;
  readonly group: SankeyNodeGroup;
  readonly category: string | null;
  readonly amount_cents: Cents;
  readonly share_bps: BasisPoints;
}

export interface SankeyLinkItem {
  readonly source_id: string;
  readonly target_id: string;
  readonly amount_cents: Cents;
  readonly share_bps: BasisPoints;
  readonly group: SankeyLinkGroup;
}

export interface CashFlowSankeyResult {
  readonly currency: string;
  readonly from_date: string;
  readonly to_date: string;
  readonly total_inflow_cents: Cents;
  readonly total_outflow_cents: Cents;
  readonly net_savings_cents: Cents;
  readonly savings_rate_bps: number;
  readonly excluded_transfers_count: number;
  readonly nodes: readonly SankeyNodeItem[];
  readonly links: readonly SankeyLinkItem[];
}

const MAX_CATEGORY_NODES_PER_SIDE = 6;
const POOL_NODE_ID = 'pool:consolidated';
const BPS_TOTAL_BIG = BigInt(BASIS_POINTS_TOTAL);

interface RawSideNode {
  readonly id: string;
  readonly label: string;
  readonly column: 0 | 2;
  readonly group: SankeyLinkGroup;
  readonly category: string | null;
  readonly amountBig: bigint;
}

/**
 * Exact BigInt integer-rounded division (symmetric half-away-from-zero, zero floating-point).
 */
function divRoundBigInt(numerator: bigint, denominator: bigint): number {
  if (denominator === 0n) {
    return 0;
  }
  const neg = (numerator < 0n) !== (denominator < 0n);
  const absNum = numerator < 0n ? -numerator : numerator;
  const absDen = denominator < 0n ? -denominator : denominator;
  const quotient = (absNum + absDen / 2n) / absDen;
  const signed = neg ? -quotient : quotient;
  const val = Number(signed);
  return val === 0 ? 0 : val;
}

/**
 * Computes exact Hamilton Largest Remainder basis-point shares summing to `10_000`
 * across all nodes in a column (`poolAmountBig === SUM(node.amountBig)`).
 */
function assignColumnShareBps(
  nodes: readonly RawSideNode[],
  poolAmountBig: bigint,
): SankeyNodeItem[] {
  if (nodes.length === 0 || poolAmountBig <= 0n) {
    return [];
  }

  interface ShareWork {
    readonly index: number;
    readonly node: RawSideNode;
    shareBps: number;
    readonly remFraction: bigint;
  }

  let floorSum = 0;
  const work: ShareWork[] = nodes.map((node, index) => {
    const numerator = node.amountBig * BPS_TOTAL_BIG;
    const floorBps = Number(numerator / poolAmountBig);
    const remFraction = numerator % poolAmountBig;
    floorSum += floorBps;
    return {
      index,
      node,
      shareBps: floorBps,
      remFraction,
    };
  });

  const remaining = BASIS_POINTS_TOTAL - floorSum;
  if (remaining > 0) {
    const ranked = [...work].sort((a, b) => {
      if (a.remFraction !== b.remFraction) {
        return a.remFraction > b.remFraction ? -1 : 1;
      }
      if (a.node.amountBig !== b.node.amountBig) {
        return a.node.amountBig > b.node.amountBig ? -1 : 1;
      }
      return a.index - b.index;
    });

    for (let i = 0; i < remaining; i += 1) {
      const winner = ranked[i];
      if (winner !== undefined) {
        winner.shareBps += 1;
      }
    }
  }

  return work.map((item) => ({
    id: item.node.id,
    label: item.node.label,
    column: item.node.column,
    group: item.node.group,
    category: item.node.category,
    amount_cents: Number(item.node.amountBig),
    share_bps: item.shareBps,
  }));
}

function defaultLabelForKind(kind: SankeyFlowKind): string {
  switch (kind) {
    case 'INCOME':
      return 'Receitas';
    case 'EXPENSE':
      return 'Outros';
    case 'CARD':
      return 'Cartões de Crédito';
    case 'RESERVE':
      return 'Reservas & Investimentos';
  }
}

function normalizeCategoryKey(raw: string): string {
  return raw.trim().toLowerCase();
}

/**
 * Pure deterministic 3-column Cash-Flow Sankey DAG builder (Spec 11B §2.2, INV-1153):
 *   - Strictly excludes any flow whose `transactionId` appears in `confirmedTransferTxIds`,
 *     reporting exact `excluded_transfers_count`.
 *   - Column 0: top 6 `INCOME` categories (+ optional `Outras Receitas`) + optional `DEFICIT`.
 *   - Column 1: central `POOL` node (`"Renda Consolidada"`).
 *   - Column 2: top 6 `EXPENSE` categories (+ optional `Outros`), `CARD`, `RESERVE`,
 *     plus exact `NET_SAVINGS` balancing node when `total_inflow_cents > total_outflow_cents`.
 *   - Preserves exact integer cent conservation (`SUM(Col 0) === POOL === SUM(Col 2)`) and
 *     exact `share_bps` (`0..10_000`, `SUM(Col 0 share_bps) === 10_000 === SUM(Col 2 share_bps)`).
 */
export function buildCashFlowSankey(input: BuildCashFlowSankeyInput): CashFlowSankeyResult {
  const currency = input.currency.trim().toUpperCase();
  const confirmedSet: ReadonlySet<string> =
    input.confirmedTransferTxIds instanceof Set
      ? input.confirmedTransferTxIds
      : new Set<string>(input.confirmedTransferTxIds);

  const excludedTxIds = new Set<string>();
  const incomeCategories = new Map<string, { label: string; amountBig: bigint }>();
  const expenseCategories = new Map<string, { label: string; amountBig: bigint }>();
  let totalInflowBig = 0n;
  let totalOutflowBig = 0n;
  let cardTotalBig = 0n;
  let reserveTotalBig = 0n;

  for (const flow of input.flows) {
    if (
      flow.effectiveDate !== undefined &&
      (flow.effectiveDate < input.fromDate || flow.effectiveDate > input.toDate)
    ) {
      continue;
    }
    if (!Number.isSafeInteger(flow.amountCents) || flow.amountCents <= 0) {
      continue;
    }
    if (confirmedSet.has(flow.transactionId)) {
      excludedTxIds.add(flow.transactionId);
      continue;
    }

    const amountBig = BigInt(flow.amountCents);
    const sanitizedLabel =
      sanitizeMetadataString(flow.category, 64) || defaultLabelForKind(flow.kind);

    switch (flow.kind) {
      case 'INCOME': {
        totalInflowBig += amountBig;
        const key = normalizeCategoryKey(sanitizedLabel);
        const prev = incomeCategories.get(key);
        if (prev !== undefined) {
          prev.amountBig += amountBig;
        } else {
          incomeCategories.set(key, { label: sanitizedLabel, amountBig });
        }
        break;
      }
      case 'EXPENSE': {
        totalOutflowBig += amountBig;
        const key = normalizeCategoryKey(sanitizedLabel);
        const prev = expenseCategories.get(key);
        if (prev !== undefined) {
          prev.amountBig += amountBig;
        } else {
          expenseCategories.set(key, { label: sanitizedLabel, amountBig });
        }
        break;
      }
      case 'CARD': {
        totalOutflowBig += amountBig;
        cardTotalBig += amountBig;
        break;
      }
      case 'RESERVE': {
        totalOutflowBig += amountBig;
        reserveTotalBig += amountBig;
        break;
      }
    }
  }

  const totalInflowCents = Number(totalInflowBig);
  const totalOutflowCents = Number(totalOutflowBig);
  const netSavingsBig = totalInflowBig - totalOutflowBig;
  const netSavingsCents = Number(netSavingsBig) === 0 ? 0 : Number(netSavingsBig);
  const savingsRateBps =
    totalInflowBig > 0n ? divRoundBigInt(netSavingsBig * BPS_TOTAL_BIG, totalInflowBig) : 0;

  const poolAmountBig = totalInflowBig >= totalOutflowBig ? totalInflowBig : totalOutflowBig;

  if (poolAmountBig === 0n) {
    return {
      currency,
      from_date: input.fromDate,
      to_date: input.toDate,
      total_inflow_cents: 0,
      total_outflow_cents: 0,
      net_savings_cents: 0,
      savings_rate_bps: 0,
      excluded_transfers_count: excludedTxIds.size,
      nodes: [],
      links: [],
    };
  }

  // Column 0: Top 6 INCOME categories + Outras Receitas + optional DEFICIT
  const sortedIncomes = [...incomeCategories.values()].sort((a, b) => {
    if (a.amountBig !== b.amountBig) {
      return a.amountBig > b.amountBig ? -1 : 1;
    }
    return a.label.localeCompare(b.label);
  });

  const col0Raw: RawSideNode[] = [];
  let otherIncomeBig = 0n;
  for (let i = 0; i < sortedIncomes.length; i += 1) {
    const item = sortedIncomes[i]!;
    if (i < MAX_CATEGORY_NODES_PER_SIDE) {
      col0Raw.push({
        id: `income:${i + 1}`,
        label: item.label,
        column: 0,
        group: 'INCOME',
        category: item.label,
        amountBig: item.amountBig,
      });
    } else {
      otherIncomeBig += item.amountBig;
    }
  }
  if (otherIncomeBig > 0n) {
    col0Raw.push({
      id: 'income:other',
      label: 'Outras Receitas',
      column: 0,
      group: 'INCOME',
      category: 'Outras Receitas',
      amountBig: otherIncomeBig,
    });
  }
  if (totalOutflowBig > totalInflowBig) {
    col0Raw.push({
      id: 'deficit:pool',
      label: 'Déficit / Uso de Reserva',
      column: 0,
      group: 'DEFICIT',
      category: null,
      amountBig: totalOutflowBig - totalInflowBig,
    });
  }

  // Column 2: Top 6 EXPENSE categories + Outros + CARD + RESERVE + optional NET_SAVINGS
  const sortedExpenses = [...expenseCategories.values()].sort((a, b) => {
    if (a.amountBig !== b.amountBig) {
      return a.amountBig > b.amountBig ? -1 : 1;
    }
    return a.label.localeCompare(b.label);
  });

  const col2Raw: RawSideNode[] = [];
  let otherExpenseBig = 0n;
  for (let i = 0; i < sortedExpenses.length; i += 1) {
    const item = sortedExpenses[i]!;
    if (i < MAX_CATEGORY_NODES_PER_SIDE) {
      col2Raw.push({
        id: `expense:${i + 1}`,
        label: item.label,
        column: 2,
        group: 'EXPENSE',
        category: item.label,
        amountBig: item.amountBig,
      });
    } else {
      otherExpenseBig += item.amountBig;
    }
  }
  if (otherExpenseBig > 0n) {
    col2Raw.push({
      id: 'expense:other',
      label: 'Outros',
      column: 2,
      group: 'EXPENSE',
      category: 'Outros',
      amountBig: otherExpenseBig,
    });
  }
  if (cardTotalBig > 0n) {
    col2Raw.push({
      id: 'card:total',
      label: 'Cartões de Crédito',
      column: 2,
      group: 'CARD',
      category: 'Cartões de Crédito',
      amountBig: cardTotalBig,
    });
  }
  if (reserveTotalBig > 0n) {
    col2Raw.push({
      id: 'reserve:total',
      label: 'Reservas & Investimentos',
      column: 2,
      group: 'RESERVE',
      category: 'Reservas & Investimentos',
      amountBig: reserveTotalBig,
    });
  }
  if (totalInflowBig > totalOutflowBig) {
    col2Raw.push({
      id: 'savings:net',
      label: 'Poupança Líquida',
      column: 2,
      group: 'NET_SAVINGS',
      category: null,
      amountBig: totalInflowBig - totalOutflowBig,
    });
  }

  const col0Nodes = assignColumnShareBps(col0Raw, poolAmountBig);
  const poolNode: SankeyNodeItem = {
    id: POOL_NODE_ID,
    label: 'Renda Consolidada',
    column: 1,
    group: 'POOL',
    category: null,
    amount_cents: Number(poolAmountBig),
    share_bps: BASIS_POINTS_TOTAL,
  };
  const col2Nodes = assignColumnShareBps(col2Raw, poolAmountBig);

  const links: SankeyLinkItem[] = [];
  for (const node of col0Nodes) {
    links.push({
      source_id: node.id,
      target_id: POOL_NODE_ID,
      amount_cents: node.amount_cents,
      share_bps: node.share_bps,
      group: node.group as SankeyLinkGroup,
    });
  }
  for (const node of col2Nodes) {
    links.push({
      source_id: POOL_NODE_ID,
      target_id: node.id,
      amount_cents: node.amount_cents,
      share_bps: node.share_bps,
      group: node.group as SankeyLinkGroup,
    });
  }

  return {
    currency,
    from_date: input.fromDate,
    to_date: input.toDate,
    total_inflow_cents: totalInflowCents,
    total_outflow_cents: totalOutflowCents,
    net_savings_cents: netSavingsCents,
    savings_rate_bps: savingsRateBps,
    excluded_transfers_count: excludedTxIds.size,
    nodes: [...col0Nodes, poolNode, ...col2Nodes],
    links,
  };
}
