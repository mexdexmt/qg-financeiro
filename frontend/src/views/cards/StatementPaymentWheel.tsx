import { AlertTriangle, CheckCircle2, Flame, ShieldCheck } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import { api } from '../../api/client';
import type {
  SimulateStatementPaymentResponse,
  StatementContainmentStatus,
  StatementPaymentRiskZone,
} from '../../api/types';
import { Badge, type BadgeTone } from '../../components/Badge';
import { MoneyAmount } from '../../components/MoneyAmount';
import { usePrivacy } from '../../context/PrivacyContext';
import { useTheme } from '../../context/ThemeContext';
import { useI18n } from '../../i18n/I18nContext';

const DEFAULT_MONTHLY_REVOLVING_RATE_BPS = 1450; // 14.50% a.m.
const MINIMUM_PAYMENT_BPS = 1500; // 15.00%

const DIAL_CENTER = 120;
const DIAL_RADIUS = 88;
const START_ANGLE_DEG = 135; // bottom-left (7:30)
const SWEEP_ANGLE_DEG = 270; // 270° clockwise sweep to bottom-right (4:30)

export interface StatementPaymentWheelProps {
  cardId: string;
  statementId: string;
  currency: string;
  statementTotalCents: number;
  alreadyPaidCents: number;
  remainingDueCents: number;
  proposedPaymentCents: number;
  onChangeProposedCents: (nextCents: number) => void;
}

function mulDivHalfUp(value: number, bps: number): number {
  if (value <= 0 || bps <= 0) {
    return 0;
  }
  return Number((BigInt(value) * BigInt(bps) + 5_000n) / 10_000n);
}

function computeMinimumPaymentCents(remainingDueCents: number): number {
  if (remainingDueCents <= 0) {
    return 0;
  }
  return Math.max(1, mulDivHalfUp(remainingDueCents, MINIMUM_PAYMENT_BPS));
}

function computeLocalPayoffPreview(params: {
  cardId: string;
  statementId: string;
  currency: string;
  statementTotalCents: number;
  alreadyPaidCents: number;
  remainingDueCents: number;
  proposedPaymentCents: number;
  monthlyRevolvingRateBps: number;
  serverMeta: {
    containment_cap_cents: number | null;
    containment_status: StatementContainmentStatus;
    estimated_exit_months_delta: number;
  } | null;
}): SimulateStatementPaymentResponse {
  const remaining = Math.max(0, Math.trunc(params.remainingDueCents));
  const proposed = Math.max(0, Math.min(remaining, Math.trunc(params.proposedPaymentCents)));
  const minPayment = computeMinimumPaymentCents(remaining);
  const unpaid = Math.max(0, remaining - proposed);
  const rateBps = params.monthlyRevolvingRateBps;

  const nextInterest = mulDivHalfUp(unpaid, rateBps);
  const minUnpaid = Math.max(0, remaining - minPayment);
  const minInterest = mulDivHalfUp(minUnpaid, rateBps);
  const avoidedVsMin = Math.max(0, minInterest - nextInterest);

  const paymentRatioBps =
    remaining > 0
      ? Number(
          (BigInt(proposed) * 10_000n + BigInt(Math.floor(remaining / 2))) /
            BigInt(remaining),
        )
      : 10_000;

  let riskZone: StatementPaymentRiskZone;
  if (unpaid === 0) {
    riskZone = 'FULL_ZERO_INTEREST';
  } else if (paymentRatioBps >= 7500) {
    riskZone = 'PARTIAL_LOW_RISK';
  } else if (proposed > minPayment) {
    riskZone = 'PARTIAL_HIGH_INTEREST';
  } else {
    riskZone = 'MINIMUM_DANGER';
  }

  return {
    card_id: params.cardId,
    statement_id: params.statementId,
    currency: params.currency,
    statement_total_cents: params.statementTotalCents,
    already_paid_cents: params.alreadyPaidCents,
    remaining_due_cents: remaining,
    minimum_payment_cents: minPayment,
    proposed_payment_cents: proposed,
    unpaid_balance_cents: unpaid,
    payment_ratio_bps: paymentRatioBps,
    monthly_revolving_rate_bps: rateBps,
    next_cycle_revolving_interest_cents: nextInterest,
    interest_avoided_vs_minimum_cents: avoidedVsMin,
    full_payoff_additional_savings_cents: nextInterest,
    containment_cap_cents: params.serverMeta?.containment_cap_cents ?? null,
    containment_status: params.serverMeta?.containment_status ?? 'NO_CAP',
    estimated_exit_months_delta:
      unpaid === 0
        ? 0
        : params.serverMeta?.estimated_exit_months_delta ??
          (paymentRatioBps >= 7_500 ? 1 : paymentRatioBps >= 4_000 ? 2 : 3),
    risk_zone: riskZone,
  };
}

function polarToCartesian(cx: number, cy: number, r: number, angleDeg: number) {
  const rad = (angleDeg * Math.PI) / 180;
  return {
    x: cx + r * Math.cos(rad),
    y: cy + r * Math.sin(rad),
  };
}

function describeArc(cx: number, cy: number, r: number, startDeg: number, sweepDeg: number): string {
  const clampedSweep = Math.max(0.01, Math.min(359.9, sweepDeg));
  const start = polarToCartesian(cx, cy, r, startDeg);
  const end = polarToCartesian(cx, cy, r, startDeg + clampedSweep);
  const largeArc = clampedSweep > 180 ? 1 : 0;
  return `M ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${end.x.toFixed(2)} ${end.y.toFixed(2)}`;
}

function getRiskColor(zone: StatementPaymentRiskZone, isDark: boolean): string {
  switch (zone) {
    case 'FULL_ZERO_INTEREST':
      return isDark ? '#FF6214' : '#FF5500';
    case 'PARTIAL_LOW_RISK':
      return isDark ? '#FF8F4D' : '#FF8533';
    case 'PARTIAL_HIGH_INTEREST':
      return isDark ? '#F59E0B' : '#D97706';
    case 'MINIMUM_DANGER':
      return isDark ? '#F87171' : '#DC2626';
  }
}

function getRiskBadgeTone(zone: StatementPaymentRiskZone): BadgeTone {
  switch (zone) {
    case 'FULL_ZERO_INTEREST':
      return 'orange';
    case 'PARTIAL_LOW_RISK':
      return 'warm';
    case 'PARTIAL_HIGH_INTEREST':
      return 'amber';
    case 'MINIMUM_DANGER':
      return 'danger';
  }
}

function getContainmentBadgeTone(status: StatementContainmentStatus): BadgeTone {
  switch (status) {
    case 'WITHIN_CAP':
      return 'orange';
    case 'NEAR_CAP':
      return 'amber';
    case 'OVER_CAP':
      return 'danger';
    case 'NO_CAP':
    default:
      return 'neutral';
  }
}

export function StatementPaymentWheel({
  cardId,
  statementId,
  currency,
  statementTotalCents,
  alreadyPaidCents,
  remainingDueCents,
  proposedPaymentCents,
  onChangeProposedCents,
}: StatementPaymentWheelProps) {
  const { isPrivacyMasked } = usePrivacy();
  const { isDark } = useTheme();
  const { t, formatCurrency, formatPercentFromBps } = useI18n();

  const svgRef = useRef<SVGSVGElement | null>(null);
  const isDraggingRef = useRef(false);
  const requestSeqRef = useRef(0);

  const [isDragging, setIsDragging] = useState(false);
  const [serverSim, setServerSim] = useState<SimulateStatementPaymentResponse | null>(null);
  const [syncing, setSyncing] = useState(false);

  const clampedProposed = Math.max(0, Math.min(remainingDueCents, proposedPaymentCents));

  // Reset server state whenever statement changes
  useEffect(() => {
    setServerSim(null);
  }, [cardId, statementId]);

  // Debounced authoritative server simulation (cancels stale in-flight responses)
  useEffect(() => {
    if (remainingDueCents <= 0) {
      return undefined;
    }

    const seq = ++requestSeqRef.current;
    const delayMs = isDragging ? 220 : 140;

    const timer = window.setTimeout(() => {
      setSyncing(true);
      api
        .simulateCardStatementPayment(cardId, statementId, {
          proposed_payment_cents: clampedProposed,
        })
        .then((res) => {
          if (requestSeqRef.current === seq) {
            setServerSim(res);
          }
        })
        .catch(() => {
          // Local optimistic integer-cent preview seamlessly handles transient offline/network blips
        })
        .finally(() => {
          if (requestSeqRef.current === seq) {
            setSyncing(false);
          }
        });
    }, delayMs);

    return () => {
      window.clearTimeout(timer);
    };
  }, [cardId, statementId, remainingDueCents, clampedProposed, isDragging]);

  // Local 60fps integer-cent preview synced seamlessly with latest server response
  const sim = useMemo(() => {
    if (
      serverSim &&
      serverSim.card_id === cardId &&
      serverSim.statement_id === statementId &&
      serverSim.proposed_payment_cents === clampedProposed
    ) {
      return serverSim;
    }
    return computeLocalPayoffPreview({
      cardId,
      statementId,
      currency,
      statementTotalCents,
      alreadyPaidCents,
      remainingDueCents,
      proposedPaymentCents: clampedProposed,
      monthlyRevolvingRateBps:
        serverSim?.monthly_revolving_rate_bps ?? DEFAULT_MONTHLY_REVOLVING_RATE_BPS,
      serverMeta: serverSim
        ? {
            containment_cap_cents: serverSim.containment_cap_cents,
            containment_status: serverSim.containment_status,
            estimated_exit_months_delta: serverSim.estimated_exit_months_delta,
          }
        : null,
    });
  }, [
    serverSim,
    cardId,
    statementId,
    currency,
    statementTotalCents,
    alreadyPaidCents,
    remainingDueCents,
    clampedProposed,
  ]);

  const minimumCents = sim.minimum_payment_cents;
  const partialHalfCents =
    remainingDueCents > 0 ? Math.max(1, Math.round(remainingDueCents / 2)) : 0;

  const updateFromClientPoint = useCallback(
    (clientX: number, clientY: number) => {
      const svgEl = svgRef.current;
      if (!svgEl || remainingDueCents <= 0) {
        return;
      }
      const rect = svgEl.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        return;
      }
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const dx = clientX - cx;
      const dy = clientY - cy;

      const rawDeg = (Math.atan2(dy, dx) * 180) / Math.PI;
      const deg360 = (rawDeg + 360) % 360;
      const rel = (deg360 - START_ANGLE_DEG + 360) % 360;

      let fraction: number;
      if (rel <= SWEEP_ANGLE_DEG) {
        fraction = rel / SWEEP_ANGLE_DEG;
      } else if (rel >= 315) {
        fraction = 0;
      } else {
        fraction = 1;
      }

      if (fraction >= 0.992) {
        onChangeProposedCents(remainingDueCents);
        return;
      }
      if (fraction <= 0.008) {
        onChangeProposedCents(minimumCents);
        return;
      }

      const rawCents = Math.round(fraction * remainingDueCents);
      // Round gently to whole units (100 cents) when remaining >= R$ 100 for tactile feel, preserving exact bounds
      const stepped =
        remainingDueCents >= 10_000
          ? Math.max(1, Math.min(remainingDueCents, Math.round(rawCents / 100) * 100))
          : Math.max(1, Math.min(remainingDueCents, rawCents));

      onChangeProposedCents(stepped);
    },
    [remainingDueCents, minimumCents, onChangeProposedCents],
  );

  const handlePointerDown = (e: PointerEvent<SVGSVGElement>) => {
    if (remainingDueCents <= 0) {
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    isDraggingRef.current = true;
    setIsDragging(true);
    updateFromClientPoint(e.clientX, e.clientY);
  };

  const handlePointerMove = (e: PointerEvent<SVGSVGElement>) => {
    if (!isDraggingRef.current) {
      return;
    }
    updateFromClientPoint(e.clientX, e.clientY);
  };

  const handlePointerUp = (e: PointerEvent<SVGSVGElement>) => {
    if (!isDraggingRef.current) {
      return;
    }
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    isDraggingRef.current = false;
    setIsDragging(false);
  };

  const handleSliderKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (remainingDueCents <= 0) {
      return;
    }
    const smallStep = Math.max(1, Math.round(remainingDueCents / 100));
    const largeStep = Math.max(1, Math.round(remainingDueCents / 10));

    let next: number | null = null;
    switch (e.key) {
      case 'ArrowRight':
      case 'ArrowUp':
        next = Math.min(remainingDueCents, clampedProposed + smallStep);
        break;
      case 'ArrowLeft':
      case 'ArrowDown':
        next = Math.max(0, clampedProposed - smallStep);
        break;
      case 'PageUp':
        next = Math.min(remainingDueCents, clampedProposed + largeStep);
        break;
      case 'PageDown':
        next = Math.max(0, clampedProposed - largeStep);
        break;
      case 'Home':
        next = clampedProposed > minimumCents ? minimumCents : 0;
        break;
      case 'End':
        next = remainingDueCents;
        break;
      default:
        return;
    }

    e.preventDefault();
    onChangeProposedCents(next);
  };

  const ratioFraction =
    remainingDueCents > 0 ? Math.max(0, Math.min(1, clampedProposed / remainingDueCents)) : 1;
  const activeSweep = ratioFraction * SWEEP_ANGLE_DEG;
  const thumbAngle = START_ANGLE_DEG + activeSweep;
  const thumbPoint = polarToCartesian(DIAL_CENTER, DIAL_CENTER, DIAL_RADIUS, thumbAngle);

  const minFraction =
    remainingDueCents > 0 ? Math.max(0, Math.min(1, minimumCents / remainingDueCents)) : 0.15;
  const minTickAngle = START_ANGLE_DEG + minFraction * SWEEP_ANGLE_DEG;
  const minTickInner = polarToCartesian(DIAL_CENTER, DIAL_CENTER, DIAL_RADIUS - 10, minTickAngle);
  const minTickOuter = polarToCartesian(DIAL_CENTER, DIAL_CENTER, DIAL_RADIUS + 10, minTickAngle);

  const trackPath = describeArc(
    DIAL_CENTER,
    DIAL_CENTER,
    DIAL_RADIUS,
    START_ANGLE_DEG,
    SWEEP_ANGLE_DEG,
  );
  const activePath =
    activeSweep > 0.5
      ? describeArc(DIAL_CENTER, DIAL_CENTER, DIAL_RADIUS, START_ANGLE_DEG, activeSweep)
      : '';

  const ringColor = getRiskColor(sim.risk_zone, isDark);
  const trackColor = isDark ? '#252B38' : '#E2E8F0';
  const tickColor = isDark ? '#64748B' : '#94A3B8';

  const ratioPctText = formatPercentFromBps(sim.payment_ratio_bps, {
    trimTrailingZeros: true,
  });
  const cetRateText = formatPercentFromBps(sim.monthly_revolving_rate_bps);
  const ariaValueText = isPrivacyMasked
    ? t.cards.paymentWheel.dialValueTextMasked(ratioPctText)
    : t.cards.paymentWheel.dialValueTextVisible(
        formatCurrency(clampedProposed, currency),
        ratioPctText,
      );

  const isMinimumPreset =
    remainingDueCents > 0 && Math.abs(clampedProposed - minimumCents) <= 1;
  const isPartialPreset =
    remainingDueCents > 0 &&
    !isMinimumPreset &&
    Math.abs(clampedProposed - partialHalfCents) <= 1;
  const isFullPreset = remainingDueCents > 0 && clampedProposed >= remainingDueCents;

  return (
    <div className="qg-well space-y-4 rounded-2xl p-4">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-display text-xs font-semibold text-[#111317]">
              {t.cards.paymentWheel.title}
            </h3>
            <Badge tone={getRiskBadgeTone(sim.risk_zone)}>
              {sim.risk_zone === 'FULL_ZERO_INTEREST' ? (
                <ShieldCheck className="h-3 w-3" />
              ) : sim.risk_zone === 'MINIMUM_DANGER' ? (
                <Flame className="h-3 w-3" />
              ) : (
                <AlertTriangle className="h-3 w-3" />
              )}
              {t.cards.paymentWheel.riskZone[sim.risk_zone]}
            </Badge>
            {syncing ? (
              <span className="text-[10px] font-medium text-[#94A3B8]">
                {t.cards.paymentWheel.syncingServerBadge}
              </span>
            ) : null}
          </div>
          <p className="mt-0.5 text-[11px] text-[#64748B]">
            {t.cards.paymentWheel.subtitle}
          </p>
        </div>

        <span className="font-num rounded-lg border border-[#E2E8F0] bg-white px-2 py-0.5 text-[10px] font-semibold text-[#475569]">
          {t.cards.paymentWheel.cetRateLabel(cetRateText)}
        </span>
      </div>

      {/* Main Wheel + Presets Row */}
      <div className="grid items-center gap-4 sm:grid-cols-12">
        {/* Circular 270° Arc Dial */}
        <div className="flex flex-col items-center sm:col-span-5">
          <div
            role="slider"
            tabIndex={0}
            aria-label={t.cards.paymentWheel.dialAria}
            aria-valuemin={0}
            aria-valuemax={remainingDueCents}
            aria-valuenow={clampedProposed}
            aria-valuetext={ariaValueText}
            onKeyDown={handleSliderKeyDown}
            className="relative flex items-center justify-center rounded-full focus:outline-none focus:ring-3 focus:ring-[#FF5500]/30"
          >
            <svg
              ref={svgRef}
              viewBox="0 0 240 240"
              className="h-48 w-48 touch-none select-none cursor-grab active:cursor-grabbing"
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
            >
              {/* Background Track Arc */}
              <path
                d={trackPath}
                fill="none"
                stroke={trackColor}
                strokeWidth="14"
                strokeLinecap="round"
              />

              {/* 15% Minimum Floor Reference Tick */}
              {remainingDueCents > 0 ? (
                <line
                  x1={minTickInner.x}
                  y1={minTickInner.y}
                  x2={minTickOuter.x}
                  y2={minTickOuter.y}
                  stroke={tickColor}
                  strokeWidth="2"
                  strokeLinecap="round"
                />
              ) : null}

              {/* Active Risk-Zone Arc */}
              {activePath ? (
                <path
                  d={activePath}
                  fill="none"
                  stroke={ringColor}
                  strokeWidth="14"
                  strokeLinecap="round"
                />
              ) : null}

              {/* Draggable Tactile Thumb Knob */}
              <circle
                cx={thumbPoint.x}
                cy={thumbPoint.y}
                r={isDragging ? 11.5 : 10}
                fill={ringColor}
                stroke={isDark ? '#13161D' : '#FFFFFF'}
                strokeWidth="3.5"
              />
            </svg>

            {/* Center Readout (MoneyAmount Privacy-Mask Aware) */}
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-6 text-center">
              <span
                className="font-num text-[11px] font-bold"
                style={{ color: ringColor }}
              >
                {ratioPctText}
              </span>
              <div className="mt-0.5 font-display text-lg font-bold tracking-tight text-[#111317]">
                <MoneyAmount cents={clampedProposed} currency={currency} />
              </div>
              <span className="mt-1 text-[10px] font-medium text-[#64748B]">
                {sim.unpaid_balance_cents === 0
                  ? t.cards.paymentWheel.zeroInterestLabel
                  : t.cards.paymentWheel.nextCycleInterestLabel}
              </span>
            </div>
          </div>

          <p className="mt-1 text-center text-[10px] text-[#94A3B8]">
            {t.cards.paymentWheel.keyboardHint}
          </p>
        </div>

        {/* Presets + Live Revolving Interest Impact Cards */}
        <div className="space-y-3 sm:col-span-7">
          {/* 3 Instant Snap Preset Pills */}
          <div className="grid grid-cols-3 gap-1.5">
            <button
              type="button"
              onClick={() => onChangeProposedCents(minimumCents)}
              className={`rounded-xl border px-2 py-2 text-center text-[11px] font-semibold transition-colors ${
                isMinimumPreset
                  ? 'border-[#DC2626] bg-[#FEF2F2] text-[#DC2626]'
                  : 'border-[#E2E8F0] bg-white text-[#475569] hover:border-red-200 hover:bg-[#FEF2F2] hover:text-[#DC2626]'
              }`}
            >
              {t.cards.paymentWheel.presetMinimum}
            </button>

            <button
              type="button"
              onClick={() => onChangeProposedCents(partialHalfCents)}
              className={`rounded-xl border px-2 py-2 text-center text-[11px] font-semibold transition-colors ${
                isPartialPreset
                  ? 'border-amber-400 bg-amber-50 text-amber-800'
                  : 'border-[#E2E8F0] bg-white text-[#475569] hover:border-amber-200 hover:bg-amber-50 hover:text-amber-800'
              }`}
            >
              {t.cards.paymentWheel.presetPartial}
            </button>

            <button
              type="button"
              onClick={() => onChangeProposedCents(remainingDueCents)}
              className={`rounded-xl border px-2 py-2 text-center text-[11px] font-semibold transition-colors ${
                isFullPreset
                  ? 'border-[#FF5500] bg-[#FFF0E6] text-[#D9480F]'
                  : 'border-[#E2E8F0] bg-white text-[#475569] hover:border-[#FFD8BF] hover:bg-[#FFF0E6] hover:text-[#D9480F]'
              }`}
            >
              {t.cards.paymentWheel.presetFull}
            </button>
          </div>

          {/* Revolving Interest & Savings Metrics */}
          <div className="grid grid-cols-2 gap-2.5">
            <div
              className={`rounded-xl border px-3 py-2.5 ${
                sim.next_cycle_revolving_interest_cents > 0
                  ? 'border-red-200 bg-[#FEF2F2]'
                  : 'border-[#FFD8BF] bg-[#FFF0E6]/70'
              }`}
            >
              <span
                className={`block text-[10px] font-semibold ${
                  sim.next_cycle_revolving_interest_cents > 0
                    ? 'text-[#DC2626]'
                    : 'text-[#D9480F]'
                }`}
              >
                {t.cards.paymentWheel.nextCycleInterestLabel}
              </span>
              <div className="mt-0.5 text-sm font-bold text-[#111317]">
                <MoneyAmount
                  cents={sim.next_cycle_revolving_interest_cents}
                  currency={currency}
                  className={
                    sim.next_cycle_revolving_interest_cents > 0
                      ? 'text-[#DC2626]'
                      : 'text-[#D9480F]'
                  }
                />
              </div>
              {sim.unpaid_balance_cents > 0 ? (
                <p className="mt-1 text-[10px] text-[#64748B]">
                  {t.cards.paymentWheel.unpaidCarryoverLabel}:{' '}
                  <MoneyAmount
                    cents={sim.unpaid_balance_cents}
                    currency={currency}
                    className="font-semibold text-[#475569]"
                  />
                </p>
              ) : null}
            </div>

            <div className="rounded-xl border border-[#E2E8F0] bg-white px-3 py-2.5">
              <span className="block text-[10px] font-medium text-[#64748B]">
                {t.cards.paymentWheel.savedVsMinLabel}
              </span>
              <div className="mt-0.5 text-sm font-bold text-[#D9480F]">
                <MoneyAmount
                  cents={sim.interest_avoided_vs_minimum_cents}
                  currency={currency}
                />
              </div>
            </div>
          </div>

          {/* Extra Full-Payoff Savings Incentive (when unpaid > 0) */}
          {sim.full_payoff_additional_savings_cents > 0 ? (
            <button
              type="button"
              onClick={() => onChangeProposedCents(remainingDueCents)}
              className="flex w-full items-center justify-between gap-2 rounded-xl border border-[#FFD8BF] bg-[#FFF0E6]/60 px-3 py-2 text-left text-[11px] font-medium text-[#9A3412] transition-colors hover:bg-[#FFF0E6]"
            >
              <span>
                {t.cards.paymentWheel.payFullToSaveHint(
                  formatCurrency(sim.full_payoff_additional_savings_cents, currency, {
                    masked: isPrivacyMasked,
                  }),
                )}
              </span>
              <span className="shrink-0 font-semibold text-[#D9480F]">100%</span>
            </button>
          ) : (
            <div className="flex items-center gap-2 rounded-xl border border-[#FFD8BF] bg-[#FFF0E6]/60 px-3 py-2 text-[11px] font-semibold text-[#D9480F]">
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
              <span>{t.cards.paymentWheel.zeroInterestLabel}</span>
            </div>
          )}

          {/* Credit Exit Plan Delta & Containment Status Row */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#E2E8F0] bg-white px-3 py-2 text-[11px]">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-medium text-[#64748B]">
                {t.cards.paymentWheel.exitPlanDeltaLabel}:
              </span>
              <span
                className={`font-num font-semibold ${
                  sim.estimated_exit_months_delta > 0
                    ? 'text-[#DC2626]'
                    : 'text-[#D9480F]'
                }`}
              >
                {sim.estimated_exit_months_delta > 0
                  ? t.cards.paymentWheel.exitPlanAddsMonths(sim.estimated_exit_months_delta)
                  : sim.estimated_exit_months_delta < 0
                    ? t.cards.paymentWheel.exitPlanSavesMonths(
                        Math.abs(sim.estimated_exit_months_delta),
                      )
                    : t.cards.paymentWheel.exitPlanOnTrack}
              </span>
            </div>

            {sim.containment_status !== 'NO_CAP' ? (
              <Badge tone={getContainmentBadgeTone(sim.containment_status)}>
                {t.cards.paymentWheel.containmentStatus[sim.containment_status]}
                {sim.containment_cap_cents !== null
                  ? ` · ${formatCurrency(sim.containment_cap_cents, currency, {
                      masked: isPrivacyMasked,
                    })}`
                  : ''}
              </Badge>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
