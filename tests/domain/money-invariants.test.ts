import {
  expectDomainMathError,
  loadMoneyModule,
  type AllocationBucketInput,
  type LedgerEntryInput,
  type MoneyModule,
  type RemainderStrategy,
} from '../helpers/domain-loader';

describe('src/domain/money.ts — Financial Math Invariants (INV-01..INV-03, INV-08..INV-13)', () => {
  let money: MoneyModule | undefined;

  beforeAll(() => {
    money = loadMoneyModule();
  });

  function getMoney(): MoneyModule {
    if (!money) {
      return loadMoneyModule();
    }
    return money;
  }

  describe('Contract Constants & DomainMathError', () => {
    it('exports BASIS_POINTS_TOTAL === 10_000 as a safe integer', () => {
      const m = getMoney();
      expect(m.BASIS_POINTS_TOTAL).toBe(10_000);
      expect(Number.isSafeInteger(m.BASIS_POINTS_TOTAL)).toBe(true);
    });

    it('constructs DomainMathError extending Error with name, code, and message', () => {
      const m = getMoney();
      const err = new m.DomainMathError('UNBALANCED_LEDGER_ENTRIES', 'Entries must sum to zero');

      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(m.DomainMathError);
      expect(err.name).toBe('DomainMathError');
      expect(err.code).toBe('UNBALANCED_LEDGER_ENTRIES');
      expect(err.message).toBe('Entries must sum to zero');
    });
  });

  describe('splitInstallments — Penny-Spread Exact Conservation (INV-01, INV-08, INV-09)', () => {
    it('matches all spec worked reference vectors for FIRST (default) and LAST strategies', () => {
      const m = getMoney();

      expect(m.splitInstallments(10_000, 3)).toEqual([3_334, 3_333, 3_333]);
      expect(m.splitInstallments(10_000, 3, 'FIRST')).toEqual([3_334, 3_333, 3_333]);
      expect(m.splitInstallments(10_000, 3, 'LAST')).toEqual([3_333, 3_333, 3_334]);

      expect(m.splitInstallments(10_000, 6, 'FIRST')).toEqual([
        1_667, 1_667, 1_667, 1_667, 1_666, 1_666,
      ]);
      expect(m.splitInstallments(10_000, 6, 'LAST')).toEqual([
        1_666, 1_666, 1_667, 1_667, 1_667, 1_667,
      ]);

      expect(m.splitInstallments(10_000, 1)).toEqual([10_000]);
      expect(m.splitInstallments(10_000, 1, 'LAST')).toEqual([10_000]);
    });

    it('splits cleanly across prime and calendar installment counts (3, 7, 11, 12)', () => {
      const m = getMoney();

      expect(m.splitInstallments(10_000, 7, 'FIRST')).toEqual([
        1_429, 1_429, 1_429, 1_429, 1_428, 1_428, 1_428,
      ]);
      expect(m.splitInstallments(10_000, 7, 'LAST')).toEqual([
        1_428, 1_428, 1_428, 1_429, 1_429, 1_429, 1_429,
      ]);

      expect(m.splitInstallments(10_000, 11, 'FIRST')).toEqual([
        910, 909, 909, 909, 909, 909, 909, 909, 909, 909, 909,
      ]);
      expect(m.splitInstallments(10_000, 11, 'LAST')).toEqual([
        909, 909, 909, 909, 909, 909, 909, 909, 909, 909, 910,
      ]);

      expect(m.splitInstallments(10_000, 12, 'FIRST')).toEqual([
        834, 834, 834, 834, 833, 833, 833, 833, 833, 833, 833, 833,
      ]);
      expect(m.splitInstallments(10_000, 12, 'LAST')).toEqual([
        833, 833, 833, 833, 833, 833, 833, 833, 834, 834, 834, 834,
      ]);
    });

    it('handles minimum boundary cases including totalCents < installmentCount (1/1, 2/3, 1/5)', () => {
      const m = getMoney();

      expect(m.splitInstallments(1, 1)).toEqual([1]);
      expect(m.splitInstallments(2, 3, 'FIRST')).toEqual([1, 1, 0]);
      expect(m.splitInstallments(2, 3, 'LAST')).toEqual([0, 1, 1]);
      expect(m.splitInstallments(1, 5, 'FIRST')).toEqual([1, 0, 0, 0, 0]);
      expect(m.splitInstallments(1, 5, 'LAST')).toEqual([0, 0, 0, 0, 1]);
    });

    it('handles exact division with zero remainder identically for FIRST and LAST', () => {
      const m = getMoney();
      const first = m.splitInstallments(12_000, 12, 'FIRST');
      const last = m.splitInstallments(12_000, 12, 'LAST');

      expect(first).toEqual(Array.from({ length: 12 }, () => 1_000));
      expect(last).toEqual(first);
    });

    it('preserves exact sum and <= 1 cent spread up to Number.MAX_SAFE_INTEGER', () => {
      const m = getMoney();
      const totalCents = Number.MAX_SAFE_INTEGER;
      const parts = m.splitInstallments(totalCents, 11, 'FIRST');

      expect(parts).toHaveLength(11);
      let bigSum = 0n;
      let minVal = parts[0] ?? 0;
      let maxVal = parts[0] ?? 0;

      for (const part of parts) {
        expect(Number.isSafeInteger(part)).toBe(true);
        expect(part).toBeGreaterThanOrEqual(0);
        bigSum += BigInt(part);
        if (part < minVal) minVal = part;
        if (part > maxVal) maxVal = part;
      }

      expect(bigSum).toBe(BigInt(totalCents));
      expect(maxVal - minVal).toBeLessThanOrEqual(1);
    });

    it('satisfies INV-01, INV-08, INV-09 across a broad matrix of amounts, counts, and strategies', () => {
      const m = getMoney();
      const amounts = [1, 2, 3, 5, 7, 11, 99, 100, 101, 999, 10_000, 123_456, 9_999_999];
      const counts = [1, 2, 3, 4, 5, 6, 7, 11, 12, 13, 17, 19, 24, 36];
      const strategies: readonly RemainderStrategy[] = ['FIRST', 'LAST'];

      for (const totalCents of amounts) {
        for (const count of counts) {
          for (const strategy of strategies) {
            const parts = m.splitInstallments(totalCents, count, strategy);

            // INV-08: Exact length and exact sum
            expect(parts).toHaveLength(count);
            const sum = parts.reduce((acc, value) => acc + value, 0);
            expect(sum).toBe(totalCents);

            // INV-01 & INV-09: Safe non-negative integers and max - min <= 1
            let minVal = Number.POSITIVE_INFINITY;
            let maxVal = Number.NEGATIVE_INFINITY;
            for (let i = 0; i < parts.length; i += 1) {
              const current = parts[i];
              expect(current).toBeDefined();
              if (current === undefined) {
                throw new Error('Unexpected undefined installment part');
              }
              expect(Number.isSafeInteger(current)).toBe(true);
              expect(current).toBeGreaterThanOrEqual(0);
              if (current < minVal) minVal = current;
              if (current > maxVal) maxVal = current;

              if (i > 0) {
                const previous = parts[i - 1];
                if (previous === undefined) {
                  throw new Error('Unexpected undefined previous installment part');
                }
                if (strategy === 'FIRST') {
                  expect(previous).toBeGreaterThanOrEqual(current);
                } else {
                  expect(previous).toBeLessThanOrEqual(current);
                }
              }
            }

            expect(maxVal - minVal).toBeLessThanOrEqual(1);
          }
        }
      }
    });

    it.each([
      ['decimal float', 100.5],
      ['binary float artifact (0.1 + 0.2)', 0.1 + 0.2],
      ['negative float', -10.5],
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
      ['-Infinity', Number.NEGATIVE_INFINITY],
      ['MAX_SAFE_INTEGER + 1', Number.MAX_SAFE_INTEGER + 1],
      ['MIN_SAFE_INTEGER - 1', Number.MIN_SAFE_INTEGER - 1],
    ])(
      'rejects non-safe-integer totalCents (%s) with INVALID_INTEGER_CENTS (INV-01)',
      (_label, invalidTotal) => {
        const m = getMoney();
        expectDomainMathError(
          () => m.splitInstallments(invalidTotal, 3),
          'INVALID_INTEGER_CENTS',
          m.DomainMathError,
        );
      },
    );

    it.each([
      ['zero', 0],
      ['-1 cent', -1],
      ['-10000 cents', -10_000],
      ['MIN_SAFE_INTEGER', Number.MIN_SAFE_INTEGER],
    ])(
      'rejects non-positive totalCents (%s) with INVALID_TOTAL_AMOUNT',
      (_label, invalidTotal) => {
        const m = getMoney();
        expectDomainMathError(
          () => m.splitInstallments(invalidTotal, 3),
          'INVALID_TOTAL_AMOUNT',
          m.DomainMathError,
        );
      },
    );

    it.each([
      ['zero', 0],
      ['negative (-1)', -1],
      ['negative (-12)', -12],
      ['float (1.5)', 1.5],
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
      ['-Infinity', Number.NEGATIVE_INFINITY],
      ['MAX_SAFE_INTEGER + 1', Number.MAX_SAFE_INTEGER + 1],
    ])(
      'rejects invalid installmentCount (%s) with INVALID_INSTALLMENT_COUNT',
      (_label, invalidCount) => {
        const m = getMoney();
        expectDomainMathError(
          () => m.splitInstallments(10_000, invalidCount),
          'INVALID_INSTALLMENT_COUNT',
          m.DomainMathError,
        );
      },
    );
  });

  describe('allocateByBasisPoints — Hamilton Largest Remainder (INV-01, INV-10..INV-13)', () => {
    it('matches all spec worked reference vectors', () => {
      const m = getMoney();

      expect(
        m.allocateByBasisPoints(100, [
          { bucketId: 'a', targetBps: 3_333 },
          { bucketId: 'b', targetBps: 3_333 },
          { bucketId: 'c', targetBps: 3_334 },
        ]),
      ).toEqual([
        { bucketId: 'a', targetBps: 3_333, allocatedCents: 33 },
        { bucketId: 'b', targetBps: 3_333, allocatedCents: 33 },
        { bucketId: 'c', targetBps: 3_334, allocatedCents: 34 },
      ]);

      expect(
        m.allocateByBasisPoints(1, [
          { bucketId: 'a', targetBps: 5_000 },
          { bucketId: 'b', targetBps: 5_000 },
        ]),
      ).toEqual([
        { bucketId: 'a', targetBps: 5_000, allocatedCents: 1 },
        { bucketId: 'b', targetBps: 5_000, allocatedCents: 0 },
      ]);

      expect(
        m.allocateByBasisPoints(1, [
          { bucketId: 'z', targetBps: 0 },
          { bucketId: 'a', targetBps: 5_000 },
          { bucketId: 'b', targetBps: 5_000 },
        ]),
      ).toEqual([
        { bucketId: 'z', targetBps: 0, allocatedCents: 0 },
        { bucketId: 'a', targetBps: 5_000, allocatedCents: 1 },
        { bucketId: 'b', targetBps: 5_000, allocatedCents: 0 },
      ]);

      expect(
        m.allocateByBasisPoints(0, [
          { bucketId: 'a', targetBps: 6_000 },
          { bucketId: 'b', targetBps: 4_000 },
        ]),
      ).toEqual([
        { bucketId: 'a', targetBps: 6_000, allocatedCents: 0 },
        { bucketId: 'b', targetBps: 4_000, allocatedCents: 0 },
      ]);
    });

    it('breaks ties strictly by (1) remFraction DESC, (2) targetBps DESC, (3) original index ASC (INV-13)', () => {
      const m = getMoney();

      // (1) remFraction DESC beats earlier input index:
      // low-rem:  10 * 1100 = 11000 -> floor 1, rem 1000
      // high-rem: 10 * 2900 = 29000 -> floor 2, rem 9000
      // exact:    10 * 6000 = 60000 -> floor 6, rem 0
      expect(
        m.allocateByBasisPoints(10, [
          { bucketId: 'low-rem', targetBps: 1_100 },
          { bucketId: 'high-rem', targetBps: 2_900 },
          { bucketId: 'exact', targetBps: 6_000 },
        ]),
      ).toEqual([
        { bucketId: 'low-rem', targetBps: 1_100, allocatedCents: 1 },
        { bucketId: 'high-rem', targetBps: 2_900, allocatedCents: 3 },
        { bucketId: 'exact', targetBps: 6_000, allocatedCents: 6 },
      ]);

      // (2) Equal remFraction (5000n each), targetBps DESC beats earlier input index:
      // small: 2 * 2500 = 5000  -> floor 0, rem 5000
      // large: 2 * 7500 = 15000 -> floor 1, rem 5000
      expect(
        m.allocateByBasisPoints(2, [
          { bucketId: 'small', targetBps: 2_500 },
          { bucketId: 'large', targetBps: 7_500 },
        ]),
      ).toEqual([
        { bucketId: 'small', targetBps: 2_500, allocatedCents: 0 },
        { bucketId: 'large', targetBps: 7_500, allocatedCents: 2 },
      ]);

      // (3) Equal remFraction AND equal targetBps -> original input index ASC (NOT alphabetical bucketId):
      expect(
        m.allocateByBasisPoints(1, [
          { bucketId: 'z-first-index', targetBps: 5_000 },
          { bucketId: 'a-second-index', targetBps: 5_000 },
        ]),
      ).toEqual([
        { bucketId: 'z-first-index', targetBps: 5_000, allocatedCents: 1 },
        { bucketId: 'a-second-index', targetBps: 5_000, allocatedCents: 0 },
      ]);
    });

    it('preserves original input order and does not mutate the caller buckets array (INV-13)', () => {
      const m = getMoney();
      const input: AllocationBucketInput[] = [
        { bucketId: 'zebra', targetBps: 1_500 },
        { bucketId: 'alpha', targetBps: 5_500 },
        { bucketId: 'middle', targetBps: 3_000 },
      ];
      const snapshot = input.map((b) => ({ ...b }));

      const result = m.allocateByBasisPoints(999, input);

      expect(result.map((r) => r.bucketId)).toEqual(['zebra', 'alpha', 'middle']);
      expect(input).toEqual(snapshot);
    });

    it('never allocates cents to 0-bps buckets regardless of position or amount (INV-12)', () => {
      const m = getMoney();
      const buckets: readonly AllocationBucketInput[] = [
        { bucketId: 'zero-start', targetBps: 0 },
        { bucketId: 'primary', targetBps: 3_333 },
        { bucketId: 'zero-mid', targetBps: 0 },
        { bucketId: 'secondary', targetBps: 3_333 },
        { bucketId: 'tertiary', targetBps: 3_334 },
        { bucketId: 'zero-end', targetBps: 0 },
      ];

      for (const totalCents of [0, 1, 2, 3, 7, 11, 99, 100, 10_000, 999_999]) {
        const result = m.allocateByBasisPoints(totalCents, buckets);
        const sum = result.reduce((acc, item) => acc + item.allocatedCents, 0);
        expect(sum).toBe(totalCents);

        for (const item of result) {
          expect(Number.isSafeInteger(item.allocatedCents)).toBe(true);
          expect(item.allocatedCents).toBeGreaterThanOrEqual(0);
          if (item.targetBps === 0) {
            expect(item.allocatedCents).toBe(0);
          }
        }
      }
    });

    it('uses BigInt arithmetic safely when totalCents * targetBps > Number.MAX_SAFE_INTEGER (INV-11)', () => {
      const m = getMoney();

      // 5_000_000_000_001 * 3_333 = 16_665_000_000_003_333 > Number.MAX_SAFE_INTEGER (9_007_199_254_740_991)
      // Naive JS float multiplication loses precision on the low digits and breaks remainder ordering.
      const overflowExact = m.allocateByBasisPoints(5_000_000_000_001, [
        { bucketId: 'a', targetBps: 3_333 },
        { bucketId: 'b', targetBps: 3_333 },
        { bucketId: 'c', targetBps: 3_334 },
      ]);

      expect(overflowExact).toEqual([
        { bucketId: 'a', targetBps: 3_333, allocatedCents: 1_666_500_000_000 },
        { bucketId: 'b', targetBps: 3_333, allocatedCents: 1_666_500_000_000 },
        { bucketId: 'c', targetBps: 3_334, allocatedCents: 1_667_000_000_001 },
      ]);

      // Max safe integer boundary
      const maxResult = m.allocateByBasisPoints(Number.MAX_SAFE_INTEGER, [
        { bucketId: 'emergency', targetBps: 2_000 },
        { bucketId: 'fixed', targetBps: 3_333 },
        { bucketId: 'variable', targetBps: 4_667 },
      ]);

      let bigSum = 0n;
      for (const item of maxResult) {
        expect(Number.isSafeInteger(item.allocatedCents)).toBe(true);
        expect(item.allocatedCents).toBeGreaterThanOrEqual(0);
        bigSum += BigInt(item.allocatedCents);
      }
      expect(bigSum).toBe(BigInt(Number.MAX_SAFE_INTEGER));
    });

    it('handles single 10_000 bps bucket allocation cleanly', () => {
      const m = getMoney();
      expect(
        m.allocateByBasisPoints(123_456, [{ bucketId: 'all-in', targetBps: 10_000 }]),
      ).toEqual([{ bucketId: 'all-in', targetBps: 10_000, allocatedCents: 123_456 }]);
    });

    it.each([
      ['float', 100.5],
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
      ['-Infinity', Number.NEGATIVE_INFINITY],
      ['MAX_SAFE_INTEGER + 1', Number.MAX_SAFE_INTEGER + 1],
    ])(
      'rejects non-safe-integer totalCents (%s) with INVALID_INTEGER_CENTS (INV-01)',
      (_label, invalidTotal) => {
        const m = getMoney();
        expectDomainMathError(
          () => m.allocateByBasisPoints(invalidTotal, [{ bucketId: 'a', targetBps: 10_000 }]),
          'INVALID_INTEGER_CENTS',
          m.DomainMathError,
        );
      },
    );

    it.each([
      ['-1 cent', -1],
      ['-50000 cents', -50_000],
      ['MIN_SAFE_INTEGER', Number.MIN_SAFE_INTEGER],
    ])(
      'rejects negative totalCents (%s) with INVALID_TOTAL_AMOUNT',
      (_label, negativeTotal) => {
        const m = getMoney();
        expectDomainMathError(
          () => m.allocateByBasisPoints(negativeTotal, [{ bucketId: 'a', targetBps: 10_000 }]),
          'INVALID_TOTAL_AMOUNT',
          m.DomainMathError,
        );
      },
    );

    it('rejects empty buckets with EMPTY_ALLOCATION_BUCKETS', () => {
      const m = getMoney();
      expectDomainMathError(
        () => m.allocateByBasisPoints(10_000, []),
        'EMPTY_ALLOCATION_BUCKETS',
        m.DomainMathError,
      );
    });

    it.each([
      ['empty string', ''],
      ['spaces only', '   '],
      ['tabs/newlines', '\t\n'],
    ])('rejects blank bucketId (%s) with INVALID_BUCKET_ID', (_label, blankId) => {
      const m = getMoney();
      expectDomainMathError(
        () => m.allocateByBasisPoints(10_000, [{ bucketId: blankId, targetBps: 10_000 }]),
        'INVALID_BUCKET_ID',
        m.DomainMathError,
      );
    });

    it('rejects duplicate bucketId with DUPLICATE_BUCKET_ID', () => {
      const m = getMoney();
      expectDomainMathError(
        () =>
          m.allocateByBasisPoints(10_000, [
            { bucketId: 'emergency', targetBps: 5_000 },
            { bucketId: 'emergency', targetBps: 5_000 },
          ]),
        'DUPLICATE_BUCKET_ID',
        m.DomainMathError,
      );
    });

    it.each([
      ['negative bps (isolated)', -1, 5_000],
      ['exceeds 10_000 (isolated)', 10_001, 0],
      ['negative + >10_000 cancelling to 10_000', -1, 10_001],
      ['float bps', 5_000.5, 4_999.5],
      ['NaN bps', Number.NaN, 10_000],
      ['Infinity bps', Number.POSITIVE_INFINITY, 0],
    ])(
      'rejects invalid targetBps (%s) with INVALID_BASIS_POINTS (INV-10)',
      (_label, firstBps, secondBps) => {
        const m = getMoney();
        expectDomainMathError(
          () =>
            m.allocateByBasisPoints(10_000, [
              { bucketId: 'a', targetBps: firstBps },
              { bucketId: 'b', targetBps: secondBps },
            ]),
          'INVALID_BASIS_POINTS',
          m.DomainMathError,
        );
      },
    );

    it.each([
      [
        'sum === 9_999 (under by 1 bps)',
        [
          { bucketId: 'a', targetBps: 3_333 },
          { bucketId: 'b', targetBps: 3_333 },
          { bucketId: 'c', targetBps: 3_333 },
        ],
      ],
      [
        'sum === 10_001 (over by 1 bps)',
        [
          { bucketId: 'a', targetBps: 5_000 },
          { bucketId: 'b', targetBps: 5_001 },
        ],
      ],
      [
        'sum === 0 (all zeros)',
        [
          { bucketId: 'a', targetBps: 0 },
          { bucketId: 'b', targetBps: 0 },
        ],
      ],
      ['sum === 5_000 (single partial bucket)', [{ bucketId: 'a', targetBps: 5_000 }]],
    ])(
      'rejects buckets when SUM(targetBps) !== 10_000 (%s) with BASIS_POINTS_SUM_MISMATCH (INV-10)',
      (_label, buckets) => {
        const m = getMoney();
        expectDomainMathError(
          () => m.allocateByBasisPoints(10_000, buckets),
          'BASIS_POINTS_SUM_MISMATCH',
          m.DomainMathError,
        );
      },
    );
  });

  describe('assertBalancedEntries — Double-Entry Zero-Sum Integrity (INV-01, INV-02, INV-03)', () => {
    it('accepts balanced 2-entry and multi-leg transactions summing to exactly 0', () => {
      const m = getMoney();

      expect(() =>
        m.assertBalancedEntries([
          { accountId: 'acc-expense', amountCents: 35_000 },
          { accountId: 'acc-checking', amountCents: -35_000 },
        ]),
      ).not.toThrow();

      expect(() =>
        m.assertBalancedEntries([
          { accountId: 'acc-checking', amountCents: 500_000 },
          { accountId: 'acc-savings', amountCents: 100_000 },
          { accountId: 'acc-salary', amountCents: -420_000 },
          { accountId: 'acc-bonus', amountCents: -120_000 },
          { accountId: 'acc-tax-refund', amountCents: -60_000 },
        ]),
      ).not.toThrow();

      // Reversal negation pair satisfies double-entry balance and exact per-account cancellation
      const original: readonly LedgerEntryInput[] = [
        { accountId: 'acc-food', amountCents: 12_345 },
        { accountId: 'acc-card', amountCents: -12_345 },
      ];
      const reversal: readonly LedgerEntryInput[] = original.map((entry) => ({
        accountId: entry.accountId,
        amountCents: -entry.amountCents,
      }));
      expect(() => m.assertBalancedEntries(original)).not.toThrow();
      expect(() => m.assertBalancedEntries(reversal)).not.toThrow();
    });

    it('uses BigInt summation internally so large running totals never lose precision (INV-03)', () => {
      const m = getMoney();
      const hugeSafe = 9_007_199_254_740_990; // Safe integer near 2^53 - 1

      // Balanced even though intermediate sum exceeds Number.MAX_SAFE_INTEGER
      expect(() =>
        m.assertBalancedEntries([
          { accountId: 'a', amountCents: hugeSafe },
          { accountId: 'b', amountCents: hugeSafe },
          { accountId: 'c', amountCents: 1 },
          { accountId: 'd', amountCents: -hugeSafe },
          { accountId: 'e', amountCents: -hugeSafe },
          { accountId: 'f', amountCents: -1 },
        ]),
      ).not.toThrow();

      // Unbalanced by +1 cent: naive IEEE-754 number summation swallows the +1 into 2^54 rounding!
      expectDomainMathError(
        () =>
          m.assertBalancedEntries([
            { accountId: 'a', amountCents: hugeSafe },
            { accountId: 'b', amountCents: hugeSafe },
            { accountId: 'c', amountCents: 1 },
            { accountId: 'd', amountCents: -hugeSafe },
            { accountId: 'e', amountCents: -hugeSafe },
          ]),
        'UNBALANCED_LEDGER_ENTRIES',
        m.DomainMathError,
      );
    });

    it('rejects fewer than 2 entries with INSUFFICIENT_LEDGER_ENTRIES (INV-02)', () => {
      const m = getMoney();

      expectDomainMathError(
        () => m.assertBalancedEntries([]),
        'INSUFFICIENT_LEDGER_ENTRIES',
        m.DomainMathError,
      );

      expectDomainMathError(
        () => m.assertBalancedEntries([{ accountId: 'acc-1', amountCents: 1_000 }]),
        'INSUFFICIENT_LEDGER_ENTRIES',
        m.DomainMathError,
      );
    });

    it.each([
      ['float debit', 10.5, -10.5],
      ['binary float sum artifact', 0.1 + 0.2, -(0.1 + 0.2)],
      ['NaN', Number.NaN, -1_000],
      ['Infinity', Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
      ['MAX_SAFE_INTEGER + 1', Number.MAX_SAFE_INTEGER + 1, -(Number.MAX_SAFE_INTEGER + 1)],
    ])(
      'rejects non-safe-integer entry amounts (%s) with INVALID_INTEGER_CENTS (INV-01)',
      (_label, firstAmount, secondAmount) => {
        const m = getMoney();
        expectDomainMathError(
          () =>
            m.assertBalancedEntries([
              { accountId: 'acc-1', amountCents: firstAmount },
              { accountId: 'acc-2', amountCents: secondAmount },
            ]),
          'INVALID_INTEGER_CENTS',
          m.DomainMathError,
        );
      },
    );

    it('rejects any zero-amount entry with ZERO_AMOUNT_ENTRY (INV-02)', () => {
      const m = getMoney();

      expectDomainMathError(
        () =>
          m.assertBalancedEntries([
            { accountId: 'acc-1', amountCents: 1_000 },
            { accountId: 'acc-2', amountCents: 0 },
            { accountId: 'acc-3', amountCents: -1_000 },
          ]),
        'ZERO_AMOUNT_ENTRY',
        m.DomainMathError,
      );

      expectDomainMathError(
        () =>
          m.assertBalancedEntries([
            { accountId: 'acc-1', amountCents: 0 },
            { accountId: 'acc-2', amountCents: 0 },
          ]),
        'ZERO_AMOUNT_ENTRY',
        m.DomainMathError,
      );
    });

    it.each([
      [
        'off by +1 cent',
        [
          { accountId: 'acc-1', amountCents: 10_001 },
          { accountId: 'acc-2', amountCents: -10_000 },
        ],
      ],
      [
        'off by -1 cent',
        [
          { accountId: 'acc-1', amountCents: 9_999 },
          { accountId: 'acc-2', amountCents: -10_000 },
        ],
      ],
      [
        'all positive (missing credit leg)',
        [
          { accountId: 'acc-1', amountCents: 5_000 },
          { accountId: 'acc-2', amountCents: 5_000 },
        ],
      ],
      [
        'all negative (missing debit leg)',
        [
          { accountId: 'acc-1', amountCents: -5_000 },
          { accountId: 'acc-2', amountCents: -5_000 },
        ],
      ],
    ])(
      'rejects unbalanced entries (%s) with UNBALANCED_LEDGER_ENTRIES (INV-03)',
      (_label, entries) => {
        const m = getMoney();
        expectDomainMathError(
          () => m.assertBalancedEntries(entries),
          'UNBALANCED_LEDGER_ENTRIES',
          m.DomainMathError,
        );
      },
    );
  });
});
