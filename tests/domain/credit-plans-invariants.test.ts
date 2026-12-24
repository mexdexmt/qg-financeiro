import {
  expectCreditPlanError,
  loadCreditPlansModule,
  type CreditPlansModule,
} from '../helpers/domain-loader';

describe('Phase 3B Pure Domain Invariants — Credit Containment & Credit Exit Plans (INV-701, INV-702)', () => {
  let cp: CreditPlansModule | undefined;

  beforeAll(() => {
    cp = loadCreditPlansModule();
  });

  function getCp(): CreditPlansModule {
    return cp ?? loadCreditPlansModule();
  }

  describe('Contract Constants & CreditPlanError', () => {
    it('exports canonical card skins, bounds, thresholds, and CreditPlanError class', () => {
      const mod = getCp();

      expect(mod.CARD_SKINS).toEqual([
        'black',
        'platinum',
        'green',
        'blue',
        'qg_orange',
        'graphite',
        'burgundy',
      ]);
      expect(mod.MIN_EXIT_PLAN_MONTHS).toBe(1);
      expect(mod.MAX_EXIT_PLAN_MONTHS).toBe(60);
      expect(mod.CONTAINMENT_WARNING_THRESHOLD_BPS).toBe(8_000);
      expect(mod.CONTAINMENT_EXCEEDED_THRESHOLD_BPS).toBe(10_000);
      expect(mod.MAX_PLAN_CENTS).toBe(10_000_000_000_000);

      const err = new mod.CreditPlanError('INVALID_TARGET_MONTHS', 'Out of range');
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(mod.CreditPlanError);
      expect(err.name).toBe('CreditPlanError');
      expect(err.code).toBe('INVALID_TARGET_MONTHS');
      expect(err.message).toBe('Out of range');
    });
  });

  describe('evaluateContainmentStatus — Exact 1-Cent Breach, 80% Floor & BigInt Safety (INV-701)', () => {
    it('classifies exact 1-cent breach (ceiling + 1) as EXCEEDED, exact ceiling as WARNING, 80.00% as WARNING, and 79.99% as SAFE', () => {
      const mod = getCp();

      // 1. Exact 1-cent breach: 100_001 / 100_000 -> EXCEEDED (even though floor(100_001*10_000/100_000) === 10_000!)
      const breach = mod.evaluateContainmentStatus({
        month: '2026-04',
        globalMonthlyCeilingCents: 100_000,
        cards: [
          {
            cardId: 'c1',
            cardName: 'Black',
            monthlyCeilingCents: 100_000,
            monthTotalCents: 100_001,
          },
        ],
      });
      expect(breach.globalStatus).toBe('EXCEEDED');
      expect(breach.remainingGlobalCents).toBe(-1);
      expect(breach.globalUtilizationBps).toBe(10_000);
      expect(breach.cards[0]?.status).toBe('EXCEEDED');
      expect(breach.cards[0]?.remainingCents).toBe(-1);
      expect(breach.cards[0]?.utilizationBps).toBe(10_000);

      // 2. Exact ceiling equality: 100_000 / 100_000 -> WARNING (NOT EXCEEDED)
      const exactCeiling = mod.evaluateContainmentStatus({
        month: '2026-04',
        globalMonthlyCeilingCents: 100_000,
        cards: [
          {
            cardId: 'c1',
            cardName: 'Black',
            monthlyCeilingCents: 100_000,
            monthTotalCents: 100_000,
          },
        ],
      });
      expect(exactCeiling.globalStatus).toBe('WARNING');
      expect(exactCeiling.globalUtilizationBps).toBe(10_000);
      expect(Object.is(exactCeiling.remainingGlobalCents, 0)).toBe(true);
      expect(exactCeiling.cards[0]?.status).toBe('WARNING');
      expect(Object.is(exactCeiling.cards[0]?.remainingCents, 0)).toBe(true);

      // 3. Exact 80.00% warning boundary: 80_000 / 100_000 -> WARNING
      const exactWarn = mod.evaluateContainmentStatus({
        month: '2026-04',
        globalMonthlyCeilingCents: 100_000,
        cards: [
          {
            cardId: 'c1',
            cardName: 'Black',
            monthlyCeilingCents: 100_000,
            monthTotalCents: 80_000,
          },
        ],
      });
      expect(exactWarn.globalUtilizationBps).toBe(8_000);
      expect(exactWarn.globalStatus).toBe('WARNING');
      expect(exactWarn.remainingGlobalCents).toBe(20_000);
      expect(exactWarn.cards[0]?.status).toBe('WARNING');

      // 4. 1 cent below 80% warning boundary: 79_999 / 100_000 (79.999%) -> SAFE
      const justBelowWarn = mod.evaluateContainmentStatus({
        month: '2026-04',
        globalMonthlyCeilingCents: 100_000,
        cards: [
          {
            cardId: 'c1',
            cardName: 'Black',
            monthlyCeilingCents: 100_000,
            monthTotalCents: 79_999,
          },
        ],
      });
      expect(justBelowWarn.globalUtilizationBps).toBe(7_999);
      expect(justBelowWarn.globalStatus).toBe('SAFE');
      expect(justBelowWarn.remainingGlobalCents).toBe(20_001);
      expect(justBelowWarn.cards[0]?.status).toBe('SAFE');

      // 5. Strict 79.99% (7_999 / 10_000) -> SAFE
      const exact7999 = mod.evaluateContainmentStatus({
        month: '2026-04',
        globalMonthlyCeilingCents: 10_000,
        cards: [
          {
            cardId: 'c1',
            cardName: 'Platinum',
            monthlyCeilingCents: 10_000,
            monthTotalCents: 7_999,
          },
        ],
      });
      expect(exact7999.globalUtilizationBps).toBe(7_999);
      expect(exact7999.globalStatus).toBe('SAFE');
    });

    it('handles multi-card totals, uncapped cards (null ceiling), zero spend, and BigInt-scale precision without float drift', () => {
      const mod = getCp();

      const multi = mod.evaluateContainmentStatus({
        month: '2026-05',
        globalMonthlyCeilingCents: 300_000,
        cards: [
          {
            cardId: 'c1',
            cardName: 'Card A',
            monthlyCeilingCents: 100_000,
            monthTotalCents: 120_000, // card EXCEEDED
          },
          {
            cardId: 'c2',
            cardName: 'Card B (Uncapped)',
            monthlyCeilingCents: null,
            monthTotalCents: 130_000, // card SAFE (uncapped), still adds to global total!
          },
        ],
      });

      expect(multi.totalMonthCents).toBe(250_000);
      expect(multi.remainingGlobalCents).toBe(50_000);
      expect(multi.globalUtilizationBps).toBe(8_333);
      expect(multi.globalStatus).toBe('WARNING');
      expect(multi.cards[0]).toEqual({
        cardId: 'c1',
        cardName: 'Card A',
        monthlyCeilingCents: 100_000,
        monthTotalCents: 120_000,
        utilizationBps: 12_000,
        remainingCents: -20_000,
        status: 'EXCEEDED',
      });
      expect(multi.cards[1]).toEqual({
        cardId: 'c2',
        cardName: 'Card B (Uncapped)',
        monthlyCeilingCents: null,
        monthTotalCents: 130_000,
        utilizationBps: null,
        remainingCents: null,
        status: 'SAFE',
      });

      // Empty card list -> 0 spend, SAFE
      const empty = mod.evaluateContainmentStatus({
        month: '2026-05',
        globalMonthlyCeilingCents: 100_000,
        cards: [],
      });
      expect(empty.totalMonthCents).toBe(0);
      expect(empty.globalUtilizationBps).toBe(0);
      expect(empty.remainingGlobalCents).toBe(100_000);
      expect(empty.globalStatus).toBe('SAFE');

      // BigInt-scale exactness (10^13 * 10_000 = 10^17 > Number.MAX_SAFE_INTEGER)
      const huge = mod.evaluateContainmentStatus({
        month: '2026-05',
        globalMonthlyCeilingCents: 10_000_000_000_000,
        cards: [
          {
            cardId: 'c-big',
            cardName: 'Treasury',
            monthlyCeilingCents: 10_000_000_000_000,
            monthTotalCents: 8_000_000_000_000,
          },
        ],
      });
      expect(huge.globalUtilizationBps).toBe(8_000);
      expect(huge.globalStatus).toBe('WARNING');
      expect(huge.remainingGlobalCents).toBe(2_000_000_000_000);
    });

    it('rejects invalid ceilings, negative/float cents, bad months, and duplicate/blank cardIds with CreditPlanError', () => {
      const mod = getCp();

      expectCreditPlanError(
        () =>
          mod.evaluateContainmentStatus({
            month: '2026-04',
            globalMonthlyCeilingCents: 0,
            cards: [],
          }),
        'INVALID_CEILING_CENTS',
        mod.CreditPlanError,
      );
      expectCreditPlanError(
        () =>
          mod.evaluateContainmentStatus({
            month: '2026-04',
            globalMonthlyCeilingCents: -100,
            cards: [],
          }),
        'INVALID_CEILING_CENTS',
        mod.CreditPlanError,
      );
      expectCreditPlanError(
        () =>
          mod.evaluateContainmentStatus({
            month: '2026-04',
            globalMonthlyCeilingCents: 10_000_000_000_001,
            cards: [],
          }),
        'INVALID_CEILING_CENTS',
        mod.CreditPlanError,
      );
      expectCreditPlanError(
        () =>
          mod.evaluateContainmentStatus({
            month: '2026-04',
            globalMonthlyCeilingCents: 100.5,
            cards: [],
          }),
        'INVALID_INTEGER_CENTS',
        mod.CreditPlanError,
      );
      expectCreditPlanError(
        () =>
          mod.evaluateContainmentStatus({
            month: '2026-13',
            globalMonthlyCeilingCents: 100_000,
            cards: [],
          }),
        'INVALID_YEAR_MONTH',
        mod.CreditPlanError,
      );
      expectCreditPlanError(
        () =>
          mod.evaluateContainmentStatus({
            month: '2026-04',
            globalMonthlyCeilingCents: 100_000,
            cards: [
              { cardId: 'c1', cardName: 'A', monthlyCeilingCents: 0, monthTotalCents: 0 },
            ],
          }),
        'INVALID_CEILING_CENTS',
        mod.CreditPlanError,
      );
      expectCreditPlanError(
        () =>
          mod.evaluateContainmentStatus({
            month: '2026-04',
            globalMonthlyCeilingCents: 100_000,
            cards: [
              { cardId: 'c1', cardName: 'A', monthlyCeilingCents: 1000, monthTotalCents: -1 },
            ],
          }),
        'INVALID_INTEGER_CENTS',
        mod.CreditPlanError,
      );
      expectCreditPlanError(
        () =>
          mod.evaluateContainmentStatus({
            month: '2026-04',
            globalMonthlyCeilingCents: 100_000,
            cards: [
              { cardId: '   ', cardName: 'A', monthlyCeilingCents: null, monthTotalCents: 0 },
            ],
          }),
        'INVALID_CARD_ID',
        mod.CreditPlanError,
      );
      expectCreditPlanError(
        () =>
          mod.evaluateContainmentStatus({
            month: '2026-04',
            globalMonthlyCeilingCents: 100_000,
            cards: [
              { cardId: 'dup', cardName: 'A', monthlyCeilingCents: null, monthTotalCents: 100 },
              { cardId: 'dup', cardName: 'B', monthlyCeilingCents: null, monthTotalCents: 200 },
            ],
          }),
        'DUPLICATE_CARD_ID',
        mod.CreditPlanError,
      );
    });
  });

  describe('evaluateCreditExitPlan — Glidepath, Year Rollovers, Debt-Free/On-Track/Compromised & Bounds (INV-702)', () => {
    it('matches the spec worked COMPROMISED reference vector across Dec -> Jan year rollover', () => {
      const mod = getCp();

      const res = mod.evaluateCreditExitPlan({
        monthlyCreditCapCents: 50_000,
        targetMonths: 3,
        startMonth: '2026-11',
        committedByMonth: {
          '2026-10': 999_999, // strictly before startMonth -> MUST be ignored!
          '2026-11': 70_000,
          '2026-12': 50_000,
          '2027-01': 20_000,
        },
      });

      expect(res.startMonth).toBe('2026-11');
      expect(res.targetMonths).toBe(3);
      expect(res.monthlyCreditCapCents).toBe(50_000);
      expect(res.months).toEqual([
        {
          month: '2026-11',
          monthIndex: 1,
          targetCapCents: 50_000,
          committedCents: 70_000,
          excessCents: 20_000,
          isCompromised: true,
        },
        {
          month: '2026-12',
          monthIndex: 2,
          targetCapCents: 50_000,
          committedCents: 50_000,
          excessCents: 0,
          isCompromised: false,
        },
        {
          month: '2027-01',
          monthIndex: 3,
          targetCapCents: 50_000,
          committedCents: 20_000,
          excessCents: 0,
          isCompromised: false,
        },
      ]);
      expect(res.summary).toEqual({
        compromisedMonthsCount: 1,
        firstCompromisedMonth: '2026-11',
        totalExcessCents: 20_000,
        totalCommittedHorizonCents: 140_000,
        beyondHorizonCommittedCents: 0,
        projectedZeroMonth: '2027-02',
        withinTargetHorizon: true,
        planStatus: 'COMPROMISED',
      });
    });

    it('classifies DEBT_FREE (including 0-cent cold-turkey cap), ON_TRACK, beyond-horizon commitments, and 1..60 month boundaries accurately', () => {
      const mod = getCp();

      // 1. DEBT_FREE with 0-cent cap & ignored historical months
      const debtFree = mod.evaluateCreditExitPlan({
        monthlyCreditCapCents: 0,
        targetMonths: 6,
        startMonth: '2026-04',
        committedByMonth: {
          '2026-03': 80_000, // before startMonth -> ignored
        },
      });
      expect(debtFree.months).toHaveLength(6);
      expect(debtFree.summary).toEqual({
        compromisedMonthsCount: 0,
        firstCompromisedMonth: null,
        totalExcessCents: 0,
        totalCommittedHorizonCents: 0,
        beyondHorizonCommittedCents: 0,
        projectedZeroMonth: '2026-04',
        withinTargetHorizon: true,
        planStatus: 'DEBT_FREE',
      });

      // 2. Cold-turkey 0-cent cap with 1-cent commitment -> COMPROMISED
      const coldTurkeyBreach = mod.evaluateCreditExitPlan({
        monthlyCreditCapCents: 0,
        targetMonths: 1,
        startMonth: '2026-04',
        committedByMonth: { '2026-04': 1 },
      });
      expect(coldTurkeyBreach.summary.planStatus).toBe('COMPROMISED');
      expect(coldTurkeyBreach.summary.compromisedMonthsCount).toBe(1);
      expect(coldTurkeyBreach.summary.totalExcessCents).toBe(1);
      expect(coldTurkeyBreach.summary.projectedZeroMonth).toBe('2026-05');

      // 3. ON_TRACK with commitments beyond target horizon -> withinTargetHorizon === false
      const beyond = mod.evaluateCreditExitPlan({
        monthlyCreditCapCents: 50_000,
        targetMonths: 2,
        startMonth: '2026-04',
        committedByMonth: {
          '2026-04': 30_000,
          '2026-05': 20_000,
          '2026-08': 15_000,
        },
      });
      expect(beyond.summary).toEqual({
        compromisedMonthsCount: 0,
        firstCompromisedMonth: null,
        totalExcessCents: 0,
        totalCommittedHorizonCents: 50_000,
        beyondHorizonCommittedCents: 15_000,
        projectedZeroMonth: '2026-09',
        withinTargetHorizon: false,
        planStatus: 'ON_TRACK',
      });

      // 4. Maximum valid horizon targetMonths === 60 advances cleanly across 5 full years
      const maxHorizon = mod.evaluateCreditExitPlan({
        monthlyCreditCapCents: 100_000,
        targetMonths: 60,
        startMonth: '2026-01',
        committedByMonth: { '2030-12': 40_000 },
      });
      expect(maxHorizon.months).toHaveLength(60);
      expect(maxHorizon.months[0]?.month).toBe('2026-01');
      expect(maxHorizon.months[59]?.month).toBe('2030-12');
      expect(maxHorizon.summary.projectedZeroMonth).toBe('2031-01');
      expect(maxHorizon.summary.withinTargetHorizon).toBe(true);
      expect(maxHorizon.summary.planStatus).toBe('ON_TRACK');
    });

    it('rejects targetMonths 0 & 61, negative/overflow caps, and invalid months with CreditPlanError', () => {
      const mod = getCp();

      for (const badMonths of [0, -5, 61, 12.5, Number.NaN]) {
        expectCreditPlanError(
          () =>
            mod.evaluateCreditExitPlan({
              monthlyCreditCapCents: 50_000,
              targetMonths: badMonths,
              startMonth: '2026-04',
              committedByMonth: {},
            }),
          'INVALID_TARGET_MONTHS',
          mod.CreditPlanError,
        );
      }

      expectCreditPlanError(
        () =>
          mod.evaluateCreditExitPlan({
            monthlyCreditCapCents: -1,
            targetMonths: 6,
            startMonth: '2026-04',
            committedByMonth: {},
          }),
        'INVALID_MONTHLY_CAP_CENTS',
        mod.CreditPlanError,
      );
      expectCreditPlanError(
        () =>
          mod.evaluateCreditExitPlan({
            monthlyCreditCapCents: 10_000_000_000_001,
            targetMonths: 6,
            startMonth: '2026-04',
            committedByMonth: {},
          }),
        'INVALID_MONTHLY_CAP_CENTS',
        mod.CreditPlanError,
      );
      expectCreditPlanError(
        () =>
          mod.evaluateCreditExitPlan({
            monthlyCreditCapCents: 50.25,
            targetMonths: 6,
            startMonth: '2026-04',
            committedByMonth: {},
          }),
        'INVALID_INTEGER_CENTS',
        mod.CreditPlanError,
      );
      expectCreditPlanError(
        () =>
          mod.evaluateCreditExitPlan({
            monthlyCreditCapCents: 50_000,
            targetMonths: 6,
            startMonth: '2026-13',
            committedByMonth: {},
          }),
        'INVALID_YEAR_MONTH',
        mod.CreditPlanError,
      );
      expectCreditPlanError(
        () =>
          mod.evaluateCreditExitPlan({
            monthlyCreditCapCents: 50_000,
            targetMonths: 6,
            startMonth: '2026-04',
            committedByMonth: { '2026-04': -10 },
          }),
        'INVALID_INTEGER_CENTS',
        mod.CreditPlanError,
      );
    });
  });
});
