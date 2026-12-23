import {
  expectSimulatorError,
  loadSimulatorModule,
  type CompoundYieldInput,
  type SimulatorModule,
} from '../helpers/domain-loader';

describe('Wave 2 Pure Domain Invariants — Compound Yield Simulator (INV-401..INV-404)', () => {
  let sim: SimulatorModule | undefined;

  beforeAll(() => {
    sim = loadSimulatorModule();
  });

  function getSim(): SimulatorModule {
    return sim ?? loadSimulatorModule();
  }

  describe('Contract Constants & SimulatorError', () => {
    it('exports canonical simulator bounds and SimulatorError class', () => {
      const mod = getSim();
      expect(mod.MIN_SIMULATOR_YEARS).toBe(1);
      expect(mod.MAX_SIMULATOR_YEARS).toBe(50);
      expect(mod.MAX_ANNUAL_RATE_BPS).toBe(10_000);
      expect(mod.MAX_INITIAL_BALANCE_CENTS).toBe(10_000_000_000_000);
      expect(mod.MAX_MONTHLY_CONTRIBUTION_CENTS).toBe(10_000_000_000);

      const err = new mod.SimulatorError('PROJECTION_OVERFLOW', 'Balance overflowed safe integer');
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(mod.SimulatorError);
      expect(err.name).toBe('SimulatorError');
      expect(err.code).toBe('PROJECTION_OVERFLOW');
      expect(err.message).toBe('Balance overflowed safe integer');
    });
  });

  describe('Spec 04 Exact Worked Reference Vectors (V1..V6)', () => {
    it('V1 — 0% linear identity: (100_000, 50_000, 2y, 0 bps) (INV-401)', () => {
      const mod = getSim();
      const result = mod.simulateCompoundYield({
        initialBalanceCents: 100_000,
        monthlyContributionCents: 50_000,
        years: 2,
        annualRateBps: 0,
      });

      expect(result).toEqual({
        initialBalanceCents: 100_000,
        totalContributedCents: 1_200_000,
        totalYieldCents: 0,
        finalBalanceCents: 1_300_000,
        yearlySeries: [
          {
            year: 1,
            contributedCents: 600_000,
            yieldCents: 0,
            endingBalanceCents: 700_000,
          },
          {
            year: 2,
            contributedCents: 1_200_000,
            yieldCents: 0,
            endingBalanceCents: 1_300_000,
          },
        ],
      });
      expect(Object.is(result.totalYieldCents, 0)).toBe(true);
    });

    it('V2 — 12% lump sum, 1y: (100_000, 0, 1y, 1200 bps)', () => {
      const mod = getSim();
      expect(
        mod.simulateCompoundYield({
          initialBalanceCents: 100_000,
          monthlyContributionCents: 0,
          years: 1,
          annualRateBps: 1_200,
        }),
      ).toEqual({
        initialBalanceCents: 100_000,
        totalContributedCents: 0,
        totalYieldCents: 12_684,
        finalBalanceCents: 112_684,
        yearlySeries: [
          {
            year: 1,
            contributedCents: 0,
            yieldCents: 12_684,
            endingBalanceCents: 112_684,
          },
        ],
      });
    });

    it('V3 — 12% monthly contribution only, 1y: (0, 10_000, 1y, 1200 bps)', () => {
      const mod = getSim();
      expect(
        mod.simulateCompoundYield({
          initialBalanceCents: 0,
          monthlyContributionCents: 10_000,
          years: 1,
          annualRateBps: 1_200,
        }),
      ).toEqual({
        initialBalanceCents: 0,
        totalContributedCents: 120_000,
        totalYieldCents: 6_825,
        finalBalanceCents: 126_825,
        yearlySeries: [
          {
            year: 1,
            contributedCents: 120_000,
            yieldCents: 6_825,
            endingBalanceCents: 126_825,
          },
        ],
      });
    });

    it('V4 — 12% combined, 3y: (100_000, 50_000, 3y, 1200 bps)', () => {
      const mod = getSim();
      expect(
        mod.simulateCompoundYield({
          initialBalanceCents: 100_000,
          monthlyContributionCents: 50_000,
          years: 3,
          annualRateBps: 1_200,
        }),
      ).toEqual({
        initialBalanceCents: 100_000,
        totalContributedCents: 1_800_000,
        totalYieldCents: 396_925,
        finalBalanceCents: 2_296_925,
        yearlySeries: [
          {
            year: 1,
            contributedCents: 600_000,
            yieldCents: 46_809,
            endingBalanceCents: 746_809,
          },
          {
            year: 2,
            contributedCents: 1_200_000,
            yieldCents: 175_650,
            endingBalanceCents: 1_475_650,
          },
          {
            year: 3,
            contributedCents: 1_800_000,
            yieldCents: 396_925,
            endingBalanceCents: 2_296_925,
          },
        ],
      });
    });

    it('V5 — zero everything: (0, 0, 5y, 1200 bps) yields normalized +0 across all 5 years', () => {
      const mod = getSim();
      const result = mod.simulateCompoundYield({
        initialBalanceCents: 0,
        monthlyContributionCents: 0,
        years: 5,
        annualRateBps: 1_200,
      });

      expect(result.initialBalanceCents).toBe(0);
      expect(result.totalContributedCents).toBe(0);
      expect(result.totalYieldCents).toBe(0);
      expect(result.finalBalanceCents).toBe(0);
      expect(result.yearlySeries).toEqual([
        { year: 1, contributedCents: 0, yieldCents: 0, endingBalanceCents: 0 },
        { year: 2, contributedCents: 0, yieldCents: 0, endingBalanceCents: 0 },
        { year: 3, contributedCents: 0, yieldCents: 0, endingBalanceCents: 0 },
        { year: 4, contributedCents: 0, yieldCents: 0, endingBalanceCents: 0 },
        { year: 5, contributedCents: 0, yieldCents: 0, endingBalanceCents: 0 },
      ]);
      expect(Object.is(result.finalBalanceCents, 0)).toBe(true);
    });

    it('V6 — overflow guard: (10_000_000_000_000, 0, 50y, 10_000 bps) throws SimulatorError(PROJECTION_OVERFLOW) (INV-404)', () => {
      const mod = getSim();
      expectSimulatorError(
        () =>
          mod.simulateCompoundYield({
            initialBalanceCents: 10_000_000_000_000,
            monthlyContributionCents: 0,
            years: 50,
            annualRateBps: 10_000,
          }),
        'PROJECTION_OVERFLOW',
        mod.SimulatorError,
      );
    });
  });

  describe('Conservation, Monotonicity & Property Matrix (INV-401..INV-404)', () => {
    it('satisfies exact conservation, monotonic yearlySeries, and safe-integer outputs across a broad horizon/rate matrix', () => {
      const mod = getSim();
      const scenarios: readonly CompoundYieldInput[] = [
        { initialBalanceCents: 0, monthlyContributionCents: 1, years: 1, annualRateBps: 0 },
        { initialBalanceCents: 1, monthlyContributionCents: 1, years: 50, annualRateBps: 0 },
        { initialBalanceCents: 500_000, monthlyContributionCents: 100_000, years: 10, annualRateBps: 650 },
        { initialBalanceCents: 1_000_000, monthlyContributionCents: 250_000, years: 30, annualRateBps: 1_050 },
        { initialBalanceCents: 50_000, monthlyContributionCents: 20_000, years: 50, annualRateBps: 800 },
        { initialBalanceCents: 100_000, monthlyContributionCents: 0, years: 5, annualRateBps: 10_000 },
      ];

      for (const scenario of scenarios) {
        const res = mod.simulateCompoundYield(scenario);

        // INV-403: exact length and terminal equality
        expect(res.yearlySeries).toHaveLength(scenario.years);
        expect(res.initialBalanceCents).toBe(scenario.initialBalanceCents);
        expect(res.totalContributedCents).toBe(scenario.monthlyContributionCents * 12 * scenario.years);

        // INV-402: global conservation identity
        expect(res.finalBalanceCents).toBe(
          res.initialBalanceCents + res.totalContributedCents + res.totalYieldCents,
        );
        expect(res.totalYieldCents).toBe(
          res.finalBalanceCents - res.initialBalanceCents - res.totalContributedCents,
        );

        // INV-401: zero-rate linear identity
        if (scenario.annualRateBps === 0) {
          expect(res.totalYieldCents).toBe(0);
          expect(res.finalBalanceCents).toBe(
            scenario.initialBalanceCents + scenario.monthlyContributionCents * 12 * scenario.years,
          );
        }

        // INV-402, INV-403, INV-404 per-year checks
        for (let i = 0; i < res.yearlySeries.length; i += 1) {
          const point = res.yearlySeries[i];
          if (point === undefined) {
            throw new Error('Unexpected undefined yearly point');
          }

          expect(point.year).toBe(i + 1);
          expect(Number.isSafeInteger(point.contributedCents)).toBe(true);
          expect(Number.isSafeInteger(point.yieldCents)).toBe(true);
          expect(Number.isSafeInteger(point.endingBalanceCents)).toBe(true);
          expect(point.contributedCents).toBeGreaterThanOrEqual(0);
          expect(point.yieldCents).toBeGreaterThanOrEqual(0);
          expect(point.endingBalanceCents).toBeGreaterThanOrEqual(0);

          expect(point.endingBalanceCents).toBe(
            res.initialBalanceCents + point.contributedCents + point.yieldCents,
          );

          if (i > 0) {
            const prev = res.yearlySeries[i - 1];
            if (prev === undefined) {
              throw new Error('Unexpected undefined previous yearly point');
            }
            expect(point.year).toBe(prev.year + 1);
            expect(point.contributedCents).toBeGreaterThanOrEqual(prev.contributedCents);
            expect(point.yieldCents).toBeGreaterThanOrEqual(prev.yieldCents);
            expect(point.endingBalanceCents).toBeGreaterThanOrEqual(prev.endingBalanceCents);
          }
        }

        const terminal = res.yearlySeries[res.yearlySeries.length - 1];
        expect(terminal?.contributedCents).toBe(res.totalContributedCents);
        expect(terminal?.yieldCents).toBe(res.totalYieldCents);
        expect(terminal?.endingBalanceCents).toBe(res.finalBalanceCents);
      }
    });
  });

  describe('Input Validation Error Contracts (SimulatorError)', () => {
    const validBase: CompoundYieldInput = {
      initialBalanceCents: 100_000,
      monthlyContributionCents: 50_000,
      years: 5,
      annualRateBps: 1_200,
    };

    it('rejects non-safe-integer cents with INVALID_INTEGER_CENTS', () => {
      const mod = getSim();
      for (const badInt of [10.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
        expectSimulatorError(
          () => mod.simulateCompoundYield({ ...validBase, initialBalanceCents: badInt }),
          'INVALID_INTEGER_CENTS',
          mod.SimulatorError,
        );
        expectSimulatorError(
          () => mod.simulateCompoundYield({ ...validBase, monthlyContributionCents: badInt }),
          'INVALID_INTEGER_CENTS',
          mod.SimulatorError,
        );
      }
    });

    it('rejects out-of-range initialBalanceCents and monthlyContributionCents', () => {
      const mod = getSim();
      expectSimulatorError(
        () => mod.simulateCompoundYield({ ...validBase, initialBalanceCents: -1 }),
        'INVALID_INITIAL_BALANCE',
        mod.SimulatorError,
      );
      expectSimulatorError(
        () =>
          mod.simulateCompoundYield({
            ...validBase,
            initialBalanceCents: mod.MAX_INITIAL_BALANCE_CENTS + 1,
          }),
        'INVALID_INITIAL_BALANCE',
        mod.SimulatorError,
      );

      expectSimulatorError(
        () => mod.simulateCompoundYield({ ...validBase, monthlyContributionCents: -1 }),
        'INVALID_MONTHLY_CONTRIBUTION',
        mod.SimulatorError,
      );
      expectSimulatorError(
        () =>
          mod.simulateCompoundYield({
            ...validBase,
            monthlyContributionCents: mod.MAX_MONTHLY_CONTRIBUTION_CENTS + 1,
          }),
        'INVALID_MONTHLY_CONTRIBUTION',
        mod.SimulatorError,
      );
    });

    it('rejects invalid years and annualRateBps bounds', () => {
      const mod = getSim();
      for (const badYears of [0, -1, 51, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        expectSimulatorError(
          () => mod.simulateCompoundYield({ ...validBase, years: badYears }),
          'INVALID_YEARS',
          mod.SimulatorError,
        );
      }

      for (const badBps of [-1, 10_001, 12.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        expectSimulatorError(
          () => mod.simulateCompoundYield({ ...validBase, annualRateBps: badBps }),
          'INVALID_ANNUAL_RATE_BPS',
          mod.SimulatorError,
        );
      }
    });
  });
});
