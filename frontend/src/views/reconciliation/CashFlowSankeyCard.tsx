import {
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  Eye,
  EyeOff,
  GitFork,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../../api/client';
import type {
  CashFlowSankeyResponse,
  SankeyGroup,
  SankeyLinkItem,
  SankeyNodeItem,
} from '../../api/types';
import { Badge } from '../../components/Badge';
import type { AppTab } from '../../components/TabNav';
import { usePrivacy } from '../../context/PrivacyContext';
import { useTheme } from '../../context/ThemeContext';
import { useI18n } from '../../i18n/I18nContext';
import { getCategoryLabel } from '../../lib/categories';

const SANKEY_PERIOD_OPTIONS = [1, 3, 6, 12] as const;

export interface CashFlowSankeyCardProps {
  workspaceId: string;
  onNavigate?: (tab: AppTab) => void;
  sectionId?: string;
  refreshTrigger?: number;
}

interface PositionedNode extends SankeyNodeItem {
  x: number;
  y: number;
  width: number;
  height: number;
  displayLabel: string;
}

interface PositionedLink {
  key: string;
  link: SankeyLinkItem;
  source: PositionedNode;
  target: PositionedNode;
  pathD: string;
}

function getGroupColor(group: SankeyGroup, isDark: boolean): string {
  switch (group) {
    case 'INCOME':
      return isDark ? '#FF6214' : '#FF5500';
    case 'POOL':
      return isDark ? '#475569' : '#1E293B';
    case 'EXPENSE':
      return isDark ? '#94A3B8' : '#64748B';
    case 'CARD':
      return isDark ? '#FF8F4D' : '#FF8533';
    case 'RESERVE':
      return isDark ? '#FF7833' : '#D9480F';
    case 'NET_SAVINGS':
      return isDark ? '#FF6214' : '#FF5500';
    case 'DEFICIT':
      return isDark ? '#F87171' : '#DC2626';
  }
}

function truncateLabel(text: string, maxLen: number): string {
  if (text.length <= maxLen) {
    return text;
  }
  return `${text.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function CashFlowSankeyCard({
  workspaceId,
  onNavigate,
  sectionId,
  refreshTrigger = 0,
}: CashFlowSankeyCardProps) {
  const { isPrivacyMasked } = usePrivacy();
  const { isDark } = useTheme();
  const {
    locale,
    t,
    formatCurrency,
    formatDate,
    formatPercentFromBps,
    formatApiError,
  } = useI18n();

  const [months, setMonths] = useState<number>(3);
  const [localPercentPrivacy, setLocalPercentPrivacy] = useState<boolean>(isPrivacyMasked);
  const [retryTick, setRetryTick] = useState(0);
  const [data, setData] = useState<CashFlowSankeyResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [hoveredLinkKey, setHoveredLinkKey] = useState<string | null>(null);

  // Auto-enable %-only privacy when global Privacy Mask turns ON
  useEffect(() => {
    if (isPrivacyMasked) {
      setLocalPercentPrivacy(true);
    }
  }, [isPrivacyMasked]);

  const isMoneyMasked = isPrivacyMasked || localPercentPrivacy;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setErrorMsg(null);
    api
      .getCashFlowSankey(workspaceId, { months })
      .then((res) => {
        if (!cancelled) {
          setData(res);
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
  }, [workspaceId, months, refreshTrigger, retryTick, formatApiError]);

  const handleRetry = () => {
    setRetryTick((n) => n + 1);
  };

  const resolveNodeLabel = useCallback(
    (node: SankeyNodeItem): string => {
      if (node.group === 'POOL') {
        return t.intelligence.sankey.poolDefaultLabel;
      }
      if (node.group === 'NET_SAVINGS') {
        return t.intelligence.sankey.netSavingsNodeLabel;
      }
      if (node.group === 'DEFICIT') {
        return t.intelligence.sankey.deficitNodeLabel;
      }
      if (node.group === 'CARD' && node.id === 'card:total') {
        return t.intelligence.sankey.legendCard;
      }
      if (node.group === 'RESERVE' && node.id === 'reserve:total') {
        return t.intelligence.sankey.legendReserve;
      }
      if (node.category) {
        return getCategoryLabel(node.category, locale);
      }
      return node.label;
    },
    [locale, t],
  );

  // Compute responsive 3-column SVG Sankey geometry (zero external libs)
  const layout = useMemo(() => {
    const nodes = data?.nodes ?? [];
    const links = data?.links ?? [];

    if (nodes.length === 0 || links.length === 0) {
      return null;
    }

    const svgWidth = 920;
    const nodeWidth = 14;
    const colX: Record<0 | 1 | 2, number> = {
      0: 186,
      1: 453,
      2: 720,
    };

    const byCol: Record<0 | 1 | 2, SankeyNodeItem[]> = {
      0: [],
      1: [],
      2: [],
    };
    for (const node of nodes) {
      byCol[node.column].push(node);
    }

    const maxSideNodes = Math.max(byCol[0].length, byCol[2].length, 1);
    const padTop = 52;
    const padBottom = 26;
    const nodeGap = 14;
    const minNodeH = 20;
    const svgHeight = Math.max(310, padTop + padBottom + maxSideNodes * 46);
    const availableH = svgHeight - padTop - padBottom;

    const positionedById = new Map<string, PositionedNode>();
    const positionedNodes: PositionedNode[] = [];

    for (const col of [0, 1, 2] as const) {
      const colNodes = byCol[col];
      if (colNodes.length === 0) {
        continue;
      }
      const totalCents = colNodes.reduce(
        (sum, n) => sum + Math.max(0, n.amount_cents),
        0,
      );
      const gapsTotal = Math.max(0, colNodes.length - 1) * nodeGap;
      const usableH = Math.max(minNodeH * colNodes.length, availableH - gapsTotal);

      let rawHeights = colNodes.map((n) => {
        if (totalCents <= 0) {
          return usableH / colNodes.length;
        }
        return Math.max(minNodeH, (Math.max(0, n.amount_cents) / totalCents) * usableH);
      });

      const rawSum = rawHeights.reduce((a, b) => a + b, 0);
      if (rawSum > usableH && rawSum > 0) {
        const scale = usableH / rawSum;
        rawHeights = rawHeights.map((h) => Math.max(12, h * scale));
      }

      const finalTotalH =
        rawHeights.reduce((a, b) => a + b, 0) + gapsTotal;
      let cursorY = padTop + Math.max(0, (availableH - finalTotalH) / 2);

      colNodes.forEach((node, idx) => {
        const h = rawHeights[idx] ?? minNodeH;
        const positioned: PositionedNode = {
          ...node,
          x: colX[col],
          y: cursorY,
          width: nodeWidth,
          height: h,
          displayLabel: resolveNodeLabel(node),
        };
        positionedById.set(node.id, positioned);
        positionedNodes.push(positioned);
        cursorY += h + nodeGap;
      });
    }

    // Track outgoing and incoming flow totals per node for exact ribbon attachment offsets
    const outTotalByNode = new Map<string, number>();
    const inTotalByNode = new Map<string, number>();
    for (const link of links) {
      outTotalByNode.set(
        link.source_id,
        (outTotalByNode.get(link.source_id) ?? 0) + Math.max(0, link.amount_cents),
      );
      inTotalByNode.set(
        link.target_id,
        (inTotalByNode.get(link.target_id) ?? 0) + Math.max(0, link.amount_cents),
      );
    }

    // Sort links by target y, then source y so ribbons never needlessly cross
    const sortedLinks = [...links].sort((a, b) => {
      const aSrc = positionedById.get(a.source_id);
      const bSrc = positionedById.get(b.source_id);
      const aTgt = positionedById.get(a.target_id);
      const bTgt = positionedById.get(b.target_id);
      const srcDiff = (aSrc?.y ?? 0) - (bSrc?.y ?? 0);
      if (Math.abs(srcDiff) > 0.5) return srcDiff;
      return (aTgt?.y ?? 0) - (bTgt?.y ?? 0);
    });

    const outOffsetByNode = new Map<string, number>();
    const inOffsetByNode = new Map<string, number>();
    const positionedLinks: PositionedLink[] = [];

    sortedLinks.forEach((link, idx) => {
      const source = positionedById.get(link.source_id);
      const target = positionedById.get(link.target_id);
      if (!source || !target) {
        return;
      }

      const amt = Math.max(0, link.amount_cents);
      const srcDenom = Math.max(1, outTotalByNode.get(source.id) ?? amt);
      const tgtDenom = Math.max(1, inTotalByNode.get(target.id) ?? amt);

      const srcRibbonH = Math.max(2, (amt / srcDenom) * source.height);
      const tgtRibbonH = Math.max(2, (amt / tgtDenom) * target.height);

      const srcStartOffset = outOffsetByNode.get(source.id) ?? 0;
      const tgtStartOffset = inOffsetByNode.get(target.id) ?? 0;

      const y0Top = source.y + srcStartOffset;
      const y0Bot = Math.min(source.y + source.height, y0Top + srcRibbonH);
      const y1Top = target.y + tgtStartOffset;
      const y1Bot = Math.min(target.y + target.height, y1Top + tgtRibbonH);

      outOffsetByNode.set(source.id, srcStartOffset + srcRibbonH);
      inOffsetByNode.set(target.id, tgtStartOffset + tgtRibbonH);

      const x0 = source.x + source.width;
      const x1 = target.x;
      const mx = (x0 + x1) / 2;

      const pathD = [
        `M ${x0.toFixed(1)} ${y0Top.toFixed(1)}`,
        `C ${mx.toFixed(1)} ${y0Top.toFixed(1)}, ${mx.toFixed(1)} ${y1Top.toFixed(1)}, ${x1.toFixed(1)} ${y1Top.toFixed(1)}`,
        `L ${x1.toFixed(1)} ${y1Bot.toFixed(1)}`,
        `C ${mx.toFixed(1)} ${y1Bot.toFixed(1)}, ${mx.toFixed(1)} ${y0Bot.toFixed(1)}, ${x0.toFixed(1)} ${y0Bot.toFixed(1)}`,
        'Z',
      ].join(' ');

      positionedLinks.push({
        key: `${link.source_id}->${link.target_id}-${idx}`,
        link,
        source,
        target,
        pathD,
      });
    });

    const hasDeficit = positionedNodes.some((n) => n.group === 'DEFICIT');

    return {
      svgWidth,
      svgHeight,
      nodes: positionedNodes,
      links: positionedLinks,
      colX,
      nodeWidth,
      hasDeficit,
    };
  }, [data, resolveNodeLabel]);

  const activeLink = useMemo(
    () => (hoveredLinkKey && layout ? layout.links.find((l) => l.key === hoveredLinkKey) ?? null : null),
    [hoveredLinkKey, layout],
  );

  const activeNode = useMemo(
    () => (hoveredNodeId && layout ? layout.nodes.find((n) => n.id === hoveredNodeId) ?? null : null),
    [hoveredNodeId, layout],
  );

  const periodLabel = (m: number): string => {
    if (m === 1) return t.intelligence.sankey.period1m;
    if (m === 6) return t.intelligence.sankey.period6m;
    if (m === 12) return t.intelligence.sankey.period12m;
    return t.intelligence.sankey.period3m;
  };

  const currency = data?.currency ?? 'BRL';
  const primaryTextColor = isDark ? '#F3F4F6' : '#111317';
  const secondaryTextColor = isDark ? '#94A3B8' : '#64748B';
  const columnHeaderColor = isDark ? '#7D8BA1' : '#94A3B8';

  const handleDrillDown = () => {
    onNavigate?.('ledger');
  };

  return (
    <section id={sectionId} className="qg-card rounded-2xl p-6">
      {/* Header + Controls */}
      <div className="mb-5 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#FFF0E6] text-[#FF5500]">
              <GitFork className="h-4 w-4" />
            </div>
            <h2 className="font-display text-base font-semibold text-[#111317]">
              {t.intelligence.sankey.title}
            </h2>
            {data ? (
              <Badge
                tone={data.excluded_transfers_count > 0 ? 'orange' : 'neutral'}
                className="font-num"
              >
                <ArrowLeftRight className="h-3 w-3" />
                {data.excluded_transfers_count > 0
                  ? t.intelligence.sankey.excludedTransfersBadge(data.excluded_transfers_count)
                  : t.intelligence.sankey.zeroTransfersBadge}
              </Badge>
            ) : null}
          </div>
          <p className="mt-1.5 text-xs text-[#64748B]">
            {t.intelligence.sankey.subtitle}
            {data ? (
              <span className="font-num ml-1.5 text-[#94A3B8]">
                ({formatDate(data.from_date)} – {formatDate(data.to_date)})
              </span>
            ) : null}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* %-Only Privacy Toggle */}
          <button
            type="button"
            aria-pressed={isMoneyMasked}
            title={
              isPrivacyMasked
                ? t.intelligence.sankey.percentPrivacyGlobalHint
                : t.intelligence.sankey.percentPrivacyActiveTooltip
            }
            onClick={() => {
              if (!isPrivacyMasked) {
                setLocalPercentPrivacy((prev) => !prev);
              }
            }}
            className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition-colors ${
              isMoneyMasked
                ? 'border-[#FF5500] bg-[#FFF0E6] text-[#D9480F]'
                : 'border-[#E2E8F0] bg-white text-[#475569] hover:border-[#FFD8BF] hover:bg-[#FFF0E6] hover:text-[#D9480F]'
            }`}
          >
            {isMoneyMasked ? (
              <EyeOff className="h-3.5 w-3.5" />
            ) : (
              <Eye className="h-3.5 w-3.5" />
            )}
            <span>{t.intelligence.sankey.percentPrivacyLabel}</span>
          </button>

          {/* Period Selector (1m / 3m / 6m / 12m) */}
          <div
            role="group"
            aria-label={t.intelligence.sankey.periodSelectorAria}
            className="inline-flex items-center rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] p-1"
          >
            {SANKEY_PERIOD_OPTIONS.map((m) => {
              const active = months === m;
              return (
                <button
                  key={m}
                  type="button"
                  disabled={loading}
                  aria-pressed={active}
                  onClick={() => setMonths(m)}
                  className={`font-num rounded-lg px-2.5 py-1 text-xs font-semibold transition-colors ${
                    active
                      ? 'bg-[#FF5500] text-white shadow-xs'
                      : 'text-[#64748B] hover:text-[#111317]'
                  }`}
                >
                  {periodLabel(m)}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* %-Only Privacy Active Notice */}
      {isMoneyMasked ? (
        <div className="mb-4 flex items-center gap-2 rounded-xl border border-[#FFD8BF] bg-[#FFF0E6]/60 px-3.5 py-2 text-[11px] font-medium text-[#9A3412]">
          <EyeOff className="h-3.5 w-3.5 shrink-0 text-[#D9480F]" />
          <span>
            {isPrivacyMasked
              ? t.intelligence.sankey.percentPrivacyGlobalHint
              : t.intelligence.sankey.percentPrivacyActiveBanner}
          </span>
        </div>
      ) : null}

      {errorMsg ? (
        <div
          role="alert"
          className="mb-4 flex items-center justify-between gap-3 rounded-xl border border-red-200 bg-[#FEF2F2] px-4 py-3 text-xs text-[#DC2626]"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
          <button
            type="button"
            onClick={handleRetry}
            className="rounded-lg border border-red-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-[#DC2626] hover:bg-[#FEF2F2]"
          >
            {t.common.retry}
          </button>
        </div>
      ) : null}

      {/* Summary KPI Row */}
      {loading && !data ? (
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {[0, 1, 2, 3].map((k) => (
              <div key={k} className="qg-skeleton h-18 rounded-xl" />
            ))}
          </div>
          <div className="qg-skeleton h-72 rounded-xl" />
        </div>
      ) : data ? (
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="qg-well rounded-xl px-4 py-3">
              <p className="text-[11px] font-medium text-[#64748B]">
                {t.intelligence.sankey.totalInflowLabel}
              </p>
              <p
                className={`font-num mt-1 font-display text-base font-bold ${
                  isMoneyMasked ? 'select-none tracking-wider text-[#64748B]' : 'text-[#111317]'
                }`}
                aria-label={isMoneyMasked ? t.common.maskedAmountAria : undefined}
              >
                {formatCurrency(data.total_inflow_cents, currency, {
                  masked: isMoneyMasked,
                })}
              </p>
            </div>

            <div className="qg-well rounded-xl px-4 py-3">
              <p className="text-[11px] font-medium text-[#64748B]">
                {t.intelligence.sankey.totalOutflowLabel}
              </p>
              <p
                className={`font-num mt-1 font-display text-base font-bold ${
                  isMoneyMasked ? 'select-none tracking-wider text-[#64748B]' : 'text-[#475569]'
                }`}
                aria-label={isMoneyMasked ? t.common.maskedAmountAria : undefined}
              >
                {formatCurrency(data.total_outflow_cents, currency, {
                  masked: isMoneyMasked,
                })}
              </p>
            </div>

            <div
              className={`rounded-xl border px-4 py-3 ${
                data.net_savings_cents < 0
                  ? 'border-red-200 bg-[#FEF2F2]'
                  : 'border-[#FFD8BF] bg-[#FFF0E6]/60'
              }`}
            >
              <p
                className={`text-[11px] font-semibold ${
                  data.net_savings_cents < 0 ? 'text-[#DC2626]' : 'text-[#D9480F]'
                }`}
              >
                {t.intelligence.sankey.netSavingsLabel}
              </p>
              <p
                className={`font-num mt-1 font-display text-base font-bold ${
                  isMoneyMasked
                    ? 'select-none tracking-wider text-[#64748B]'
                    : data.net_savings_cents < 0
                      ? 'text-[#DC2626]'
                      : 'text-[#111317]'
                }`}
                aria-label={isMoneyMasked ? t.common.maskedAmountAria : undefined}
              >
                {formatCurrency(data.net_savings_cents, currency, {
                  masked: isMoneyMasked,
                  showSign: true,
                })}
              </p>
            </div>

            <div className="qg-well rounded-xl px-4 py-3">
              <p className="text-[11px] font-medium text-[#64748B]">
                {t.intelligence.sankey.savingsRateLabel}
              </p>
              <p
                className={`font-num mt-1 font-display text-base font-bold ${
                  data.savings_rate_bps < 0 ? 'text-[#DC2626]' : 'text-[#D9480F]'
                }`}
              >
                {formatPercentFromBps(data.savings_rate_bps, {
                  showSign: data.savings_rate_bps < 0,
                  trimTrailingZeros: true,
                })}
              </p>
            </div>
          </div>

          {/* Interactive SVG Diagram */}
          {!layout ? (
            <div className="qg-well flex flex-col items-center justify-center rounded-xl px-4 py-12 text-center">
              <GitFork className="mb-2 h-6 w-6 text-[#94A3B8]" />
              <h3 className="text-xs font-semibold text-[#111317]">
                {t.intelligence.sankey.emptyTitle}
              </h3>
              <p className="mt-1 max-w-md text-xs text-[#64748B]">
                {t.intelligence.sankey.emptyBody}
              </p>
            </div>
          ) : (
            <div className="qg-well rounded-xl p-4">
              {/* Live Hover Inspector & Drill-Down Bar */}
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#E2E8F0] bg-white px-3.5 py-2 text-xs">
                {activeLink ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-[#111317]">
                      {activeLink.source.displayLabel}
                    </span>
                    <ArrowRight className="h-3.5 w-3.5 text-[#94A3B8]" />
                    <span className="font-semibold text-[#111317]">
                      {activeLink.target.displayLabel}
                    </span>
                    <Badge
                      tone={activeLink.link.group === 'DEFICIT' ? 'danger' : 'orange'}
                      className="font-num"
                    >
                      {formatPercentFromBps(activeLink.link.share_bps, {
                        trimTrailingZeros: true,
                      })}
                    </Badge>
                    <span className="font-num font-semibold text-[#475569]">
                      {formatCurrency(activeLink.link.amount_cents, currency, {
                        masked: isMoneyMasked,
                      })}
                    </span>
                  </div>
                ) : activeNode ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className="h-2.5 w-2.5 rounded-xs"
                      style={{
                        backgroundColor: getGroupColor(activeNode.group, isDark),
                      }}
                    />
                    <span className="font-semibold text-[#111317]">
                      {activeNode.displayLabel}
                    </span>
                    <Badge
                      tone={activeNode.group === 'DEFICIT' ? 'danger' : 'orange'}
                      className="font-num"
                    >
                      {formatPercentFromBps(activeNode.share_bps, {
                        trimTrailingZeros: true,
                      })}
                    </Badge>
                    <span className="font-num font-semibold text-[#475569]">
                      {formatCurrency(activeNode.amount_cents, currency, {
                        masked: isMoneyMasked,
                      })}
                    </span>
                  </div>
                ) : (
                  <span className="text-[#64748B]">
                    {t.intelligence.sankey.hoverInspectorPrompt}
                  </span>
                )}

                {onNavigate ? (
                  <button
                    type="button"
                    onClick={handleDrillDown}
                    className="inline-flex shrink-0 items-center gap-1 text-[11px] font-semibold text-[#FF5500] transition-colors hover:text-[#D9480F]"
                  >
                    <span>{t.intelligence.sankey.openLedgerCta}</span>
                    <ArrowRight className="h-3 w-3" />
                  </button>
                ) : null}
              </div>

              {/* Responsive 3-Column Bezier Sankey SVG */}
              <div className="overflow-x-auto">
                <svg
                  viewBox={`0 0 ${layout.svgWidth} ${layout.svgHeight}`}
                  className="w-full min-w-[680px] select-none"
                  style={{ height: `${Math.min(440, layout.svgHeight)}px` }}
                  role="img"
                  aria-label={t.intelligence.sankey.chartAria}
                  onMouseLeave={() => {
                    setHoveredNodeId(null);
                    setHoveredLinkKey(null);
                  }}
                >
                  {/* Column headers */}
                  <text
                    x={layout.colX[0] + layout.nodeWidth}
                    y={20}
                    textAnchor="end"
                    fontSize="11"
                    fontWeight="600"
                    fill={columnHeaderColor}
                  >
                    {t.intelligence.sankey.colInflows}
                  </text>
                  <text
                    x={layout.colX[1] + layout.nodeWidth / 2}
                    y={20}
                    textAnchor="middle"
                    fontSize="11"
                    fontWeight="600"
                    fill={columnHeaderColor}
                  >
                    {t.intelligence.sankey.colPool}
                  </text>
                  <text
                    x={layout.colX[2]}
                    y={20}
                    textAnchor="start"
                    fontSize="11"
                    fontWeight="600"
                    fill={columnHeaderColor}
                  >
                    {t.intelligence.sankey.colDestinations}
                  </text>

                  {/* Bezier Ribbons */}
                  {layout.links.map((item) => {
                    const isHoverActive =
                      hoveredLinkKey !== null || hoveredNodeId !== null;
                    const isHighlighted =
                      hoveredLinkKey === item.key ||
                      (hoveredNodeId !== null &&
                        (item.source.id === hoveredNodeId ||
                          item.target.id === hoveredNodeId));
                    const fillOpacity = !isHoverActive
                      ? 0.34
                      : isHighlighted
                        ? 0.72
                        : 0.1;

                    const ribbonColor = getGroupColor(item.link.group, isDark);
                    const pctText = formatPercentFromBps(item.link.share_bps, {
                      trimTrailingZeros: true,
                    });

                    return (
                      <path
                        key={item.key}
                        d={item.pathD}
                        fill={ribbonColor}
                        fillOpacity={fillOpacity}
                        className={`transition-opacity duration-150 ${
                          onNavigate ? 'cursor-pointer' : ''
                        }`}
                        role={onNavigate ? 'button' : undefined}
                        tabIndex={onNavigate ? 0 : undefined}
                        aria-label={t.intelligence.sankey.linkAria(
                          item.source.displayLabel,
                          item.target.displayLabel,
                          pctText,
                        )}
                        onMouseEnter={() => {
                          setHoveredLinkKey(item.key);
                          setHoveredNodeId(null);
                        }}
                        onFocus={() => {
                          setHoveredLinkKey(item.key);
                          setHoveredNodeId(null);
                        }}
                        onClick={onNavigate ? handleDrillDown : undefined}
                        onKeyDown={
                          onNavigate
                            ? (e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  handleDrillDown();
                                }
                              }
                            : undefined
                        }
                      >
                        <title>
                          {`${item.source.displayLabel} → ${item.target.displayLabel}: ${pctText} (${formatCurrency(
                            item.link.amount_cents,
                            currency,
                            { masked: isMoneyMasked },
                          )})`}
                        </title>
                      </path>
                    );
                  })}

                  {/* Nodes & Crisp Labels */}
                  {layout.nodes.map((node) => {
                    const isHoverActive =
                      hoveredLinkKey !== null || hoveredNodeId !== null;
                    const isConnectedToHoveredLink =
                      activeLink !== null &&
                      (activeLink.source.id === node.id ||
                        activeLink.target.id === node.id);
                    const isConnectedToHoveredNode =
                      hoveredNodeId === node.id ||
                      (hoveredNodeId !== null &&
                        layout.links.some(
                          (l) =>
                            (l.source.id === hoveredNodeId && l.target.id === node.id) ||
                            (l.target.id === hoveredNodeId && l.source.id === node.id),
                        ));
                    const nodeOpacity = !isHoverActive
                      ? 1
                      : isConnectedToHoveredLink || isConnectedToHoveredNode
                        ? 1
                        : 0.42;

                    const nodeColor = getGroupColor(node.group, isDark);
                    const sharePct = formatPercentFromBps(node.share_bps, {
                      trimTrailingZeros: true,
                    });
                    const amountText = formatCurrency(node.amount_cents, currency, {
                      masked: isMoneyMasked,
                    });
                    const metricLine = `${sharePct} · ${amountText}`;
                    const midY = node.y + node.height / 2;

                    return (
                      <g
                        key={node.id}
                        style={{ opacity: nodeOpacity }}
                        className={`transition-opacity duration-150 ${
                          onNavigate ? 'cursor-pointer' : ''
                        }`}
                        role={onNavigate ? 'button' : undefined}
                        tabIndex={onNavigate ? 0 : undefined}
                        aria-label={t.intelligence.sankey.nodeAria(
                          node.displayLabel,
                          sharePct,
                          amountText,
                        )}
                        onMouseEnter={() => {
                          setHoveredNodeId(node.id);
                          setHoveredLinkKey(null);
                        }}
                        onFocus={() => {
                          setHoveredNodeId(node.id);
                          setHoveredLinkKey(null);
                        }}
                        onClick={onNavigate ? handleDrillDown : undefined}
                        onKeyDown={
                          onNavigate
                            ? (e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  handleDrillDown();
                                }
                              }
                            : undefined
                        }
                      >
                        <rect
                          x={node.x}
                          y={node.y}
                          width={node.width}
                          height={node.height}
                          rx="4"
                          fill={nodeColor}
                        />

                        {node.column === 0 ? (
                          <>
                            <text
                              x={node.x - 10}
                              y={midY - 2}
                              textAnchor="end"
                              fontSize="11.5"
                              fontWeight="600"
                              fill={primaryTextColor}
                            >
                              {truncateLabel(node.displayLabel, 22)}
                            </text>
                            <text
                              x={node.x - 10}
                              y={midY + 12}
                              textAnchor="end"
                              fontSize="10.5"
                              fontWeight="500"
                              fill={
                                node.group === 'DEFICIT'
                                  ? getGroupColor('DEFICIT', isDark)
                                  : secondaryTextColor
                              }
                            >
                              {metricLine}
                            </text>
                          </>
                        ) : node.column === 1 ? (
                          <>
                            <text
                              x={node.x + node.width / 2}
                              y={Math.max(36, node.y - 16)}
                              textAnchor="middle"
                              fontSize="11.5"
                              fontWeight="700"
                              fill={primaryTextColor}
                            >
                              {truncateLabel(node.displayLabel, 26)}
                            </text>
                            <text
                              x={node.x + node.width / 2}
                              y={Math.max(48, node.y - 4)}
                              textAnchor="middle"
                              fontSize="10.5"
                              fontWeight="600"
                              fill={secondaryTextColor}
                            >
                              {`${sharePct} · ${amountText}`}
                            </text>
                          </>
                        ) : (
                          <>
                            <text
                              x={node.x + node.width + 10}
                              y={midY - 2}
                              textAnchor="start"
                              fontSize="11.5"
                              fontWeight="600"
                              fill={primaryTextColor}
                            >
                              {truncateLabel(node.displayLabel, 22)}
                            </text>
                            <text
                              x={node.x + node.width + 10}
                              y={midY + 12}
                              textAnchor="start"
                              fontSize="10.5"
                              fontWeight="500"
                              fill={
                                node.group === 'NET_SAVINGS' || node.group === 'RESERVE'
                                  ? getGroupColor('RESERVE', isDark)
                                  : secondaryTextColor
                              }
                            >
                              {metricLine}
                            </text>
                          </>
                        )}

                        <title>
                          {`${node.displayLabel}: ${sharePct} (${amountText})`}
                        </title>
                      </g>
                    );
                  })}
                </svg>
              </div>

              {/* Legend (QG Bank Palette — Zero Unapproved Green!) */}
              <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-[#E2E8F0] pt-3 text-[11px] text-[#64748B]">
                <div className="flex flex-wrap items-center gap-3.5">
                  <span className="inline-flex items-center gap-1.5">
                    <span
                      className="h-2.5 w-2.5 rounded-xs"
                      style={{ backgroundColor: getGroupColor('INCOME', isDark) }}
                    />
                    <span>{t.intelligence.sankey.legendIncome}</span>
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span
                      className="h-2.5 w-2.5 rounded-xs"
                      style={{ backgroundColor: getGroupColor('EXPENSE', isDark) }}
                    />
                    <span>{t.intelligence.sankey.legendExpense}</span>
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span
                      className="h-2.5 w-2.5 rounded-xs"
                      style={{ backgroundColor: getGroupColor('CARD', isDark) }}
                    />
                    <span>{t.intelligence.sankey.legendCard}</span>
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span
                      className="h-2.5 w-2.5 rounded-xs"
                      style={{ backgroundColor: getGroupColor('RESERVE', isDark) }}
                    />
                    <span>{t.intelligence.sankey.legendReserve}</span>
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span
                      className="h-2.5 w-2.5 rounded-xs"
                      style={{ backgroundColor: getGroupColor('NET_SAVINGS', isDark) }}
                    />
                    <span>{t.intelligence.sankey.legendNetSavings}</span>
                  </span>
                  {layout.hasDeficit ? (
                    <span className="inline-flex items-center gap-1.5">
                      <span
                        className="h-2.5 w-2.5 rounded-xs"
                        style={{ backgroundColor: getGroupColor('DEFICIT', isDark) }}
                      />
                      <span>{t.intelligence.sankey.legendDeficit}</span>
                    </span>
                  ) : null}
                </div>

                {onNavigate ? (
                  <span className="text-[11px] text-[#94A3B8]">
                    {t.intelligence.sankey.drillDownHint}
                  </span>
                ) : null}
              </div>
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
}
