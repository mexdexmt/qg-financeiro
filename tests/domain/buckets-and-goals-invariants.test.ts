import {
  expectBucketsGoalsError,
  loadBucketsAndGoalsModule,
  type BucketDriftInput,
  type BucketsAndGoalsModule,
  type GoalProjectionInput,
} from '../helpers/domain-loader';

describe('Stage M3 Pure Domain Invariants — Allocation Buckets & Savings Goals (INV-301..INV-310)', () => {
  let bg: BucketsAndGoalsModule | undefined;

  beforeAll(() => {
    bg = loadBucketsAndGoalsModule();
  });

  function getBg(): BucketsAndGoalsModule {
    return bg ?? loadBucketsAndGoalsModule();
  }

  describe('Contract Constants & BucketsGoalsError', () => {
    it('exports MAX_ALLOCATION_BUCKETS === 20 and constructs BucketsGoalsError cleanly', () => {
      const mod = getBg();
      expect(mod.MAX_ALLOCATION_BUCKETS).toBe(20);
      expect(Number.isSafeInteger(mod.MAX_ALLOCATION_BUCKETS)).toBe(true);

      const err = new mod.BucketsGoalsError('BASIS_POINTS_SUM_MISMATCH', 'Sum must equal 10000');
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(mod.BucketsGoalsError);
      expect(err.name).toBe('BucketsGoalsError');
      expect(err.code).toBe('BASIS_POINTS_SUM_MISMATCH');
      expect(err.message).toBe('Sum must equal 10000');
    });
  });

  describe('computeBucketDrift — Exact 10_000 BPS, Drift & Zero-Sum Rebalance (INV-301..INV-303)', () => {
    it('matches the spec worked reference vector with exact drift and zero-sum rebalance deltas', () => {
      const mod = getBg();

      const result = mod.computeBucketDrift([
        { bucketId: 'a', targetBps: 5_000, actualCents: 70_000 },
        { bucketId: 'b', targetBps: 3_000, actualCents: 20_000 },
        { bucketId: 'c', targetBps: 2_000, actualCents: 10_000 },
      ]);

      expect(result).toEqual({
        totalAllocatedAssetsCents: 100_000,
        targetBpsTotal: 10_000,
        maxAbsDriftBps: 2_000,
        buckets: [
          {
            bucketId: 'a',
            targetBps: 5_000,
            actualCents: 70_000,
            actualBps: 7_000,
            driftBps: 2_000,
            targetCents: 50_000,
            rebalanceDeltaCents: -20_000,
          },
          {
            bucketId: 'b',
            targetBps: 3_000,
            actualCents: 20_000,
            actualBps: 2_000,
            driftBps: -1_000,
            targetCents: 30_000,
            rebalanceDeltaCents: 10_000,
          },
          {
            bucketId: 'c',
            targetBps: 2_000,
            actualCents: 10_000,
            actualBps: 1_000,
            driftBps: -1_000,
            targetCents: 20_000,
            rebalanceDeltaCents: 10_000,
          },
        ],
      });

      expect(result.buckets.reduce((s, b) => s + b.actualBps, 0)).toBe(10_000);
      expect(result.buckets.reduce((s, b) => s + b.driftBps, 0)).toBe(0);
      expect(result.buckets.reduce((s, b) => s + b.rebalanceDeltaCents, 0)).toBe(0);
    });

    it('uses Hamilton Largest Remainder for indivisible actualBps so SUM(actualBps)===10_000 and SUM(rebalanceDeltaCents)===0', () => {
      const mod = getBg();

      const result = mod.computeBucketDrift([
        { bucketId: 'b1', targetBps: 3_334, actualCents: 33_333 },
        { bucketId: 'b2', targetBps: 3_333, actualCents: 33_333 },
        { bucketId: 'b3', targetBps: 3_333, actualCents: 33_333 },
      ]);

      expect(result.totalAllocatedAssetsCents).toBe(99_999);
      expect(result.buckets.map((b) => b.actualBps)).toEqual([3_334, 3_333, 3_333]);
      expect(result.buckets.map((b) => b.driftBps)).toEqual([0, 0, 0]);
      expect(result.buckets.map((b) => b.targetCents)).toEqual([33_339, 33_330, 33_330]);
      expect(result.buckets.map((b) => b.rebalanceDeltaCents)).toEqual([6, -3, -3]);
      expect(result.buckets.reduce((s, b) => s + b.actualBps, 0)).toBe(10_000);
      expect(result.buckets.reduce((s, b) => s + b.rebalanceDeltaCents, 0)).toBe(0);
      expect(Object.is(result.maxAbsDriftBps, 0)).toBe(true);
    });

    it('handles zero total allocated assets cleanly with actualBps=0 and normalized +0 values', () => {
      const mod = getBg();

      const result = mod.computeBucketDrift([
        { bucketId: 'emergency', targetBps: 5_000, actualCents: 0 },
        { bucketId: 'fixed', targetBps: 3_000, actualCents: 0 },
        { bucketId: 'variable', targetBps: 2_000, actualCents: 0 },
      ]);

      expect(Object.is(result.totalAllocatedAssetsCents, 0)).toBe(true);
      expect(result.targetBpsTotal).toBe(10_000);
      expect(result.maxAbsDriftBps).toBe(5_000);
      expect(result.buckets.map((b) => b.actualBps)).toEqual([0, 0, 0]);
      expect(result.buckets.map((b) => b.driftBps)).toEqual([-5_000, -3_000, -2_000]);
      expect(result.buckets.map((b) => b.targetCents)).toEqual([0, 0, 0]);
      expect(result.buckets.map((b) => b.rebalanceDeltaCents)).toEqual([0, 0, 0]);

      for (const b of result.buckets) {
        expect(Object.is(b.actualBps, 0)).toBe(true);
        expect(Object.is(b.targetCents, 0)).toBe(true);
        expect(Object.is(b.rebalanceDeltaCents, 0)).toBe(true);
      }
    });

    it('clamps overdrawn negative linked ASSET balances to 0 for weights while preserving original signed actualCents', () => {
      const mod = getBg();

      const result = mod.computeBucketDrift([
        { bucketId: 'overdrawn', targetBps: 5_000, actualCents: -10_000 },
        { bucketId: 'positive', targetBps: 5_000, actualCents: 100_000 },
      ]);

      expect(result.totalAllocatedAssetsCents).toBe(100_000);
      expect(result.buckets).toEqual([
        {
          bucketId: 'overdrawn',
          targetBps: 5_000,
          actualCents: -10_000,
          actualBps: 0,
          driftBps: -5_000,
          targetCents: 50_000,
          rebalanceDeltaCents: 50_000,
        },
        {
          bucketId: 'positive',
          targetBps: 5_000,
          actualCents: 100_000,
          actualBps: 10_000,
          driftBps: 5_000,
          targetCents: 50_000,
          rebalanceDeltaCents: -50_000,
        },
      ]);
      expect(result.buckets.reduce((s, b) => s + b.actualBps, 0)).toBe(10_000);
      expect(result.buckets.reduce((s, b) => s + b.rebalanceDeltaCents, 0)).toBe(0);

      // All-negative accounts behave as 0 total positive assets
      const allNeg = mod.computeBucketDrift([
        { bucketId: 'n1', targetBps: 6_000, actualCents: -5_000 },
        { bucketId: 'n2', targetBps: 4_000, actualCents: -2_000 },
      ]);
      expect(allNeg.totalAllocatedAssetsCents).toBe(0);
      expect(allNeg.buckets.map((b) => b.actualBps)).toEqual([0, 0]);
      expect(allNeg.buckets.map((b) => b.rebalanceDeltaCents)).toEqual([0, 0]);
    });

    it('normalizes exact-zero drift and rebalance deltas to positive +0 and handles BigInt-scale assets safely', () => {
      const mod = getBg();

      const balanced = mod.computeBucketDrift([
        { bucketId: 'b1', targetBps: 5_000, actualCents: 50_000 },
        { bucketId: 'b2', targetBps: 5_000, actualCents: 50_000 },
      ]);
      for (const b of balanced.buckets) {
        expect(Object.is(b.driftBps, 0)).toBe(true);
        expect(Object.is(b.rebalanceDeltaCents, 0)).toBe(true);
      }
      expect(Object.is(balanced.maxAbsDriftBps, 0)).toBe(true);

      // BigInt overflow safety: 5_000_000_000_001 * 10_000 > Number.MAX_SAFE_INTEGER
      const huge = mod.computeBucketDrift([
        { bucketId: 'zero-bal', targetBps: 0, actualCents: 0 },
        { bucketId: 'big-a', targetBps: 5_000, actualCents: 5_000_000_000_001 },
        { bucketId: 'big-b', targetBps: 5_000, actualCents: 5_000_000_000_000 },
      ]);
      expect(huge.buckets[0]?.actualBps).toBe(0);
      expect(huge.buckets.reduce((s, b) => s + b.actualBps, 0)).toBe(10_000);
      expect(huge.buckets.reduce((s, b) => s + BigInt(b.rebalanceDeltaCents), 0n)).toBe(0n);
    });

    it('accepts exactly MAX_ALLOCATION_BUCKETS (20) and rejects 0, 21, invalid bps, duplicates, and non-integer cents', () => {
      const mod = getBg();

      // Exact upper bound: 20 buckets x 500 bps = 10_000 bps
      const twentyBuckets: BucketDriftInput[] = Array.from({ length: 20 }, (_, i) => ({
        bucketId: `bucket-${i + 1}`,
        targetBps: 500,
        actualCents: (i + 1) * 1_000,
      }));
      const res20 = mod.computeBucketDrift(twentyBuckets);
      expect(res20.buckets).toHaveLength(20);
      expect(res20.buckets.reduce((s, b) => s + b.actualBps, 0)).toBe(10_000);
      expect(res20.buckets.reduce((s, b) => s + b.rebalanceDeltaCents, 0)).toBe(0);

      // 21 buckets -> TOO_MANY_BUCKETS
      const twentyOneBuckets: BucketDriftInput[] = Array.from({ length: 21 }, (_, i) => ({
        bucketId: `bucket-${i + 1}`,
        targetBps: i === 0 ? 10_000 : 0,
        actualCents: 0,
      }));
      expectBucketsGoalsError(
        () => mod.computeBucketDrift(twentyOneBuckets),
        'TOO_MANY_BUCKETS',
        mod.BucketsGoalsError,
      );

      // Empty -> EMPTY_BUCKETS
      expectBucketsGoalsError(() => mod.computeBucketDrift([]), 'EMPTY_BUCKETS', mod.BucketsGoalsError);

      // Blank bucketId -> INVALID_BUCKET_ID
      expectBucketsGoalsError(
        () => mod.computeBucketDrift([{ bucketId: '   ', targetBps: 10_000, actualCents: 0 }]),
        'INVALID_BUCKET_ID',
        mod.BucketsGoalsError,
      );

      // Duplicate bucketId -> DUPLICATE_BUCKET_ID
      expectBucketsGoalsError(
        () =>
          mod.computeBucketDrift([
            { bucketId: 'dup', targetBps: 5_000, actualCents: 0 },
            { bucketId: 'dup', targetBps: 5_000, actualCents: 0 },
          ]),
        'DUPLICATE_BUCKET_ID',
        mod.BucketsGoalsError,
      );

      // Invalid targetBps -> INVALID_BASIS_POINTS
      expectBucketsGoalsError(
        () =>
          mod.computeBucketDrift([
            { bucketId: 'a', targetBps: -1, actualCents: 0 },
            { bucketId: 'b', targetBps: 10_001, actualCents: 0 },
          ]),
        'INVALID_BASIS_POINTS',
        mod.BucketsGoalsError,
      );

      // Sum !== 10_000 -> BASIS_POINTS_SUM_MISMATCH
      expectBucketsGoalsError(
        () =>
          mod.computeBucketDrift([
            { bucketId: 'a', targetBps: 5_000, actualCents: 0 },
            { bucketId: 'b', targetBps: 4_999, actualCents: 0 },
          ]),
        'BASIS_POINTS_SUM_MISMATCH',
        mod.BucketsGoalsError,
      );
      expectBucketsGoalsError(
        () =>
          mod.computeBucketDrift([
            { bucketId: 'a', targetBps: 5_000, actualCents: 0 },
            { bucketId: 'b', targetBps: 5_001, actualCents: 0 },
          ]),
        'BASIS_POINTS_SUM_MISMATCH',
        mod.BucketsGoalsError,
      );

      // Float actualCents -> INVALID_INTEGER_CENTS
      expectBucketsGoalsError(
        () => mod.computeBucketDrift([{ bucketId: 'a', targetBps: 10_000, actualCents: 100.5 }]),
        'INVALID_INTEGER_CENTS',
        mod.BucketsGoalsError,
      );
    });
  });

  describe('computeGoalProjection — Status, Floor Progress, Ceiling Monthly & Rollover ETA (INV-308..INV-310)', () => {
    it('matches all spec worked reference vectors (BEHIND, ON_TRACK w/ 9999 bps floor, COMPLETED)', () => {
      const mod = getBg();

      // BEHIND + Dec->Jan rollover + BigInt ceiling (100_000 / 9 = 11_111.11 -> 11_112)
      expect(
        mod.computeGoalProjection({
          targetCents: 100_000,
          currentCents: 0,
          monthlyContributionCents: 10_000,
          currentMonth: '2026-03',
          targetDate: '2026-12-15',
        }),
      ).toEqual({
        remainingCents: 100_000,
        progressBps: 0,
        requiredMonthlyCents: 11_112,
        monthsToCompletion: 10,
        estimatedCompletionMonth: '2027-01',
        status: 'BEHIND',
      });

      // ON_TRACK + progressBps floor monotonicity (99_999 / 100_000 === 9_999, NEVER 10_000)
      expect(
        mod.computeGoalProjection({
          targetCents: 100_000,
          currentCents: 99_999,
          monthlyContributionCents: 5_000,
          currentMonth: '2026-03',
          targetDate: '2026-04-30',
        }),
      ).toEqual({
        remainingCents: 1,
        progressBps: 9_999,
        requiredMonthlyCents: 1,
        monthsToCompletion: 1,
        estimatedCompletionMonth: '2026-04',
        status: 'ON_TRACK',
      });

      // COMPLETED (overfunded + zero contribution)
      const completed = mod.computeGoalProjection({
        targetCents: 100_000,
        currentCents: 120_000,
        monthlyContributionCents: 0,
        currentMonth: '2026-03',
        targetDate: '2026-12-31',
      });
      expect(completed).toEqual({
        remainingCents: 0,
        progressBps: 10_000,
        requiredMonthlyCents: 0,
        monthsToCompletion: 0,
        estimatedCompletionMonth: '2026-03',
        status: 'COMPLETED',
      });
      expect(Object.is(completed.remainingCents, 0)).toBe(true);
      expect(Object.is(completed.requiredMonthlyCents, 0)).toBe(true);
    });

    it('handles NO_CONTRIBUTION, null targetDate, past targetDate, negative currentCents, multi-year rollover, and >9999 year guard', () => {
      const mod = getBg();

      // NO_CONTRIBUTION
      expect(
        mod.computeGoalProjection({
          targetCents: 100_000,
          currentCents: 25_000,
          monthlyContributionCents: 0,
          currentMonth: '2026-03',
          targetDate: '2026-06-30',
        }),
      ).toEqual({
        remainingCents: 75_000,
        progressBps: 2_500,
        requiredMonthlyCents: 25_000,
        monthsToCompletion: null,
        estimatedCompletionMonth: null,
        status: 'NO_CONTRIBUTION',
      });

      // Null targetDate -> requiredMonthlyCents is null, ON_TRACK with multi-year rollover (2026-10 + 27m = 2029-01)
      expect(
        mod.computeGoalProjection({
          targetCents: 270_000,
          currentCents: 0,
          monthlyContributionCents: 10_000,
          currentMonth: '2026-10',
          targetDate: null,
        }),
      ).toEqual({
        remainingCents: 270_000,
        progressBps: 0,
        requiredMonthlyCents: null,
        monthsToCompletion: 27,
        estimatedCompletionMonth: '2029-01',
        status: 'ON_TRACK',
      });

      // Completed with null targetDate -> requiredMonthlyCents stays null
      expect(
        mod.computeGoalProjection({
          targetCents: 50_000,
          currentCents: 50_000,
          monthlyContributionCents: 0,
          currentMonth: '2026-03',
          targetDate: null,
        }),
      ).toEqual({
        remainingCents: 0,
        progressBps: 10_000,
        requiredMonthlyCents: null,
        monthsToCompletion: 0,
        estimatedCompletionMonth: '2026-03',
        status: 'COMPLETED',
      });

      // Past targetDate clamps monthsUntilTarget to 1
      expect(
        mod.computeGoalProjection({
          targetCents: 100_000,
          currentCents: 50_000,
          monthlyContributionCents: 25_000,
          currentMonth: '2026-06',
          targetDate: '2026-03-15',
        }),
      ).toEqual({
        remainingCents: 50_000,
        progressBps: 5_000,
        requiredMonthlyCents: 50_000,
        monthsToCompletion: 2,
        estimatedCompletionMonth: '2026-08',
        status: 'BEHIND',
      });

      // Negative currentCents clamped to 0 for progress & remaining
      expect(
        mod.computeGoalProjection({
          targetCents: 100_000,
          currentCents: -20_000,
          monthlyContributionCents: 50_000,
          currentMonth: '2026-03',
          targetDate: '2026-05-31',
        }),
      ).toEqual({
        remainingCents: 100_000,
        progressBps: 0,
        requiredMonthlyCents: 50_000,
        monthsToCompletion: 2,
        estimatedCompletionMonth: '2026-05',
        status: 'ON_TRACK',
      });

      // Extreme horizon resulting year > 9999 returns estimatedCompletionMonth: null safely
      const extreme = mod.computeGoalProjection({
        targetCents: 10_000_000_000_000,
        currentCents: 0,
        monthlyContributionCents: 1,
        currentMonth: '2026-03',
        targetDate: null,
      });
      expect(extreme.monthsToCompletion).toBe(10_000_000_000_000);
      expect(extreme.estimatedCompletionMonth).toBeNull();
      expect(extreme.status).toBe('ON_TRACK');
    });

    it('satisfies integer-ceiling exactness for requiredMonthlyCents and monthsToCompletion (INV-309, INV-310)', () => {
      const mod = getBg();
      const targets = [1, 7, 99_999, 100_000, 1_000_003];
      const contributions = [1, 3, 7, 1_111, 33_333];

      for (const targetCents of targets) {
        for (const monthlyContributionCents of contributions) {
          const proj = mod.computeGoalProjection({
            targetCents,
            currentCents: 0,
            monthlyContributionCents,
            currentMonth: '2026-01',
            targetDate: '2026-08-15', // M = 7 months
          });

          const req = proj.requiredMonthlyCents;
          const months = proj.monthsToCompletion;
          expect(req).not.toBeNull();
          expect(months).not.toBeNull();
          if (req === null || months === null) {
            throw new Error('Expected non-null requiredMonthlyCents and monthsToCompletion');
          }

          expect(7 * req).toBeGreaterThanOrEqual(targetCents);
          expect(7 * (req - 1)).toBeLessThan(targetCents);

          expect(months * monthlyContributionCents).toBeGreaterThanOrEqual(targetCents);
          expect((months - 1) * monthlyContributionCents).toBeLessThan(targetCents);
        }
      }
    });

    it('rejects invalid inputs with exact BucketsGoalsError codes', () => {
      const mod = getBg();
      const valid: GoalProjectionInput = {
        targetCents: 100_000,
        currentCents: 10_000,
        monthlyContributionCents: 5_000,
        currentMonth: '2026-03',
        targetDate: '2026-12-31',
      };

      expectBucketsGoalsError(
        () => mod.computeGoalProjection({ ...valid, targetCents: 0 }),
        'INVALID_TARGET_CENTS',
        mod.BucketsGoalsError,
      );
      expectBucketsGoalsError(
        () => mod.computeGoalProjection({ ...valid, targetCents: -100 }),
        'INVALID_TARGET_CENTS',
        mod.BucketsGoalsError,
      );
      expectBucketsGoalsError(
        () => mod.computeGoalProjection({ ...valid, targetCents: 100.5 }),
        'INVALID_INTEGER_CENTS',
        mod.BucketsGoalsError,
      );
      expectBucketsGoalsError(
        () => mod.computeGoalProjection({ ...valid, currentCents: Number.NaN }),
        'INVALID_INTEGER_CENTS',
        mod.BucketsGoalsError,
      );
      expectBucketsGoalsError(
        () => mod.computeGoalProjection({ ...valid, monthlyContributionCents: -1 }),
        'NEGATIVE_CONTRIBUTION',
        mod.BucketsGoalsError,
      );
      expectBucketsGoalsError(
        () => mod.computeGoalProjection({ ...valid, currentMonth: '2026-13' }),
        'INVALID_YEAR_MONTH',
        mod.BucketsGoalsError,
      );
      expectBucketsGoalsError(
        () => mod.computeGoalProjection({ ...valid, currentMonth: '1969-12' }),
        'INVALID_YEAR_MONTH',
        mod.BucketsGoalsError,
      );
      expectBucketsGoalsError(
        () => mod.computeGoalProjection({ ...valid, targetDate: '2026/12/31' }),
        'INVALID_DATE_FORMAT',
        mod.BucketsGoalsError,
      );
      expectBucketsGoalsError(
        () => mod.computeGoalProjection({ ...valid, targetDate: '2026-02-29' }),
        'INVALID_CALENDAR_DATE',
        mod.BucketsGoalsError,
      );
      expectBucketsGoalsError(
        () => mod.computeGoalProjection({ ...valid, targetDate: '2101-01-01' }),
        'INVALID_CALENDAR_DATE',
        mod.BucketsGoalsError,
      );
    });
  });
});
