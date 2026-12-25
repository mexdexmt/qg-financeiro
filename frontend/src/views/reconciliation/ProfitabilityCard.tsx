import { BarChart3, Info, TrendingUp } from 'lucide-react';
import { useState } from 'react';
import type { PortfolioProfitabilitySummary } from '../../api/types';
import { Badge } from '../../components/Badge';
import { MoneyAmount } from '../../components/MoneyAmount';
import { usePrivacy } from '../../context/PrivacyContext';
import { useTheme } from '../../context/ThemeContext';
import { useI18n } from '../../i18n/I18nContext';

const PERIOD_OPTIONS = [3, 6, 12] as const;

export interface ProfitabilityCardProps {
  profitability: PortfolioProfitabilitySummary | null;
  periodMonths: number;
  loading: boolean;
  onChangePeriod: (months: number) => void;
}

export function ProfitabilityCard({
  profitability,
  periodMonths,
  loading,
  onChangePeriod,
}: ProfitabilityCardProps) {
  const { isPrivacyMasked } = usePrivacy();
  const { isDark } = useTheme();
  const { t, formatMonthLabel, formatPercentFromBps } = useI18n();

  const [hoveredMonth, setHoveredMonth] = useState<string | null>(null);

  const periodLabel = (months: number): string => {
    if (months === 3) return t.intelligence.period3m;
    if (months === 12) return t.intelligence.period12m;
    return t.intelligence.period6m;
  };

  const series = profitability?.monthly_series ?? [];
  const activePoint =
    (hoveredMonth ? series.find((p) => p.year_month === hoveredMonth) : null) ??
    (series.length > 0 ? series[series.length - 1] ?? null : null);

  // Determine chart vertical scale (handles both positive & negative portfolio returns cleanly)
  const displaySeries = isPrivacyMasked
    ? series.map((pt, idx) => ({
        year_month: pt.year_month,
        portfolio_return_bps: 75 + ((idx * 17) % 45),
        cdi_bps: 90,
        ipca_bps: 38,
      }))
    : series;

  let maxBps = 120;
  let minBps = 0;
  for (const pt of displaySeries) {
    maxBps = Math.max(maxBps, pt.portfolio_return_bps, pt.cdi_bps, pt.ipca_bps);
    minBps = Math.min(minBps, pt.portfolio_return_bps, pt.cdi_bps, pt.ipca_bps);
  }
  const paddedMax = Math.ceil(maxBps / 50) * 50 + 25;
  const paddedMin = minBps < 0 ? Math.floor(minBps / 50) * 50 - 25 : 0;
  const totalSpan = Math.max(100, paddedMax - paddedMin);

  const svgWidth = Math.max(460, displaySeries.length * 74);
  const svgHeight = 196;
  const padTop = 16;
  const padBottom = 34;
  const padLeft = 14;
  const padRight = 14;
  const plotHeight = svgHeight - padTop - padBottom;
  const plotWidth = svgWidth - padLeft - padRight;

  const yForBps = (bps: number): number => {
    const ratio = (paddedMax - bps) / totalSpan;
    return padTop + ratio * plotHeight;
  };
  const zeroY = yForBps(0);

  const cdiBarColor = isDark ? '#94A3B8' : '#475569';
  const ipcaBarColor = isDark ? '#475569' : '#CBD5E1';
  const axisLineColor = isDark ? '#2C3344' : '#E2E8F0';
  const labelColor = isDark ? '#94A3B8' : '#64748B';

  return (
    <section
      id="intelligence-profitability"
      className="qg-card rounded-2xl p-6"
    >
      {/* Header + Period Selector */}
      <div className="mb-5 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#FFF0E6] text-[#FF5500]">
              <TrendingUp className="h-4 w-4" />
            </div>
            <h2 className="font-display text-base font-semibold text-[#111317]">
              {t.intelligence.profitabilityTitle}
            </h2>
          </div>
          <p className="mt-1.5 text-xs text-[#64748B]">
            {t.intelligence.profitabilitySubtitle}
          </p>
        </div>

        <div
          role="group"
          aria-label={t.intelligence.periodSelectorAria}
          className="inline-flex items-center rounded-xl border border-[#E2E8F0] bg-[#F9FAFC] p-1"
        >
          {PERIOD_OPTIONS.map((months) => {
            const active = periodMonths === months;
            return (
              <button
                key={months}
                type="button"
                disabled={loading}
                aria-pressed={active}
                onClick={() => onChangePeriod(months)}
                className={`font-num rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                  active
                    ? 'bg-[#FF5500] text-white shadow-xs'
                    : 'text-[#64748B] hover:text-[#111317]'
                }`}
              >
                {periodLabel(months)}
              </button>
            );
          })}
        </div>
      </div>

      {!profitability ? (
        <div className="grid gap-3 sm:grid-cols-4">
          {[0, 1, 2, 3].map((k) => (
            <div key={k} className="qg-skeleton h-20 rounded-xl" />
          ))}
        </div>
      ) : (
        <div className="space-y-5">
          {/* Capital Flow Strip: Opening -> Net Deposits -> Effective Return -> Ending */}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="qg-well rounded-xl px-4 py-3">
              <p className="text-[11px] font-medium text-[#64748B]">
                {t.intelligence.openingPortfolioLabel}
              </p>
              <div className="mt-1 font-display text-base font-bold text-[#111317]">
                <MoneyAmount
                  cents={profitability.opening_portfolio_cents}
                  currency={profitability.currency}
                />
              </div>
            </div>

            <div className="qg-well rounded-xl px-4 py-3">
              <p className="text-[11px] font-medium text-[#64748B]">
                {t.intelligence.netDepositsLabel}
              </p>
              <div className="mt-1 font-display text-base font-bold text-[#111317]">
                <MoneyAmount
                  cents={profitability.net_deposits_cents}
                  currency={profitability.currency}
                  showSign
                />
              </div>
            </div>

            <div className="rounded-xl border border-[#FFD8BF] bg-[#FFF0E6]/60 px-4 py-3">
              <p className="text-[11px] font-semibold text-[#D9480F]">
                {t.intelligence.effectiveReturnLabel}
              </p>
              <div className="mt-1 font-display text-base font-bold text-[#111317]">
                <MoneyAmount
                  cents={profitability.effective_return_cents}
                  currency={profitability.currency}
                  showSign
                  colorize
                />
              </div>
            </div>

            <div className="qg-well rounded-xl px-4 py-3">
              <p className="text-[11px] font-medium text-[#64748B]">
                {t.intelligence.endingPortfolioLabel}
              </p>
              <div className="mt-1 font-display text-base font-bold text-[#111317]">
                <MoneyAmount
                  cents={profitability.ending_portfolio_cents}
                  currency={profitability.currency}
                />
              </div>
            </div>
          </div>

          {/* Benchmark Comparison Cards: Nominal | CDI | % of CDI | IPCA | Real Return */}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            <div className="rounded-xl border border-[#E2E8F0] bg-white px-4 py-3">
              <p className="text-[11px] font-medium text-[#64748B]">
                {t.intelligence.nominalReturnLabel}
              </p>
              <p
                className={`font-num mt-1 text-lg font-bold ${
                  isPrivacyMasked
                    ? 'text-[#64748B]'
                    : profitability.nominal_return_bps < 0
                      ? 'text-[#DC2626]'
                      : 'text-[#111317]'
                }`}
              >
                {isPrivacyMasked
                  ? '•••%'
                  : formatPercentFromBps(profitability.nominal_return_bps, { showSign: true })}
              </p>
            </div>

            <div className="rounded-xl border border-[#E2E8F0] bg-white px-4 py-3">
              <p className="text-[11px] font-medium text-[#64748B]">
                {t.intelligence.cdiBenchmarkLabel}
              </p>
              <p className="font-num mt-1 text-lg font-bold text-[#475569]">
                {formatPercentFromBps(profitability.cdi_benchmark_bps)}
              </p>
            </div>

            <div className="rounded-xl border border-[#E2E8F0] bg-white px-4 py-3">
              <p className="text-[11px] font-medium text-[#64748B]">
                {t.intelligence.pctOfCdiLabel}
              </p>
              <p
                className={`font-num mt-1 text-lg font-bold ${
                  isPrivacyMasked
                    ? 'text-[#64748B]'
                    : profitability.pct_of_cdi_bps >= 10_000
                      ? 'text-[#D9480F]'
                      : 'text-[#111317]'
                }`}
              >
                {isPrivacyMasked
                  ? '•••%'
                  : formatPercentFromBps(profitability.pct_of_cdi_bps)}
              </p>
            </div>

            <div className="rounded-xl border border-[#E2E8F0] bg-white px-4 py-3">
              <p className="text-[11px] font-medium text-[#64748B]">
                {t.intelligence.ipcaBenchmarkLabel}
              </p>
              <p className="font-num mt-1 text-lg font-bold text-[#64748B]">
                {formatPercentFromBps(profitability.ipca_benchmark_bps)}
              </p>
            </div>

            <div
              className={`rounded-xl border px-4 py-3 ${
                !isPrivacyMasked && profitability.real_return_bps < 0
                  ? 'border-red-200 bg-[#FEF2F2]'
                  : 'border-[#FFD8BF] bg-[#FFF0E6]'
              }`}
            >
              <p
                className={`text-[11px] font-semibold ${
                  !isPrivacyMasked && profitability.real_return_bps < 0
                    ? 'text-[#DC2626]'
                    : 'text-[#D9480F]'
                }`}
              >
                {t.intelligence.realReturnLabel}
              </p>
              <p
                className={`font-num mt-1 text-lg font-bold ${
                  isPrivacyMasked
                    ? 'text-[#64748B]'
                    : profitability.real_return_bps < 0
                      ? 'text-[#DC2626]'
                      : 'text-[#D9480F]'
                }`}
              >
                {isPrivacyMasked
                  ? '•••%'
                  : formatPercentFromBps(profitability.real_return_bps, { showSign: true })}
              </p>
              <p className="text-[10px] text-[#64748B]">{t.intelligence.realReturnSub}</p>
            </div>
          </div>

          {/* Comparative Monthly Bar Chart (QG Orange vs. Graphite/Slate — Zero Green) */}
          <div className="qg-well rounded-xl p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <BarChart3 className="h-4 w-4 text-[#FF5500]" />
                <h3 className="text-xs font-semibold text-[#111317]">
                  {t.intelligence.chartTitle}
                </h3>
              </div>

              <div className="flex flex-wrap items-center gap-3 text-[11px] text-[#64748B]">
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-xs bg-[#FF5500]" />
                  <span>{t.intelligence.chartLegendPortfolio}</span>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span
                    className="h-2.5 w-2.5 rounded-xs"
                    style={{ backgroundColor: cdiBarColor }}
                  />
                  <span>{t.intelligence.chartLegendCdi}</span>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span
                    className="h-2.5 w-2.5 rounded-xs"
                    style={{ backgroundColor: ipcaBarColor }}
                  />
                  <span>{t.intelligence.chartLegendIpca}</span>
                </span>
              </div>
            </div>

            {isPrivacyMasked ? (
              <p className="mb-2 text-[11px] text-[#64748B]">
                {t.intelligence.chartMaskedHint}
              </p>
            ) : activePoint ? (
              <div className="mb-3 flex flex-wrap items-center gap-2 text-[11px]">
                <Badge tone="neutral">{formatMonthLabel(activePoint.year_month)}</Badge>
                <Badge tone={activePoint.portfolio_return_bps < 0 ? 'danger' : 'orange'}>
                  {t.intelligence.chartLegendPortfolio}:{' '}
                  <span className="font-num font-semibold">
                    {formatPercentFromBps(activePoint.portfolio_return_bps, { showSign: true })}
                  </span>
                </Badge>
                <Badge tone="neutral">
                  CDI:{' '}
                  <span className="font-num font-semibold">
                    {formatPercentFromBps(activePoint.cdi_bps)}
                  </span>
                </Badge>
                <Badge tone="neutral">
                  IPCA:{' '}
                  <span className="font-num font-semibold">
                    {formatPercentFromBps(activePoint.ipca_bps)}
                  </span>
                </Badge>
              </div>
            ) : null}

            {displaySeries.length === 0 ? (
              <div className="flex h-36 items-center justify-center text-xs text-[#64748B]">
                {t.intelligence.chartEmptyHint}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <svg
                  viewBox={`0 0 ${svgWidth} ${svgHeight}`}
                  className="h-48 w-full min-w-[440px] select-none"
                  role="img"
                  aria-label={t.intelligence.chartAria}
                >
                  {/* Subtle top reference line & zero baseline */}
                  <line
                    x1={padLeft}
                    y1={padTop}
                    x2={svgWidth - padRight}
                    y2={padTop}
                    stroke={axisLineColor}
                    strokeDasharray="3 4"
                    strokeWidth="1"
                  />
                  <line
                    x1={padLeft}
                    y1={zeroY}
                    x2={svgWidth - padRight}
                    y2={zeroY}
                    stroke={axisLineColor}
                    strokeWidth="1.5"
                  />

                  {displaySeries.map((pt, idx) => {
                    const slotWidth = plotWidth / Math.max(1, displaySeries.length);
                    const centerX = padLeft + slotWidth * idx + slotWidth / 2;
                    const barW = Math.min(14, Math.max(8, Math.floor(slotWidth * 0.22)));
                    const gap = 3;

                    const portfolioY = yForBps(pt.portfolio_return_bps);
                    const pTop = Math.min(portfolioY, zeroY);
                    const pHeight = Math.max(2, Math.abs(zeroY - portfolioY));
                    const pColor =
                      isPrivacyMasked
                        ? '#FF8533'
                        : pt.portfolio_return_bps < 0
                          ? '#DC2626'
                          : '#FF5500';

                    const cdiY = yForBps(pt.cdi_bps);
                    const cTop = Math.min(cdiY, zeroY);
                    const cHeight = Math.max(2, Math.abs(zeroY - cdiY));

                    const ipcaY = yForBps(pt.ipca_bps);
                    const iTop = Math.min(ipcaY, zeroY);
                    const iHeight = Math.max(2, Math.abs(zeroY - ipcaY));

                    const isSelected = activePoint?.year_month === pt.year_month;

                    return (
                      <g
                        key={pt.year_month}
                        onMouseEnter={() => setHoveredMonth(pt.year_month)}
                        onFocus={() => setHoveredMonth(pt.year_month)}
                        className="cursor-pointer"
                      >
                        <rect
                          x={centerX - slotWidth / 2 + 2}
                          y={padTop}
                          width={Math.max(10, slotWidth - 4)}
                          height={plotHeight}
                          rx="6"
                          fill={isSelected ? 'rgba(255, 85, 0, 0.06)' : 'transparent'}
                        />

                        {/* Portfolio bar (QG Orange / Crimson if negative) */}
                        <rect
                          x={centerX - barW * 1.5 - gap}
                          y={pTop}
                          width={barW}
                          height={pHeight}
                          rx="3"
                          fill={pColor}
                        />

                        {/* CDI bar (Graphite Slate) */}
                        <rect
                          x={centerX - barW / 2}
                          y={cTop}
                          width={barW}
                          height={cHeight}
                          rx="3"
                          fill={cdiBarColor}
                        />

                        {/* IPCA bar (Muted Cool Slate) */}
                        <rect
                          x={centerX + barW / 2 + gap}
                          y={iTop}
                          width={barW}
                          height={iHeight}
                          rx="3"
                          fill={ipcaBarColor}
                        />

                        {/* Month label */}
                        <text
                          x={centerX}
                          y={svgHeight - 10}
                          textAnchor="middle"
                          fontSize="10.5"
                          fontWeight={isSelected ? '700' : '500'}
                          fill={isSelected ? '#FF5500' : labelColor}
                        >
                          {formatMonthLabel(pt.year_month, true)}
                        </text>
                      </g>
                    );
                  })}
                </svg>
              </div>
            )}
          </div>

          <div className="flex items-start gap-2 text-[11px] text-[#64748B]">
            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#94A3B8]" />
            <span>{t.intelligence.profitabilityFootnote}</span>
          </div>
        </div>
      )}
    </section>
  );
}
