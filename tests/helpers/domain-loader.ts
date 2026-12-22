import fs from 'node:fs';
import path from 'node:path';

// ============================================================================
// Pure Domain Contract Types (mirrors docs/specs/01-foundation-and-ledger-spec.md)
// ============================================================================

export type Cents = number;
export type BasisPoints = number;
export type CurrencyCode = 'BRL' | 'USD' | 'EUR' | (string & {});
export type RemainderStrategy = 'FIRST' | 'LAST';

export interface LedgerEntryInput {
  accountId: string;
  amountCents: Cents;
}

export interface AllocationBucketInput {
  bucketId: string;
  targetBps: BasisPoints;
}

export interface AllocationBucketResult {
  bucketId: string;
  targetBps: BasisPoints;
  allocatedCents: Cents;
}

export type DomainMathErrorCode =
  | 'INVALID_INTEGER_CENTS'
  | 'INVALID_TOTAL_AMOUNT'
  | 'INVALID_INSTALLMENT_COUNT'
  | 'INVALID_BASIS_POINTS'
  | 'BASIS_POINTS_SUM_MISMATCH'
  | 'EMPTY_ALLOCATION_BUCKETS'
  | 'DUPLICATE_BUCKET_ID'
  | 'INVALID_BUCKET_ID'
  | 'INSUFFICIENT_LEDGER_ENTRIES'
  | 'ZERO_AMOUNT_ENTRY'
  | 'UNBALANCED_LEDGER_ENTRIES';

export interface DomainMathErrorInstance extends Error {
  readonly code: DomainMathErrorCode;
}

export interface DomainMathErrorConstructor {
  new (code: DomainMathErrorCode, message: string): DomainMathErrorInstance;
  readonly prototype: DomainMathErrorInstance;
}

export interface MoneyModule {
  readonly BASIS_POINTS_TOTAL: 10_000;
  readonly DomainMathError: DomainMathErrorConstructor;
  splitInstallments(
    totalCents: Cents,
    installmentCount: number,
    strategy?: RemainderStrategy,
  ): Cents[];
  allocateByBasisPoints(
    totalCents: Cents,
    buckets: readonly AllocationBucketInput[],
  ): AllocationBucketResult[];
  assertBalancedEntries(entries: readonly LedgerEntryInput[]): void;
}

export type IsoDateString = string;
export type BillingYearMonth = string;

export interface BillingCycleConfig {
  closingDay: number;
  dueDay: number;
}

export interface ResolvedBillingCycle {
  statementMonth: BillingYearMonth;
  periodStartDate: IsoDateString;
  closingDate: IsoDateString;
  dueDate: IsoDateString;
}

export interface InstallmentScheduleInput {
  purchaseDate: IsoDateString;
  totalCents: Cents;
  installmentCount: number;
  billingCycle: BillingCycleConfig;
  remainderStrategy?: RemainderStrategy;
}

export interface ScheduledInstallmentItem {
  installmentNumber: number;
  installmentCount: number;
  amountCents: Cents;
  statementMonth: BillingYearMonth;
  closingDate: IsoDateString;
  dueDate: IsoDateString;
}

export type BillingCycleErrorCode =
  | 'INVALID_DATE_FORMAT'
  | 'INVALID_CALENDAR_DATE'
  | 'INVALID_CLOSING_DAY'
  | 'INVALID_DUE_DAY';

export interface BillingCycleErrorInstance extends Error {
  readonly code: BillingCycleErrorCode;
}

export interface BillingCycleErrorConstructor {
  new (code: BillingCycleErrorCode, message: string): BillingCycleErrorInstance;
  readonly prototype: BillingCycleErrorInstance;
}

export interface BillingCycleModule {
  readonly BillingCycleError: BillingCycleErrorConstructor;
  resolveBillingCycle(
    purchaseDate: IsoDateString,
    config: BillingCycleConfig,
  ): ResolvedBillingCycle;
  generateInstallmentSchedule(
    input: InstallmentScheduleInput,
  ): ScheduledInstallmentItem[];
}

// ============================================================================
// Typed Runtime Domain Loader (TDD Red-Phase safe for `tsc --noEmit`)
// ============================================================================

const SPEC_REFERENCE = 'docs/specs/01-foundation-and-ledger-spec.md';
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function loadDomainExports(moduleBaseName: string): {
  readonly relativePath: string;
  readonly exportsRecord: Record<string, unknown>;
} {
  const relativePath = `src/domain/${moduleBaseName}.ts`;
  const tsPath = path.join(REPO_ROOT, 'src', 'domain', `${moduleBaseName}.ts`);
  const jsPath = path.join(REPO_ROOT, 'src', 'domain', `${moduleBaseName}.js`);

  if (!fs.existsSync(tsPath) && !fs.existsSync(jsPath)) {
    throw new Error(`TDD RED: Implement ${relativePath} according to ${SPEC_REFERENCE}`);
  }

  // Dynamic non-literal path prevents TypeScript from failing compilation before the module exists.
  const runtimeTarget = path.join(REPO_ROOT, 'src', 'domain', moduleBaseName);
  const loaded: unknown = require(runtimeTarget);

  if (typeof loaded !== 'object' || loaded === null) {
    throw new Error(
      `TDD RED: ${relativePath} must export the contract symbols defined in ${SPEC_REFERENCE}`,
    );
  }

  return {
    relativePath,
    exportsRecord: loaded as Record<string, unknown>,
  };
}

function requireFunctionExport<T extends (...args: never[]) => unknown>(
  exportsRecord: Record<string, unknown>,
  exportName: string,
  relativePath: string,
): T {
  const value = exportsRecord[exportName];
  if (typeof value !== 'function') {
    throw new Error(
      `TDD RED: Export '${exportName}' from ${relativePath} according to ${SPEC_REFERENCE}`,
    );
  }
  return value as T;
}

function requireConstructorExport<T>(
  exportsRecord: Record<string, unknown>,
  exportName: string,
  relativePath: string,
): T {
  const value = exportsRecord[exportName];
  if (typeof value !== 'function') {
    throw new Error(
      `TDD RED: Export class '${exportName}' from ${relativePath} according to ${SPEC_REFERENCE}`,
    );
  }
  return value as T;
}

export function loadMoneyModule(): MoneyModule {
  const { relativePath, exportsRecord } = loadDomainExports('money');

  return {
    get BASIS_POINTS_TOTAL(): 10_000 {
      if (!('BASIS_POINTS_TOTAL' in exportsRecord)) {
        throw new Error(
          `TDD RED: Export constant 'BASIS_POINTS_TOTAL' from ${relativePath} according to ${SPEC_REFERENCE}`,
        );
      }
      return exportsRecord['BASIS_POINTS_TOTAL'] as 10_000;
    },
    get DomainMathError(): DomainMathErrorConstructor {
      return requireConstructorExport<DomainMathErrorConstructor>(
        exportsRecord,
        'DomainMathError',
        relativePath,
      );
    },
    splitInstallments(
      totalCents: Cents,
      installmentCount: number,
      strategy?: RemainderStrategy,
    ): Cents[] {
      const fn = requireFunctionExport<MoneyModule['splitInstallments']>(
        exportsRecord,
        'splitInstallments',
        relativePath,
      );
      return strategy === undefined
        ? fn(totalCents, installmentCount)
        : fn(totalCents, installmentCount, strategy);
    },
    allocateByBasisPoints(
      totalCents: Cents,
      buckets: readonly AllocationBucketInput[],
    ): AllocationBucketResult[] {
      const fn = requireFunctionExport<MoneyModule['allocateByBasisPoints']>(
        exportsRecord,
        'allocateByBasisPoints',
        relativePath,
      );
      return fn(totalCents, buckets);
    },
    assertBalancedEntries(entries: readonly LedgerEntryInput[]): void {
      const fn = requireFunctionExport<MoneyModule['assertBalancedEntries']>(
        exportsRecord,
        'assertBalancedEntries',
        relativePath,
      );
      fn(entries);
    },
  };
}

export function loadBillingCycleModule(): BillingCycleModule {
  const { relativePath, exportsRecord } = loadDomainExports('billing-cycle');

  return {
    get BillingCycleError(): BillingCycleErrorConstructor {
      return requireConstructorExport<BillingCycleErrorConstructor>(
        exportsRecord,
        'BillingCycleError',
        relativePath,
      );
    },
    resolveBillingCycle(
      purchaseDate: IsoDateString,
      config: BillingCycleConfig,
    ): ResolvedBillingCycle {
      const fn = requireFunctionExport<BillingCycleModule['resolveBillingCycle']>(
        exportsRecord,
        'resolveBillingCycle',
        relativePath,
      );
      return fn(purchaseDate, config);
    },
    generateInstallmentSchedule(
      input: InstallmentScheduleInput,
    ): ScheduledInstallmentItem[] {
      const fn = requireFunctionExport<BillingCycleModule['generateInstallmentSchedule']>(
        exportsRecord,
        'generateInstallmentSchedule',
        relativePath,
      );
      return fn(input);
    },
  };
}

// ============================================================================
// Shared Assertion Helpers
// ============================================================================

export function expectDomainMathError(
  fn: () => unknown,
  expectedCode: DomainMathErrorCode,
  DomainMathErrorCtor: DomainMathErrorConstructor,
): DomainMathErrorInstance {
  let didThrow = false;
  let caught: unknown;

  try {
    fn();
  } catch (err: unknown) {
    didThrow = true;
    caught = err;
  }

  expect(didThrow).toBe(true);
  expect(caught).toBeInstanceOf(Error);
  expect(caught).toBeInstanceOf(DomainMathErrorCtor);

  const domainError = caught as DomainMathErrorInstance;
  expect(domainError.name).toBe('DomainMathError');
  expect(domainError.code).toBe(expectedCode);
  expect(typeof domainError.message).toBe('string');
  expect(domainError.message.trim().length).toBeGreaterThan(0);

  return domainError;
}

export function expectBillingCycleError(
  fn: () => unknown,
  expectedCode: BillingCycleErrorCode,
  BillingCycleErrorCtor: BillingCycleErrorConstructor,
): BillingCycleErrorInstance {
  let didThrow = false;
  let caught: unknown;

  try {
    fn();
  } catch (err: unknown) {
    didThrow = true;
    caught = err;
  }

  expect(didThrow).toBe(true);
  expect(caught).toBeInstanceOf(Error);
  expect(caught).toBeInstanceOf(BillingCycleErrorCtor);

  const cycleError = caught as BillingCycleErrorInstance;
  expect(cycleError.name).toBe('BillingCycleError');
  expect(cycleError.code).toBe(expectedCode);
  expect(typeof cycleError.message).toBe('string');
  expect(cycleError.message.trim().length).toBeGreaterThan(0);

  return cycleError;
}
