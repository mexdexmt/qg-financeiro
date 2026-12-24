import { AlertTriangle, CheckCircle2, RefreshCw } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api/client';
import type { SimulateYieldResponse, YearlyYieldPoint } from '../api/types';
import { usePrivacy } from '../context/PrivacyContext';
import { useI18n } from '../i18n/I18nContext';
import { MoneyAmount } from './MoneyAmount';

export interface YieldSimulatorCardProps {
  startingBalanceCents: number;
  currency: string;
  onInvestNow: () => void;
  onReviewPlan: () => void;
}

const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Pure BigInt compound interest preview matching Spec 04 src/domain/simulator.ts
 * to the exact cent:
 *   monthYield = (balance * BigInt(annualRateBps) + 60_000n) / 120_000n
 */
function simulateCompoundYieldLocal(params: {
  initialBalanceCents: number;
  monthlyContributionCents: number;
  years: number;
  annualRateBps: number;
}): { result: SimulateYieldResponse | null; overflow: boolean } {
  const initial = BigInt(Math.max(0, Math.trunc(params.initialBalanceCents)));
  const monthly = BigInt(Math.max(0, Math.trunc(params.monthlyContributionCents)));
  const rate = BigInt(Math.max(0, Math.min(10_000, Math.trunc(params.annualRateBps))));
  const years = Math.max(1, Math.min(50, Math.trunc(params.years)));

  let balance = initial;
  let cumulativeContributed = 0n;
  let cumulativeYield = 0n;
  const yearlySeries: YearlyYieldPoint[] = [];

  for (let y = 1; y <= years; y += 1) {
    for (let m = 0; m < 12; m += 1) {
      const monthYield = (balance * rate + 60_000n) / 120_000n;
      balance = balance + monthYield + monthly;
      cumulativeYield += monthYield;
      cumulativeContributed += monthly;
      if (balance > MAX_SAFE_BIG) {
        return { result: null, overflow: true };
      }
    }
    yearlySeries.push({
      year: y,
      contributed_cents: Number(cumulativeContributed),
      yield_cents: Number(cumulativeYield),
      ending_balance_cents: Number(balance),
    });
  }

  return {
    overflow: false,
    result: {
      initial_balance_cents: Number(initial),
      total_contributed_cents: Number(cumulativeContributed),
      total_yield_cents: Number(cumulativeYield),
      final_balance_cents: Number(balance),
      yearly_series: yearlySeries,
    },
  };
}

function sampleBars(series: readonly YearlyYieldPoint[], maxBars = 12): YearlyYieldPoint[] {
  if (series.length <= maxBars) {
    return [...series];
  }
  const sampled: YearlyYieldPoint[] = [];
  for (let i = 0; i < maxBars; i += 1) {
    const idx = Math.round((i * (series.length - 1)) / (maxBars - 1));
    const pt = series[idx];
    if (pt) {
      sampled.push(pt);
    }
  }
  return sampled;
}

function sliderBackground(value: number, min: number, max: number): string {
  const pct = Math.max(0, Math.min(100, ((value - min) / Math.max(1, max - min)) * 100));
  return `linear-gradient(to right, var(--accent-primary) 0%, var(--accent-primary) ${pct}%, var(--border-subtle) ${pct}%, var(--border-subtle) 100%)`;
}

export function YieldSimulatorCard({
  startingBalanceCents,
  currency,
  onInvestNow,
  onReviewPlan,
}: YieldSimulatorCardProps) {
  const { isPrivacyMasked } = usePrivacy();
  const { locale, t, formatCurrency, formatPercentFromBps, formatApiError } = useI18n();

  const [monthlyContributionCents, setMonthlyContributionCents] = useState(250_000); // R$ 2.500,00
  const [years, setYears] = useState(15);
  const [annualRateBps, setAnnualRateBps] = useState(1050); // 10.50% p.a.
  const [includeStartingBalance, setIncludeStartingBalance] = useState(false);

  const [serverResult, setServerResult] = useState<SimulateYieldResponse | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [serverSynced, setServerSynced] = useState(false);
  const [simError, setSimError] = useState<string | null>(null);

  const requestSeqRef = useRef(0);

  const initialBalanceCents = includeStartingBalance
    ? Math.max(0, Math.trunc(startingBalanceCents))
    : 0;

  // Instant silky-smooth BigInt preview matching backend formula to the exact cent
  const localPreview = useMemo(
    () =>
      simulateCompoundYieldLocal({
        initialBalanceCents,
        monthlyContributionCents,
        years,
        annualRateBps,
      }),
    [initialBalanceCents, monthlyContributionCents, years, annualRateBps],
  );

  // Debounced server verification via POST /api/v1/control/simulator (~180ms)
  useEffect(() => {
    const seq = ++requestSeqRef.current;
    setSimError(null);
    setSyncing(true);

    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const res = await api.simulateYield({
            initial_balance_cents: initialBalanceCents,
            monthly_contribution_cents: monthlyContributionCents,
            years,
            annual_rate_bps: annualRateBps,
          });
          if (requestSeqRef.current === seq) {
            setServerResult(res);
            setServerSynced(true);
            setSimError(null);
          }
        } catch (err) {
          if (requestSeqRef.current === seq) {
            setServerSynced(false);
            setSimError(formatApiError(err));
          }
        } finally {
          if (requestSeqRef.current === seq) {
            setSyncing(false);
          }
        }
      })();
    }, 180);

    return () => {
      window.clearTimeout(timer);
    };
  }, [initialBalanceCents, monthlyContributionCents, years, annualRateBps, formatApiError]);

  // Display exact server result once synced for current params, or instant local BigInt preview
  const activeResult: SimulateYieldResponse | null =
    serverSynced &&
    serverResult &&
    serverResult.initial_balance_cents === initialBalanceCents &&
    serverResult.yearly_series.length === years
      ? serverResult
      : localPreview.result;

  const bars = useMemo(
    () => (activeResult ? sampleBars(activeResult.yearly_series, 12) : []),
    [activeResult],
  );

  const maxBarTotal = useMemo(
    () => Math.max(1, ...bars.map((b) => b.ending_balance_cents)),
    [bars],
  );

  const totalPrincipalCents = activeResult
    ? activeResult.initial_balance_cents + activeResult.total_contributed_cents
    : 0;

  return (
    <section id="yield-simulator" className="qg-card rounded-2xl p-6">
      <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-display text-base font-semibold text-[#111317]">
              {t.simulator.title}
            </h2>
            {syncing ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-[#F1F5F9] px-2 py-0.5 text-[10px] font-medium text-[#64748B]">
                <RefreshCw className="h-2.5 w-2.5 animate-spin text-[#FF5500]" />
                {t.simulator.syncingBadge}
              </span>
            ) : serverSynced ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-[#FFF0E6] px-2 py-0.5 text-[10px] font-semibold text-[#D9480F]">
                <CheckCircle2 className="h-2.5 w-2.5" />
                {t.simulator.syncedBadge}
              </span>
            ) : null}
          </div>
          <p className="mt-0.5 text-xs text-[#64748B]">{t.simulator.subtitle}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onInvestNow}
            className="rounded-xl bg-[#FF5500] px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#E64D00]"
          >
            {t.simulator.investNowCta}
          </button>
          <button
            type="button"
            onClick={onReviewPlan}
            className="rounded-xl bg-[#FFF0E6] px-4 py-2 text-xs font-semibold text-[#D9480F] transition-colors hover:bg-[#FFE3D1]"
          >
            {t.simulator.reviewPlanCta}
          </button>
        </div>
      </div>

      {simError || localPreview.overflow ? (
        <div
          role="alert"
          className="mb-4 flex items-start gap-2 rounded-xl border border-red-200 bg-[#FEF2F2] px-3.5 py-2.5 text-xs text-[#DC2626]"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{simError ?? t.errors.PROJECTION_OVERFLOW}</span>
        </div>
      ) : null}

      <div className="grid items-end gap-8 lg:grid-cols-12">
        {/* Left: 3 Smooth Orange Sliders */}
        <div className="space-y-5 lg:col-span-5">
          {/* Monthly Deposit Slider */}
          <div>
            <div className="mb-2 flex items-baseline justify-between gap-2">
              <label
                htmlFor="sim-monthly-deposit"
                className="text-xs font-medium text-[#475569]"
              >
                {t.simulator.monthlyDeposit}
              </label>
              <span className="font-num text-sm font-semibold text-[#111317]">
                <MoneyAmount cents={monthlyContributionCents} currency={currency} />
              </span>
            </div>
            <input
              id="sim-monthly-deposit"
              type="range"
              min={10_000}
              max={2_500_000}
              step={10_000}
              value={monthlyContributionCents}
              onChange={(e) => setMonthlyContributionCents(Number.parseInt(e.target.value, 10))}
              style={{
                background: sliderBackground(monthlyContributionCents, 10_000, 2_500_000),
              }}
              className="qg-slider w-full"
            />
          </div>

          {/* Time Horizon Slider (1..50 years matching Spec 04) */}
          <div>
            <div className="mb-2 flex items-baseline justify-between gap-2">
              <label htmlFor="sim-years" className="text-xs font-medium text-[#475569]">
                {t.simulator.horizonYears}
              </label>
              <span className="font-num text-sm font-semibold text-[#111317]">
                {t.simulator.yearsUnit(years)}
              </span>
            </div>
            <input
              id="sim-years"
              type="range"
              min={1}
              max={50}
              step={1}
              value={years}
              onChange={(e) => setYears(Number.parseInt(e.target.value, 10))}
              style={{ background: sliderBackground(years, 1, 50) }}
              className="qg-slider w-full"
            />
          </div>

          {/* Annual Return Slider (0..25% a.a. in 50 bps increments) */}
          <div>
            <div className="mb-2 flex items-baseline justify-between gap-2">
              <label htmlFor="sim-rate" className="text-xs font-medium text-[#475569]">
                {t.simulator.annualRate}
              </label>
              <span className="font-num text-sm font-semibold text-[#111317]">
                {formatPercentFromBps(annualRateBps)} {t.simulator.perYearSuffix}
              </span>
            </div>
            <input
              id="sim-rate"
              type="range"
              min={0}
              max={2500}
              step={50}
              value={annualRateBps}
              onChange={(e) => setAnnualRateBps(Number.parseInt(e.target.value, 10))}
              style={{ background: sliderBackground(annualRateBps, 0, 2500) }}
              className="qg-slider w-full"
            />
          </div>

          {startingBalanceCents > 0 ? (
            <label className="flex cursor-pointer items-center gap-2 pt-1 text-xs text-[#64748B]">
              <input
                type="checkbox"
                checked={includeStartingBalance}
                onChange={(e) => setIncludeStartingBalance(e.target.checked)}
                className="h-4 w-4 rounded border-[#CBD5E1] accent-[#FF5500]"
              />
              <span>
                {t.simulator.includeCurrentBalance} (
                <MoneyAmount
                  cents={startingBalanceCents}
                  currency={currency}
                  className="font-medium text-[#111317]"
                />
                )
              </span>
            </label>
          ) : null}
        </div>

        {/* Right: Crisp Stepped Orange SVG Bar Chart + Projection Total */}
        <div className="space-y-4 lg:col-span-7">
          <div className="rounded-xl border border-[#F1F5F9] bg-[#F9FAFC] px-4 pt-4 pb-3">
            <svg
              viewBox="0 0 480 148"
              className="h-36 w-full select-none"
              role="img"
              aria-label={t.simulator.chartAria}
            >
              {bars.map((point, idx) => {
                const count = bars.length;
                const slotW = 460 / Math.max(1, count);
                const barW = Math.min(24, Math.max(10, slotW * 0.54));
                const cx = 10 + idx * slotW + slotW / 2;
                const x = cx - barW / 2;
                const maxH = 112;
                const baseY = 124;

                const principalTotal = initialBalanceCents + point.contributed_cents;
                const totalH = Math.max(
                  6,
                  Math.round((point.ending_balance_cents / maxBarTotal) * maxH),
                );
                const principalH = Math.max(
                  3,
                  Math.round((principalTotal / maxBarTotal) * maxH),
                );
                const yieldH = Math.max(0, totalH - principalH);

                return (
                  <g key={point.year}>
                    {/* Contributed Principal Base (#FF8533) */}
                    <rect
                      x={x}
                      y={baseY - principalH}
                      width={barW}
                      height={principalH}
                      rx={yieldH > 0 ? 1 : 4}
                      fill="#FF8533"
                    />
                    {/* Compound Yield Top (#FF5500) */}
                    {yieldH > 0 ? (
                      <rect
                        x={x}
                        y={baseY - totalH}
                        width={barW}
                        height={yieldH}
                        rx={4}
                        fill="#FF5500"
                      />
                    ) : null}
                    <text
                      x={cx}
                      y={141}
                      textAnchor="middle"
                      fill="var(--text-secondary)"
                      fontSize={9.5}
                      fontWeight={500}
                    >
                      {locale === 'pt-BR' ? `${point.year}a` : `${point.year}y`}
                    </text>
                    <title>
                      {`${t.simulator.yearAxisPrefix} ${point.year}: ${formatCurrency(
                        point.ending_balance_cents,
                        currency,
                        { masked: isPrivacyMasked },
                      )}`}
                    </title>
                  </g>
                );
              })}
            </svg>
          </div>

          <div className="flex flex-wrap items-baseline justify-between gap-3">
            <div className="flex flex-wrap items-center gap-4 text-xs text-[#64748B]">
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-xs bg-[#FF8533]" />
                {t.simulator.totalInvested}:{' '}
                <MoneyAmount
                  cents={totalPrincipalCents}
                  currency={currency}
                  className="font-semibold text-[#111317]"
                />
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-xs bg-[#FF5500]" />
                {t.simulator.estimatedYield}:{' '}
                <MoneyAmount
                  cents={activeResult?.total_yield_cents ?? 0}
                  currency={currency}
                  showSign
                  className="font-semibold text-[#D9480F]"
                />
              </span>
            </div>

            <div className="flex items-baseline gap-2">
              <span className="text-xs font-medium text-[#64748B]">
                {t.simulator.futureProjection}
              </span>
              <span className="font-display text-2xl font-bold tracking-tight text-[#111317]">
                <MoneyAmount
                  cents={activeResult?.final_balance_cents ?? 0}
                  currency={currency}
                />
              </span>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
