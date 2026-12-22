import {
  expectBillingCycleError,
  expectDomainMathError,
  loadBillingCycleModule,
  loadMoneyModule,
  type BillingCycleConfig,
  type BillingCycleModule,
  type IsoDateString,
} from '../helpers/domain-loader';

function isGregorianLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInGregorianMonth(year: number, month: number): number {
  const days = [0, 31, isGregorianLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return days[month] ?? 0;
}

function buildFullYearIsoDates(year: number): IsoDateString[] {
  const dates: IsoDateString[] = [];
  for (let month = 1; month <= 12; month += 1) {
    const dim = daysInGregorianMonth(year, month);
    const mm = String(month).padStart(2, '0');
    for (let day = 1; day <= dim; day += 1) {
      const dd = String(day).padStart(2, '0');
      dates.push(`${year}-${mm}-${dd}`);
    }
  }
  return dates;
}

function nextYearMonth(yearMonth: string): string {
  const [rawYear, rawMonth] = yearMonth.split('-');
  const year = Number(rawYear);
  const month = Number(rawMonth);
  if (month === 12) {
    return `${String(year + 1).padStart(4, '0')}-01`;
  }
  return `${String(year).padStart(4, '0')}-${String(month + 1).padStart(2, '0')}`;
}

describe('src/domain/billing-cycle.ts — Credit Card Billing Cycle & Installment Schedule Invariants (INV-14..INV-16)', () => {
  let billingCycle: BillingCycleModule | undefined;

  beforeAll(() => {
    billingCycle = loadBillingCycleModule();
  });

  function getBillingCycle(): BillingCycleModule {
    if (!billingCycle) {
      return loadBillingCycleModule();
    }
    return billingCycle;
  }

  describe('BillingCycleError', () => {
    it('constructs BillingCycleError extending Error with name, code, and message', () => {
      const bc = getBillingCycle();
      const err = new bc.BillingCycleError('INVALID_CALENDAR_DATE', 'Date does not exist');

      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(bc.BillingCycleError);
      expect(err.name).toBe('BillingCycleError');
      expect(err.code).toBe('INVALID_CALENDAR_DATE');
      expect(err.message).toBe('Date does not exist');
    });
  });

  describe('resolveBillingCycle — Closing-Day Cutoff, Rollover & Clamping', () => {
    it('resolves purchase strictly BEFORE, ON ("melhor dia"), and AFTER closingDate', () => {
      const bc = getBillingCycle();
      const config: BillingCycleConfig = { closingDay: 10, dueDay: 17 };

      // Strictly before closing day -> current month cycle
      expect(bc.resolveBillingCycle('2026-03-09', config)).toEqual({
        statementMonth: '2026-03',
        periodStartDate: '2026-02-10',
        closingDate: '2026-03-10',
        dueDate: '2026-03-17',
      });

      // Exactly ON closing day ("melhor dia de compra") -> next month cycle
      expect(bc.resolveBillingCycle('2026-03-10', config)).toEqual({
        statementMonth: '2026-04',
        periodStartDate: '2026-03-10',
        closingDate: '2026-04-10',
        dueDate: '2026-04-17',
      });

      // Strictly after closing day -> next month cycle
      expect(bc.resolveBillingCycle('2026-03-11', config)).toEqual({
        statementMonth: '2026-04',
        periodStartDate: '2026-03-10',
        closingDate: '2026-04-10',
        dueDate: '2026-04-17',
      });
    });

    it('rolls dueDate to the next month when dueDay <= closingDay (including dueDay === closingDay)', () => {
      const bc = getBillingCycle();

      // dueDay < closingDay
      expect(bc.resolveBillingCycle('2026-03-10', { closingDay: 25, dueDay: 5 })).toEqual({
        statementMonth: '2026-04',
        periodStartDate: '2026-02-25',
        closingDate: '2026-03-25',
        dueDate: '2026-04-05',
      });

      // Boundary: dueDay === closingDay MUST also roll dueDate to closingMonth + 1
      expect(bc.resolveBillingCycle('2026-03-05', { closingDay: 10, dueDay: 10 })).toEqual({
        statementMonth: '2026-04',
        periodStartDate: '2026-02-10',
        closingDate: '2026-03-10',
        dueDate: '2026-04-10',
      });

      expect(bc.resolveBillingCycle('2026-03-10', { closingDay: 10, dueDay: 10 })).toEqual({
        statementMonth: '2026-05',
        periodStartDate: '2026-03-10',
        closingDate: '2026-04-10',
        dueDate: '2026-05-10',
      });
    });

    it('handles year-end (Dec -> Jan/Feb) and year-start (Jan -> previous Dec periodStartDate) rollovers', () => {
      const bc = getBillingCycle();

      // Purchase after Dec closing with next-month dueDate -> closing in Jan, due in Feb of next year
      expect(bc.resolveBillingCycle('2026-12-26', { closingDay: 25, dueDay: 5 })).toEqual({
        statementMonth: '2027-02',
        periodStartDate: '2026-12-25',
        closingDate: '2027-01-25',
        dueDate: '2027-02-05',
      });

      // Purchase before Dec closing with next-month dueDate -> closing in Dec, due in Jan of next year
      expect(bc.resolveBillingCycle('2026-12-10', { closingDay: 25, dueDay: 5 })).toEqual({
        statementMonth: '2027-01',
        periodStartDate: '2026-11-25',
        closingDate: '2026-12-25',
        dueDate: '2027-01-05',
      });

      // Purchase in early Jan -> periodStartDate falls in previous year December
      expect(bc.resolveBillingCycle('2026-01-05', { closingDay: 15, dueDay: 22 })).toEqual({
        statementMonth: '2026-01',
        periodStartDate: '2025-12-15',
        closingDate: '2026-01-15',
        dueDate: '2026-01-22',
      });
    });

    it('clamps closingDay=31 accurately on non-leap Feb 28 and leap-year Feb 29 (including century rules)', () => {
      const bc = getBillingCycle();
      const config: BillingCycleConfig = { closingDay: 31, dueDay: 10 };

      // Non-leap 2026: clamped closing date is 2026-02-28
      expect(bc.resolveBillingCycle('2026-02-27', config)).toEqual({
        statementMonth: '2026-03',
        periodStartDate: '2026-01-31',
        closingDate: '2026-02-28',
        dueDate: '2026-03-10',
      });
      expect(bc.resolveBillingCycle('2026-02-28', config)).toEqual({
        statementMonth: '2026-04',
        periodStartDate: '2026-02-28',
        closingDate: '2026-03-31',
        dueDate: '2026-04-10',
      });

      // Leap 2028: clamped closing date is 2028-02-29
      expect(bc.resolveBillingCycle('2028-02-28', config)).toEqual({
        statementMonth: '2028-03',
        periodStartDate: '2028-01-31',
        closingDate: '2028-02-29',
        dueDate: '2028-03-10',
      });
      expect(bc.resolveBillingCycle('2028-02-29', config)).toEqual({
        statementMonth: '2028-04',
        periodStartDate: '2028-02-29',
        closingDate: '2028-03-31',
        dueDate: '2028-04-10',
      });

      // Gregorian century rule: 2100 is NOT a leap year; 2000 IS a leap year
      expect(bc.resolveBillingCycle('2100-02-28', config)).toEqual({
        statementMonth: '2100-04',
        periodStartDate: '2100-02-28',
        closingDate: '2100-03-31',
        dueDate: '2100-04-10',
      });
      expect(bc.resolveBillingCycle('2000-02-28', config)).toEqual({
        statementMonth: '2000-03',
        periodStartDate: '2000-01-31',
        closingDate: '2000-02-29',
        dueDate: '2000-03-10',
      });
    });

    it('clamps closingDay=31 and dueDay=31 on 30-day months (Apr/Jun/Sep/Nov) and Feb', () => {
      const bc = getBillingCycle();

      // 30-day month closing cutoff (April)
      expect(bc.resolveBillingCycle('2026-04-29', { closingDay: 31, dueDay: 10 })).toEqual({
        statementMonth: '2026-05',
        periodStartDate: '2026-03-31',
        closingDate: '2026-04-30',
        dueDate: '2026-05-10',
      });
      expect(bc.resolveBillingCycle('2026-04-30', { closingDay: 31, dueDay: 10 })).toEqual({
        statementMonth: '2026-06',
        periodStartDate: '2026-04-30',
        closingDate: '2026-05-31',
        dueDate: '2026-06-10',
      });

      // Same-month dueDay=31 clamped in Feb (non-leap & leap) and April
      expect(bc.resolveBillingCycle('2026-02-10', { closingDay: 20, dueDay: 31 })).toEqual({
        statementMonth: '2026-02',
        periodStartDate: '2026-01-20',
        closingDate: '2026-02-20',
        dueDate: '2026-02-28',
      });
      expect(bc.resolveBillingCycle('2028-02-10', { closingDay: 20, dueDay: 31 })).toEqual({
        statementMonth: '2028-02',
        periodStartDate: '2028-01-20',
        closingDate: '2028-02-20',
        dueDate: '2028-02-29',
      });
      expect(bc.resolveBillingCycle('2026-04-10', { closingDay: 20, dueDay: 31 })).toEqual({
        statementMonth: '2026-04',
        periodStartDate: '2026-03-20',
        closingDate: '2026-04-20',
        dueDate: '2026-04-30',
      });

      // closingDay=30, dueDay=31 in non-leap Feb both clamp to Feb 28 (dueDate >= closingDate holds)
      expect(bc.resolveBillingCycle('2026-02-15', { closingDay: 30, dueDay: 31 })).toEqual({
        statementMonth: '2026-02',
        periodStartDate: '2026-01-30',
        closingDate: '2026-02-28',
        dueDate: '2026-02-28',
      });
    });

    it('partitions every calendar day of full non-leap (2026) and leap (2028) years with zero gaps or overlaps (INV-14, INV-15)', () => {
      const bc = getBillingCycle();
      const configs: readonly BillingCycleConfig[] = [
        { closingDay: 1, dueDay: 1 },
        { closingDay: 1, dueDay: 10 },
        { closingDay: 10, dueDay: 10 },
        { closingDay: 15, dueDay: 5 },
        { closingDay: 28, dueDay: 31 },
        { closingDay: 30, dueDay: 31 },
        { closingDay: 31, dueDay: 10 },
        { closingDay: 31, dueDay: 31 },
      ];

      for (const year of [2026, 2028]) {
        const allDays = buildFullYearIsoDates(year);

        for (const config of configs) {
          let prevCycle = bc.resolveBillingCycle(allDays[0] ?? `${year}-01-01`, config);

          for (let i = 0; i < allDays.length; i += 1) {
            const currentDate = allDays[i];
            if (currentDate === undefined) {
              throw new Error('Unexpected undefined calendar date');
            }
            const cycle = bc.resolveBillingCycle(currentDate, config);

            // INV-14: half-open containment [periodStartDate, closingDate)
            expect(cycle.periodStartDate <= currentDate).toBe(true);
            expect(currentDate < cycle.closingDate).toBe(true);

            // INV-15: dueDate >= closingDate and statementMonth === dueDate.slice(0, 7)
            expect(cycle.dueDate >= cycle.closingDate).toBe(true);
            expect(cycle.statementMonth).toBe(cycle.dueDate.slice(0, 7));

            if (i > 0) {
              const sameCycle =
                cycle.statementMonth === prevCycle.statementMonth &&
                cycle.periodStartDate === prevCycle.periodStartDate &&
                cycle.closingDate === prevCycle.closingDate &&
                cycle.dueDate === prevCycle.dueDate;

              if (!sameCycle) {
                // Exact boundary transition with zero gap and zero overlap
                expect(prevCycle.closingDate).toBe(cycle.periodStartDate);
                expect(currentDate).toBe(prevCycle.closingDate);
              }
            }

            prevCycle = cycle;
          }
        }
      }
    });
  });

  describe('generateInstallmentSchedule — Snap-Back & Schedule Conservation (INV-15, INV-16)', () => {
    it('matches the spec 3x worked reference vector across Jan -> Feb (clamped) -> Mar (snap-back)', () => {
      const bc = getBillingCycle();

      expect(
        bc.generateInstallmentSchedule({
          purchaseDate: '2026-01-15',
          totalCents: 10_000,
          installmentCount: 3,
          billingCycle: { closingDay: 31, dueDay: 10 },
        }),
      ).toEqual([
        {
          installmentNumber: 1,
          installmentCount: 3,
          amountCents: 3_334,
          statementMonth: '2026-02',
          closingDate: '2026-01-31',
          dueDate: '2026-02-10',
        },
        {
          installmentNumber: 2,
          installmentCount: 3,
          amountCents: 3_333,
          statementMonth: '2026-03',
          closingDate: '2026-02-28',
          dueDate: '2026-03-10',
        },
        {
          installmentNumber: 3,
          installmentCount: 3,
          amountCents: 3_333,
          statementMonth: '2026-04',
          closingDate: '2026-03-31',
          dueDate: '2026-04-10',
        },
      ]);
    });

    it('snaps BOTH closingDay=31 and dueDay=31 back after Feb (28/29) and 30-day months (INV-15)', () => {
      const bc = getBillingCycle();

      // Non-leap 2026: closingDay=31, dueDay=31 (dueDay <= closingDay -> due month is closingMonth + 1)
      const nonLeapSchedule = bc.generateInstallmentSchedule({
        purchaseDate: '2026-01-10',
        totalCents: 10_000,
        installmentCount: 6,
        billingCycle: { closingDay: 31, dueDay: 31 },
      });

      expect(nonLeapSchedule).toEqual([
        {
          installmentNumber: 1,
          installmentCount: 6,
          amountCents: 1_667,
          statementMonth: '2026-02',
          closingDate: '2026-01-31',
          dueDate: '2026-02-28',
        },
        {
          installmentNumber: 2,
          installmentCount: 6,
          amountCents: 1_667,
          statementMonth: '2026-03',
          closingDate: '2026-02-28',
          dueDate: '2026-03-31',
        },
        {
          installmentNumber: 3,
          installmentCount: 6,
          amountCents: 1_667,
          statementMonth: '2026-04',
          closingDate: '2026-03-31',
          dueDate: '2026-04-30',
        },
        {
          installmentNumber: 4,
          installmentCount: 6,
          amountCents: 1_667,
          statementMonth: '2026-05',
          closingDate: '2026-04-30',
          dueDate: '2026-05-31',
        },
        {
          installmentNumber: 5,
          installmentCount: 6,
          amountCents: 1_666,
          statementMonth: '2026-06',
          closingDate: '2026-05-31',
          dueDate: '2026-06-30',
        },
        {
          installmentNumber: 6,
          installmentCount: 6,
          amountCents: 1_666,
          statementMonth: '2026-07',
          closingDate: '2026-06-30',
          dueDate: '2026-07-31',
        },
      ]);

      // Leap 2028: clamps to Feb 29 and snaps back to Mar 31
      const leapSchedule = bc.generateInstallmentSchedule({
        purchaseDate: '2028-01-10',
        totalCents: 4_000,
        installmentCount: 4,
        billingCycle: { closingDay: 31, dueDay: 31 },
      });

      expect(leapSchedule.map((item) => ({ close: item.closingDate, due: item.dueDate }))).toEqual([
        { close: '2028-01-31', due: '2028-02-29' },
        { close: '2028-02-29', due: '2028-03-31' },
        { close: '2028-03-31', due: '2028-04-30' },
        { close: '2028-04-30', due: '2028-05-31' },
      ]);
    });

    it('propagates remainderStrategy="LAST" and starts on next cycle when purchaseDate === closingDate', () => {
      const bc = getBillingCycle();

      expect(
        bc.generateInstallmentSchedule({
          purchaseDate: '2026-03-10',
          totalCents: 10_000,
          installmentCount: 3,
          billingCycle: { closingDay: 10, dueDay: 17 },
          remainderStrategy: 'LAST',
        }),
      ).toEqual([
        {
          installmentNumber: 1,
          installmentCount: 3,
          amountCents: 3_333,
          statementMonth: '2026-04',
          closingDate: '2026-04-10',
          dueDate: '2026-04-17',
        },
        {
          installmentNumber: 2,
          installmentCount: 3,
          amountCents: 3_333,
          statementMonth: '2026-05',
          closingDate: '2026-05-10',
          dueDate: '2026-05-17',
        },
        {
          installmentNumber: 3,
          installmentCount: 3,
          amountCents: 3_334,
          statementMonth: '2026-06',
          closingDate: '2026-06-10',
          dueDate: '2026-06-17',
        },
      ]);
    });

    it('conserves exact sum and strictly advances statementMonth by +1 month across multi-year 24x and prime schedules (INV-15, INV-16)', () => {
      const bc = getBillingCycle();

      for (const count of [3, 7, 11, 24]) {
        const totalCents = 100_000;
        const schedule = bc.generateInstallmentSchedule({
          purchaseDate: '2027-06-25',
          totalCents,
          installmentCount: count,
          billingCycle: { closingDay: 25, dueDay: 5 },
        });

        expect(schedule).toHaveLength(count);

        const totalScheduled = schedule.reduce((acc, item) => acc + item.amountCents, 0);
        expect(totalScheduled).toBe(totalCents);

        for (let i = 0; i < schedule.length; i += 1) {
          const item = schedule[i];
          if (item === undefined) {
            throw new Error('Unexpected undefined scheduled installment');
          }

          expect(item.installmentNumber).toBe(i + 1);
          expect(item.installmentCount).toBe(count);
          expect(Number.isSafeInteger(item.amountCents)).toBe(true);
          expect(item.dueDate >= item.closingDate).toBe(true);
          expect(item.statementMonth).toBe(item.dueDate.slice(0, 7));

          if (i > 0) {
            const prev = schedule[i - 1];
            if (prev === undefined) {
              throw new Error('Unexpected undefined previous installment');
            }
            expect(item.statementMonth).toBe(nextYearMonth(prev.statementMonth));
          }
        }
      }
    });
  });

  describe('Validation & Error Contracts', () => {
    it.each([
      ['empty string', ''],
      ['slashes instead of hyphens', '2026/03/15'],
      ['unpadded month/day', '2026-3-5'],
      ['DD-MM-YYYY format', '15-03-2026'],
      ['full ISO timestamp', '2026-03-15T00:00:00.000Z'],
      ['leading whitespace', ' 2026-03-15'],
      ['trailing whitespace', '2026-03-15 '],
      ['non-numeric characters', 'abcd-ef-gh'],
    ])(
      'rejects malformed purchaseDate (%s) with INVALID_DATE_FORMAT',
      (_label, invalidDate) => {
        const bc = getBillingCycle();
        expectBillingCycleError(
          () => bc.resolveBillingCycle(invalidDate, { closingDay: 10, dueDay: 17 }),
          'INVALID_DATE_FORMAT',
          bc.BillingCycleError,
        );
      },
    );

    it.each([
      ['non-leap Feb 29 (2026)', '2026-02-29'],
      ['century non-leap Feb 29 (2100)', '2100-02-29'],
      ['Feb 30', '2026-02-30'],
      ['April 31', '2026-04-31'],
      ['June 31', '2026-06-31'],
      ['September 31', '2026-09-31'],
      ['November 31', '2026-11-31'],
      ['month 00', '2026-00-10'],
      ['month 13', '2026-13-01'],
      ['day 00', '2026-01-00'],
      ['day 32', '2026-01-32'],
    ])(
      'rejects impossible Gregorian calendar date (%s) with INVALID_CALENDAR_DATE',
      (_label, impossibleDate) => {
        const bc = getBillingCycle();
        expectBillingCycleError(
          () => bc.resolveBillingCycle(impossibleDate, { closingDay: 10, dueDay: 17 }),
          'INVALID_CALENDAR_DATE',
          bc.BillingCycleError,
        );
      },
    );

    it.each([
      ['0', 0],
      ['-1', -1],
      ['32', 32],
      ['float 10.5', 10.5],
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
    ])(
      'rejects invalid closingDay (%s) with INVALID_CLOSING_DAY',
      (_label, invalidClosingDay) => {
        const bc = getBillingCycle();
        expectBillingCycleError(
          () => bc.resolveBillingCycle('2026-03-15', { closingDay: invalidClosingDay, dueDay: 17 }),
          'INVALID_CLOSING_DAY',
          bc.BillingCycleError,
        );
      },
    );

    it.each([
      ['0', 0],
      ['-5', -5],
      ['32', 32],
      ['float 17.5', 17.5],
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
    ])('rejects invalid dueDay (%s) with INVALID_DUE_DAY', (_label, invalidDueDay) => {
      const bc = getBillingCycle();
      expectBillingCycleError(
        () => bc.resolveBillingCycle('2026-03-15', { closingDay: 10, dueDay: invalidDueDay }),
        'INVALID_DUE_DAY',
        bc.BillingCycleError,
      );
    });

    it('propagates BillingCycleError and DomainMathError cleanly from generateInstallmentSchedule', () => {
      const bc = getBillingCycle();
      const { DomainMathError } = loadMoneyModule();

      expectBillingCycleError(
        () =>
          bc.generateInstallmentSchedule({
            purchaseDate: '2026-02-29',
            totalCents: 10_000,
            installmentCount: 3,
            billingCycle: { closingDay: 10, dueDay: 17 },
          }),
        'INVALID_CALENDAR_DATE',
        bc.BillingCycleError,
      );

      expectDomainMathError(
        () =>
          bc.generateInstallmentSchedule({
            purchaseDate: '2026-03-10',
            totalCents: 100.5,
            installmentCount: 3,
            billingCycle: { closingDay: 10, dueDay: 17 },
          }),
        'INVALID_INTEGER_CENTS',
        DomainMathError,
      );

      expectDomainMathError(
        () =>
          bc.generateInstallmentSchedule({
            purchaseDate: '2026-03-10',
            totalCents: -500,
            installmentCount: 3,
            billingCycle: { closingDay: 10, dueDay: 17 },
          }),
        'INVALID_TOTAL_AMOUNT',
        DomainMathError,
      );

      expectDomainMathError(
        () =>
          bc.generateInstallmentSchedule({
            purchaseDate: '2026-03-10',
            totalCents: 10_000,
            installmentCount: 0,
            billingCycle: { closingDay: 10, dueDay: 17 },
          }),
        'INVALID_INSTALLMENT_COUNT',
        DomainMathError,
      );
    });
  });
});
