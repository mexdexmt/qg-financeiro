import {
  expectDomainMathError,
  expectForecastError,
  loadForecastModule,
  loadMoneyModule,
  type CashflowForecastInput,
  type ForecastCardCommitmentInput,
  type ForecastModule,
  type MoneyModule,
} from '../helpers/domain-loader';

describe('Stage M2 Pure Domain Invariants — MAX_INSTALLMENT_COUNT (INV-201) & Cash-Flow Forecast (INV-207..INV-212)', () => {
  describe('src/domain/money.ts — MAX_INSTALLMENT_COUNT Upper Bound (INV-201, QG-SEC-009)', () => {
    let money: MoneyModule | undefined;

    beforeAll(() => {
      money = loadMoneyModule();
    });

    function getMoney(): MoneyModule {
      return money ?? loadMoneyModule();
    }

    it('exports MAX_INSTALLMENT_COUNT === 120 as a safe integer', () => {
      const m = getMoney();
      expect(m.MAX_INSTALLMENT_COUNT).toBe(120);
      expect(Number.isSafeInteger(m.MAX_INSTALLMENT_COUNT)).toBe(true);
    });

    it('allows installmentCount === 120 with exact cent conservation and <= 1 cent spread', () => {
      const m = getMoney();
      const first = m.splitInstallments(100_000, 120, 'FIRST');
      const last = m.splitInstallments(100_000, 120, 'LAST');

      expect(first).toHaveLength(120);
      expect(last).toHaveLength(120);
      expect(first.reduce((acc, v) => acc + v, 0)).toBe(100_000);
      expect(last.reduce((acc, v) => acc + v, 0)).toBe(100_000);
      expect(Math.max(...first) - Math.min(...first)).toBeLessThanOrEqual(1);
      expect(Math.max(...last) - Math.min(...last)).toBeLessThanOrEqual(1);
    });

    it.each([
      ['121 (one above max)', 121],
      ['240', 240],
      ['10_000 (DoS amplification)', 10_000],
    ])(
      'rejects installmentCount > 120 (%s) with DomainMathError(INVALID_INSTALLMENT_COUNT)',
      (_label, count) => {
        const m = getMoney();
        expectDomainMathError(
          () => m.splitInstallments(100_000, count),
          'INVALID_INSTALLMENT_COUNT',
          m.DomainMathError,
        );
      },
    );
  });

  describe('src/domain/forecast.ts — Pure Cash-Flow Projection Engine (INV-207..INV-212)', () => {
    let forecast: ForecastModule | undefined;

    beforeAll(() => {
      forecast = loadForecastModule();
    });

    function getForecast(): ForecastModule {
      return forecast ?? loadForecastModule();
    }

    it('exports MIN_FORECAST_MONTHS === 1, MAX_FORECAST_MONTHS === 12, and ForecastError class', () => {
      const f = getForecast();
      expect(f.MIN_FORECAST_MONTHS).toBe(1);
      expect(f.MAX_FORECAST_MONTHS).toBe(12);

      const err = new f.ForecastError('INVALID_FORECAST_MONTHS', 'Months must be in 1..12');
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(f.ForecastError);
      expect(err.name).toBe('ForecastError');
      expect(err.code).toBe('INVALID_FORECAST_MONTHS');
      expect(err.message).toBe('Months must be in 1..12');
    });

    it('computes exact cumulative balance, telescope conservation (INV-207), deterministic breakdown sort, and ignores out-of-horizon commitments', () => {
      const f = getForecast();

      const commitments: readonly ForecastCardCommitmentInput[] = [
        // Out-of-horizon commitments MUST be ignored
        {
          cardId: 'card-past',
          cardName: 'Past Card',
          statementId: 'stmt-past',
          statementMonth: '2026-02',
          dueDate: '2026-02-15',
          remainingDueCents: 99_999,
          installmentCount: 1,
        },
        {
          cardId: 'card-future',
          cardName: 'Future Card',
          statementId: 'stmt-future',
          statementMonth: '2026-09',
          dueDate: '2026-09-15',
          remainingDueCents: 88_888,
          installmentCount: 1,
        },
        // Same-month commitments intentionally unsorted to verify dueDate ASC, cardName ASC, cardId ASC
        {
          cardId: 'card-b',
          cardName: 'Beta Card',
          statementId: 'stmt-b-mar',
          statementMonth: '2026-03',
          dueDate: '2026-03-20',
          remainingDueCents: 40_000,
          installmentCount: 2,
        },
        {
          cardId: 'card-a2',
          cardName: 'Alpha Card',
          statementId: 'stmt-a2-mar',
          statementMonth: '2026-03',
          dueDate: '2026-03-10',
          remainingDueCents: 35_000,
          installmentCount: 1,
        },
        {
          cardId: 'card-a1',
          cardName: 'Alpha Card',
          statementId: 'stmt-a1-mar',
          statementMonth: '2026-03',
          dueDate: '2026-03-10',
          remainingDueCents: 25_000,
          installmentCount: 3,
        },
        {
          cardId: 'card-b',
          cardName: 'Beta Card',
          statementId: 'stmt-b-may',
          statementMonth: '2026-05',
          dueDate: '2026-05-20',
          remainingDueCents: 150_000,
          installmentCount: 1,
        },
      ];

      const input: CashflowForecastInput = {
        fromMonth: '2026-03',
        months: 6,
        startingLiquidBalanceCents: 400_000,
        expectedMonthlyIncomeCents: 800_000,
        expectedMonthlyFixedExpensesCents: 500_000,
        cardCommitments: commitments,
      };

      const result = f.computeCashflowForecast(input);

      expect(result.fromMonth).toBe('2026-03');
      expect(result.monthsCount).toBe(6);
      expect(result.startingLiquidBalanceCents).toBe(400_000);
      expect(result.months).toHaveLength(6);
      expect(result.months.map((m) => m.month)).toEqual([
        '2026-03',
        '2026-04',
        '2026-05',
        '2026-06',
        '2026-07',
        '2026-08',
      ]);

      // March breakdown sorted deterministically: dueDate ASC, cardName ASC, cardId ASC
      const march = result.months[0];
      expect(march).toBeDefined();
      expect(march?.cardStatementsDueCents).toBe(100_000);
      expect(march?.netCashflowCents).toBe(200_000);
      expect(march?.projectedEndingBalanceCents).toBe(600_000);
      expect(march?.isDeficit).toBe(false);
      expect(march?.cardBreakdown.map((c) => c.cardId)).toEqual(['card-a1', 'card-a2', 'card-b']);

      // Running telescope invariant (INV-207)
      const totalCardDue = 100_000 + 150_000;
      const expectedFinalEnding =
        input.startingLiquidBalanceCents +
        input.months * (input.expectedMonthlyIncomeCents - input.expectedMonthlyFixedExpensesCents) -
        totalCardDue;

      const lastMonth = result.months[result.months.length - 1];
      expect(result.summary.totalCommittedCardCents).toBe(totalCardDue);
      expect(lastMonth?.projectedEndingBalanceCents).toBe(expectedFinalEnding);
      expect(result.summary.deficitMonthsCount).toBe(0);
      expect(result.summary.firstDeficitMonth).toBeNull();
      expect(result.summary.minProjectedBalanceCents).toBe(600_000);
    });

    it('preserves zero double-counting when a statement is paid in full or partially (INV-208)', () => {
      const f = getForecast();
      const baseInput: CashflowForecastInput = {
        fromMonth: '2026-03',
        months: 6,
        startingLiquidBalanceCents: 500_000,
        expectedMonthlyIncomeCents: 600_000,
        expectedMonthlyFixedExpensesCents: 450_000,
        cardCommitments: [
          {
            cardId: 'card-1',
            cardName: 'Main Card',
            statementId: 'stmt-mar',
            statementMonth: '2026-03',
            dueDate: '2026-03-17',
            remainingDueCents: 100_000,
            installmentCount: 1,
          },
          {
            cardId: 'card-1',
            cardName: 'Main Card',
            statementId: 'stmt-apr',
            statementMonth: '2026-04',
            dueDate: '2026-04-17',
            remainingDueCents: 100_000,
            installmentCount: 1,
          },
        ],
      };

      const beforePayment = f.computeCashflowForecast(baseInput);

      // Partial payment of 40_000 on 2026-03 statement -> starting balance -40_000, remainingDue -40_000
      const afterPartial = f.computeCashflowForecast({
        ...baseInput,
        startingLiquidBalanceCents: 500_000 - 40_000,
        cardCommitments: [
          {
            cardId: 'card-1',
            cardName: 'Main Card',
            statementId: 'stmt-mar',
            statementMonth: '2026-03',
            dueDate: '2026-03-17',
            remainingDueCents: 60_000,
            installmentCount: 1,
          },
          {
            cardId: 'card-1',
            cardName: 'Main Card',
            statementId: 'stmt-apr',
            statementMonth: '2026-04',
            dueDate: '2026-04-17',
            remainingDueCents: 100_000,
            installmentCount: 1,
          },
        ],
      });

      // Full payment of 100_000 on 2026-03 statement -> starting balance -100_000, paid statement omitted
      const afterFull = f.computeCashflowForecast({
        ...baseInput,
        startingLiquidBalanceCents: 500_000 - 100_000,
        cardCommitments: [
          {
            cardId: 'card-1',
            cardName: 'Main Card',
            statementId: 'stmt-apr',
            statementMonth: '2026-04',
            dueDate: '2026-04-17',
            remainingDueCents: 100_000,
            installmentCount: 1,
          },
        ],
      });

      expect(afterPartial.months.map((m) => m.projectedEndingBalanceCents)).toEqual(
        beforePayment.months.map((m) => m.projectedEndingBalanceCents),
      );
      expect(afterFull.months.map((m) => m.projectedEndingBalanceCents)).toEqual(
        beforePayment.months.map((m) => m.projectedEndingBalanceCents),
      );
      expect(afterFull.months[0]?.cardStatementsDueCents).toBe(0);
    });

    it('detects deficits accurately across multi-dip recovery, overdrawn start, and exact-zero non-deficit with +0 normalization (INV-209)', () => {
      const f = getForecast();

      // Multi-dip deficit: month 1 = +50k, month 2 = -50k (deficit #1), month 3 = +20k (recovered),
      // month 4 = -120k (deficit #2, minimum), month 5 = 0 (NOT deficit, normalized +0)
      const multiDip = f.computeCashflowForecast({
        fromMonth: '2026-03',
        months: 5,
        startingLiquidBalanceCents: 0,
        expectedMonthlyIncomeCents: 200_000,
        expectedMonthlyFixedExpensesCents: 150_000, // +50_000 baseline/month
        cardCommitments: [
          {
            cardId: 'c1',
            cardName: 'Card',
            statementId: 's-apr',
            statementMonth: '2026-04',
            dueDate: '2026-04-10',
            remainingDueCents: 150_000, // 50k + 50k - 150k = -50k
            installmentCount: 1,
          },
          {
            cardId: 'c1',
            cardName: 'Card',
            statementId: 's-jun',
            statementMonth: '2026-06',
            dueDate: '2026-06-10',
            remainingDueCents: 170_000, // 0 + 50k - 170k = -120k
            installmentCount: 1,
          },
        ],
      });

      // Wait: trace month 3 (2026-05): -50k + 50k = 0 (exact zero -> NOT deficit, +0 normalized!)
      // month 4 (2026-06): 0 + 50k - 170k = -120k (deficit #2)
      // month 5 (2026-07): -120k + 50k = -70k (deficit #3)
      expect(multiDip.months.map((m) => m.projectedEndingBalanceCents)).toEqual([
        50_000,
        -50_000,
        0,
        -120_000,
        -70_000,
      ]);
      expect(multiDip.months.map((m) => m.isDeficit)).toEqual([false, true, false, true, true]);
      expect(Object.is(multiDip.months[2]?.projectedEndingBalanceCents, 0)).toBe(true);
      expect(multiDip.summary).toEqual({
        totalCommittedCardCents: 320_000,
        minProjectedBalanceCents: -120_000,
        deficitMonthsCount: 3,
        firstDeficitMonth: '2026-04',
      });

      // All-zero baseline normalizes every zero output to positive +0 (never -0)
      const zeroRun = f.computeCashflowForecast({
        fromMonth: '2026-03',
        months: 1,
        startingLiquidBalanceCents: 0,
        expectedMonthlyIncomeCents: 0,
        expectedMonthlyFixedExpensesCents: 0,
        cardCommitments: [],
      });
      const onlyMonth = zeroRun.months[0];
      expect(onlyMonth).toBeDefined();
      expect(Object.is(onlyMonth?.netCashflowCents, 0)).toBe(true);
      expect(Object.is(onlyMonth?.projectedEndingBalanceCents, 0)).toBe(true);
      expect(Object.is(zeroRun.summary.minProjectedBalanceCents, 0)).toBe(true);
      expect(Object.is(zeroRun.summary.totalCommittedCardCents, 0)).toBe(true);
      expect(onlyMonth?.isDeficit).toBe(false);
    });

    it('advances strictly +1 calendar month across Dec -> Jan year rollover for 1..12 month horizons (INV-212)', () => {
      const f = getForecast();
      const result = f.computeCashflowForecast({
        fromMonth: '2026-08',
        months: 12,
        startingLiquidBalanceCents: 100_000,
        expectedMonthlyIncomeCents: 300_000,
        expectedMonthlyFixedExpensesCents: 200_000,
        cardCommitments: [],
      });

      expect(result.monthsCount).toBe(12);
      expect(result.months.map((m) => m.month)).toEqual([
        '2026-08',
        '2026-09',
        '2026-10',
        '2026-11',
        '2026-12',
        '2027-01',
        '2027-02',
        '2027-03',
        '2027-04',
        '2027-05',
        '2027-06',
        '2027-07',
      ]);
      expect(result.months[11]?.projectedEndingBalanceCents).toBe(1_300_000);
    });

    it.each([
      ['empty string', ''],
      ['month 00', '2026-00'],
      ['month 13', '2026-13'],
      ['unpadded month', '2026-3'],
      ['full ISO date instead of YYYY-MM', '2026-03-01'],
      ['before 1970-01', '1969-12'],
      ['after 2100-12', '2101-01'],
    ])('rejects invalid fromMonth (%s) with ForecastError(INVALID_YEAR_MONTH)', (_label, badMonth) => {
      const f = getForecast();
      expectForecastError(
        () =>
          f.computeCashflowForecast({
            fromMonth: badMonth,
            months: 6,
            startingLiquidBalanceCents: 0,
            expectedMonthlyIncomeCents: 0,
            expectedMonthlyFixedExpensesCents: 0,
            cardCommitments: [],
          }),
        'INVALID_YEAR_MONTH',
        f.ForecastError,
      );
    });

    it.each([
      ['0 months', 0],
      ['negative months', -3],
      ['13 months', 13],
      ['float months', 6.5],
      ['NaN months', Number.NaN],
      ['Infinity months', Number.POSITIVE_INFINITY],
    ])(
      'rejects out-of-range months (%s) with ForecastError(INVALID_FORECAST_MONTHS)',
      (_label, badMonths) => {
        const f = getForecast();
        expectForecastError(
          () =>
            f.computeCashflowForecast({
              fromMonth: '2026-03',
              months: badMonths,
              startingLiquidBalanceCents: 0,
              expectedMonthlyIncomeCents: 0,
              expectedMonthlyFixedExpensesCents: 0,
              cardCommitments: [],
            }),
          'INVALID_FORECAST_MONTHS',
          f.ForecastError,
        );
      },
    );

    it('rejects non-integer cents, negative recurring amounts, and non-positive card commitments', () => {
      const f = getForecast();
      const base: CashflowForecastInput = {
        fromMonth: '2026-03',
        months: 6,
        startingLiquidBalanceCents: 100_000,
        expectedMonthlyIncomeCents: 500_000,
        expectedMonthlyFixedExpensesCents: 300_000,
        cardCommitments: [],
      };

      expectForecastError(
        () => f.computeCashflowForecast({ ...base, startingLiquidBalanceCents: 10.5 }),
        'INVALID_INTEGER_CENTS',
        f.ForecastError,
      );
      expectForecastError(
        () => f.computeCashflowForecast({ ...base, expectedMonthlyIncomeCents: Number.NaN }),
        'INVALID_INTEGER_CENTS',
        f.ForecastError,
      );
      expectForecastError(
        () =>
          f.computeCashflowForecast({
            ...base,
            expectedMonthlyFixedExpensesCents: Number.MAX_SAFE_INTEGER + 1,
          }),
        'INVALID_INTEGER_CENTS',
        f.ForecastError,
      );

      expectForecastError(
        () => f.computeCashflowForecast({ ...base, expectedMonthlyIncomeCents: -1 }),
        'NEGATIVE_RECURRING_AMOUNT',
        f.ForecastError,
      );
      expectForecastError(
        () => f.computeCashflowForecast({ ...base, expectedMonthlyFixedExpensesCents: -500 }),
        'NEGATIVE_RECURRING_AMOUNT',
        f.ForecastError,
      );

      expectForecastError(
        () =>
          f.computeCashflowForecast({
            ...base,
            cardCommitments: [
              {
                cardId: 'c1',
                cardName: 'Card',
                statementId: 's1',
                statementMonth: '2026-03',
                dueDate: '2026-03-17',
                remainingDueCents: 0,
                installmentCount: 1,
              },
            ],
          }),
        'INVALID_COMMITMENT_AMOUNT',
        f.ForecastError,
      );
      expectForecastError(
        () =>
          f.computeCashflowForecast({
            ...base,
            cardCommitments: [
              {
                cardId: 'c1',
                cardName: 'Card',
                statementId: 's1',
                statementMonth: '2026-03',
                dueDate: '2026-03-17',
                remainingDueCents: -100,
                installmentCount: 1,
              },
            ],
          }),
        'INVALID_COMMITMENT_AMOUNT',
        f.ForecastError,
      );
    });
  });
});
