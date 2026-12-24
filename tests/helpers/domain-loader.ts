import fs from 'node:fs';
import path from 'node:path';

// ============================================================================
// Pure Domain Contract Types (mirrors docs/specs/01, 02, 03 & 04)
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
  readonly MAX_INSTALLMENT_COUNT: 120;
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

export interface ForecastCardCommitmentInput {
  cardId: string;
  cardName: string;
  statementId: string;
  statementMonth: BillingYearMonth;
  dueDate: IsoDateString;
  remainingDueCents: Cents;
  installmentCount: number;
}

export interface CashflowForecastInput {
  fromMonth: BillingYearMonth;
  months: number;
  startingLiquidBalanceCents: Cents;
  expectedMonthlyIncomeCents: Cents;
  expectedMonthlyFixedExpensesCents: Cents;
  cardCommitments: readonly ForecastCardCommitmentInput[];
}

export interface ForecastCardBreakdownItem {
  cardId: string;
  cardName: string;
  statementId: string;
  dueDate: IsoDateString;
  amountCents: Cents;
  installmentCount: number;
}

export interface ForecastMonthProjection {
  month: BillingYearMonth;
  expectedIncomeCents: Cents;
  fixedExpensesCents: Cents;
  cardStatementsDueCents: Cents;
  netCashflowCents: Cents;
  projectedEndingBalanceCents: Cents;
  isDeficit: boolean;
  cardBreakdown: ForecastCardBreakdownItem[];
}

export interface CashflowForecastSummary {
  totalCommittedCardCents: Cents;
  minProjectedBalanceCents: Cents;
  deficitMonthsCount: number;
  firstDeficitMonth: BillingYearMonth | null;
}

export interface CashflowForecastResult {
  fromMonth: BillingYearMonth;
  monthsCount: number;
  startingLiquidBalanceCents: Cents;
  months: ForecastMonthProjection[];
  summary: CashflowForecastSummary;
}

export type ForecastErrorCode =
  | 'INVALID_YEAR_MONTH'
  | 'INVALID_FORECAST_MONTHS'
  | 'INVALID_INTEGER_CENTS'
  | 'NEGATIVE_RECURRING_AMOUNT'
  | 'INVALID_COMMITMENT_AMOUNT';

export interface ForecastErrorInstance extends Error {
  readonly code: ForecastErrorCode;
}

export interface ForecastErrorConstructor {
  new (code: ForecastErrorCode, message: string): ForecastErrorInstance;
  readonly prototype: ForecastErrorInstance;
}

export interface ForecastModule {
  readonly MIN_FORECAST_MONTHS: 1;
  readonly MAX_FORECAST_MONTHS: 12;
  readonly ForecastError: ForecastErrorConstructor;
  computeCashflowForecast(input: CashflowForecastInput): CashflowForecastResult;
}

export type BucketsGoalsErrorCode =
  | 'EMPTY_BUCKETS'
  | 'TOO_MANY_BUCKETS'
  | 'INVALID_BUCKET_ID'
  | 'DUPLICATE_BUCKET_ID'
  | 'INVALID_BASIS_POINTS'
  | 'BASIS_POINTS_SUM_MISMATCH'
  | 'INVALID_INTEGER_CENTS'
  | 'INVALID_TARGET_CENTS'
  | 'NEGATIVE_CONTRIBUTION'
  | 'INVALID_YEAR_MONTH'
  | 'INVALID_DATE_FORMAT'
  | 'INVALID_CALENDAR_DATE';

export interface BucketsGoalsErrorInstance extends Error {
  readonly code: BucketsGoalsErrorCode;
}

export interface BucketsGoalsErrorConstructor {
  new (code: BucketsGoalsErrorCode, message: string): BucketsGoalsErrorInstance;
  readonly prototype: BucketsGoalsErrorInstance;
}

export interface BucketDriftInput {
  bucketId: string;
  targetBps: BasisPoints;
  actualCents: Cents;
}

export interface BucketDriftItem {
  bucketId: string;
  targetBps: BasisPoints;
  actualCents: Cents;
  actualBps: BasisPoints;
  driftBps: number;
  targetCents: Cents;
  rebalanceDeltaCents: Cents;
}

export interface BucketDriftResult {
  totalAllocatedAssetsCents: Cents;
  targetBpsTotal: BasisPoints;
  maxAbsDriftBps: number;
  buckets: BucketDriftItem[];
}

export type GoalProjectionStatus = 'COMPLETED' | 'ON_TRACK' | 'BEHIND' | 'NO_CONTRIBUTION';

export interface GoalProjectionInput {
  targetCents: Cents;
  currentCents: Cents;
  monthlyContributionCents: Cents;
  currentMonth: BillingYearMonth;
  targetDate: IsoDateString | null;
}

export interface GoalProjectionResult {
  remainingCents: Cents;
  progressBps: BasisPoints;
  requiredMonthlyCents: Cents | null;
  monthsToCompletion: number | null;
  estimatedCompletionMonth: BillingYearMonth | null;
  status: GoalProjectionStatus;
}

export interface BucketsAndGoalsModule {
  readonly MAX_ALLOCATION_BUCKETS: 20;
  readonly BucketsGoalsError: BucketsGoalsErrorConstructor;
  computeBucketDrift(buckets: readonly BucketDriftInput[]): BucketDriftResult;
  computeGoalProjection(input: GoalProjectionInput): GoalProjectionResult;
}

export type SimulatorErrorCode =
  | 'INVALID_INTEGER_CENTS'
  | 'INVALID_INITIAL_BALANCE'
  | 'INVALID_MONTHLY_CONTRIBUTION'
  | 'INVALID_YEARS'
  | 'INVALID_ANNUAL_RATE_BPS'
  | 'PROJECTION_OVERFLOW';

export interface SimulatorErrorInstance extends Error {
  readonly code: SimulatorErrorCode;
}

export interface SimulatorErrorConstructor {
  new (code: SimulatorErrorCode, message: string): SimulatorErrorInstance;
  readonly prototype: SimulatorErrorInstance;
}

export interface CompoundYieldInput {
  initialBalanceCents: Cents;
  monthlyContributionCents: Cents;
  years: number;
  annualRateBps: BasisPoints;
}

export interface YearlyYieldPoint {
  year: number;
  contributedCents: Cents;
  yieldCents: Cents;
  endingBalanceCents: Cents;
}

export interface CompoundYieldResult {
  initialBalanceCents: Cents;
  totalContributedCents: Cents;
  totalYieldCents: Cents;
  finalBalanceCents: Cents;
  yearlySeries: YearlyYieldPoint[];
}

export interface SimulatorModule {
  readonly MIN_SIMULATOR_YEARS: 1;
  readonly MAX_SIMULATOR_YEARS: 50;
  readonly MAX_ANNUAL_RATE_BPS: 10_000;
  readonly MAX_INITIAL_BALANCE_CENTS: 10_000_000_000_000;
  readonly MAX_MONTHLY_CONTRIBUTION_CENTS: 10_000_000_000;
  readonly SimulatorError: SimulatorErrorConstructor;
  simulateCompoundYield(input: CompoundYieldInput): CompoundYieldResult;
}

export type StatementImportFormat = 'CSV' | 'OFX';

export type StatementImportErrorCode =
  | 'PAYLOAD_TOO_LARGE'
  | 'UNSAFE_IMPORT_PAYLOAD'
  | 'UNSUPPORTED_FORMAT'
  | 'TOO_MANY_ROWS'
  | 'EMPTY_STATEMENT'
  | 'MALFORMED_STATEMENT'
  | 'INVALID_AMOUNT'
  | 'INVALID_DATE';

export interface StatementImportErrorInstance extends Error {
  readonly code: StatementImportErrorCode;
}

export interface StatementImportErrorConstructor {
  new (code: StatementImportErrorCode, message: string): StatementImportErrorInstance;
  readonly prototype: StatementImportErrorInstance;
}

export interface ParsedStatementRow {
  effectiveDate: IsoDateString;
  amountCents: Cents;
  description: string;
  fitid: string | null;
}

export interface StatementImportModule {
  readonly MAX_IMPORT_BYTES: 524_288;
  readonly MAX_IMPORT_ROWS: 500;
  readonly MAX_IMPORT_DESCRIPTION_LENGTH: 200;
  readonly StatementImportError: StatementImportErrorConstructor;
  sanitizeImportDescription(raw: string): string;
  parseMoneyStringToCents(raw: string): Cents;
  parseCsvStatement(content: string): ParsedStatementRow[];
  parseOfxStatement(content: string): ParsedStatementRow[];
  computeRowFingerprint(
    accountId: string,
    row: ParsedStatementRow,
    occurrenceIndex: number,
  ): string;
}

export type NoteScope = 'personal' | 'family';
export type NoteSourceType = 'free' | 'plan' | 'transaction' | 'card';
export type NoteHorizon = '1y' | '5y' | '10y';
export type LedgerDirection = 'inflow' | 'outflow' | 'transfer';

export interface FamilyPresetBucketItem {
  readonly name: string;
  readonly category: string;
  readonly targetBps: BasisPoints;
  readonly sortOrder: number;
}

export interface DirectionEntryInput {
  accountType: 'ASSET' | 'LIABILITY' | 'INCOME' | 'EXPENSE' | 'EQUITY';
  amountCents: number;
}

export interface FacetableNote {
  id: string;
  workspaceId: string;
  scope: NoteScope;
  sourceType: NoteSourceType;
  horizon: NoteHorizon | null;
  sourceId: string | null;
  accountId: string | null;
  accountName: string | null;
  category: string | null;
  noteDate: string; // 'YYYY-MM-DD'
  title: string;
  content: string;
  createdAt: string;
}

export interface NotesFilterInput {
  scope?: 'personal' | 'family' | 'both';
  accountId?: string;
  year?: number;
  month?: number;
  category?: string;
  sourceType?: NoteSourceType;
  horizon?: NoteHorizon;
  sourceId?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface FacetValueCount<T extends string | number = string> {
  value: T;
  count: number;
}

export interface AccountFacetCount {
  id: string;
  name: string;
  count: number;
}

export interface NotesFacetsResult {
  scope: FacetValueCount<NoteScope>[];
  account: AccountFacetCount[];
  year: FacetValueCount<number>[];
  month: FacetValueCount<number>[];
  category: FacetValueCount<string>[];
  sourceType: FacetValueCount<NoteSourceType>[];
  horizon: FacetValueCount<NoteHorizon>[];
}

export interface FilteredNotesResult<T extends FacetableNote> {
  items: T[];
  total: number;
  facets: NotesFacetsResult;
}

export interface NotesFacetsModule {
  readonly FAMILY_PRESET_50_20_22_8: readonly FamilyPresetBucketItem[];
  deriveTransactionDirection(entries: readonly DirectionEntryInput[]): LedgerDirection;
  filterAndComputeNoteFacets<T extends FacetableNote>(
    visibleNotes: readonly T[],
    filters: NotesFilterInput,
  ): FilteredNotesResult<T>;
}

export type CardSkin =
  | 'black'
  | 'platinum'
  | 'green'
  | 'blue'
  | 'qg_orange'
  | 'graphite'
  | 'burgundy';

export type CreditPlanErrorCode =
  | 'INVALID_INTEGER_CENTS'
  | 'INVALID_CEILING_CENTS'
  | 'INVALID_MONTHLY_CAP_CENTS'
  | 'INVALID_TARGET_MONTHS'
  | 'INVALID_YEAR_MONTH'
  | 'INVALID_CARD_ID'
  | 'DUPLICATE_CARD_ID';

export interface CreditPlanErrorInstance extends Error {
  readonly code: CreditPlanErrorCode;
}

export interface CreditPlanErrorConstructor {
  new (code: CreditPlanErrorCode, message: string): CreditPlanErrorInstance;
  readonly prototype: CreditPlanErrorInstance;
}

export type ContainmentAlertStatus = 'SAFE' | 'WARNING' | 'EXCEEDED';

export interface CardContainmentInput {
  cardId: string;
  cardName: string;
  monthlyCeilingCents: Cents | null;
  monthTotalCents: Cents;
}

export interface ContainmentStatusInput {
  month: BillingYearMonth;
  globalMonthlyCeilingCents: Cents;
  cards: readonly CardContainmentInput[];
}

export interface CardContainmentEvaluation {
  cardId: string;
  cardName: string;
  monthlyCeilingCents: Cents | null;
  monthTotalCents: Cents;
  utilizationBps: number | null;
  remainingCents: Cents | null;
  status: ContainmentAlertStatus;
}

export interface ContainmentStatusResult {
  month: BillingYearMonth;
  globalMonthlyCeilingCents: Cents;
  totalMonthCents: Cents;
  globalUtilizationBps: number;
  remainingGlobalCents: Cents;
  globalStatus: ContainmentAlertStatus;
  cards: CardContainmentEvaluation[];
}

export type ExitPlanStatus = 'DEBT_FREE' | 'ON_TRACK' | 'COMPROMISED';

export interface CreditExitPlanInput {
  monthlyCreditCapCents: Cents;
  targetMonths: number;
  startMonth: BillingYearMonth;
  committedByMonth: Readonly<Record<BillingYearMonth, Cents>>;
}

export interface ExitPlanMonthPoint {
  month: BillingYearMonth;
  monthIndex: number;
  targetCapCents: Cents;
  committedCents: Cents;
  excessCents: Cents;
  isCompromised: boolean;
}

export interface CreditExitPlanSummary {
  compromisedMonthsCount: number;
  firstCompromisedMonth: BillingYearMonth | null;
  totalExcessCents: Cents;
  totalCommittedHorizonCents: Cents;
  beyondHorizonCommittedCents: Cents;
  projectedZeroMonth: BillingYearMonth | null;
  withinTargetHorizon: boolean;
  planStatus: ExitPlanStatus;
}

export interface CreditExitPlanResult {
  startMonth: BillingYearMonth;
  targetMonths: number;
  monthlyCreditCapCents: Cents;
  months: ExitPlanMonthPoint[];
  summary: CreditExitPlanSummary;
}

export interface CreditPlansModule {
  readonly CARD_SKINS: readonly CardSkin[];
  readonly MIN_EXIT_PLAN_MONTHS: 1;
  readonly MAX_EXIT_PLAN_MONTHS: 60;
  readonly CONTAINMENT_WARNING_THRESHOLD_BPS: 8_000;
  readonly CONTAINMENT_EXCEEDED_THRESHOLD_BPS: 10_000;
  readonly MAX_PLAN_CENTS: 10_000_000_000_000;
  readonly CreditPlanError: CreditPlanErrorConstructor;
  evaluateContainmentStatus(input: ContainmentStatusInput): ContainmentStatusResult;
  evaluateCreditExitPlan(input: CreditExitPlanInput): CreditExitPlanResult;
}

// ============================================================================
// Typed Runtime Domain Loader (TDD Red-Phase safe for `tsc --noEmit`)
// ============================================================================

const SPEC_01_REFERENCE = 'docs/specs/01-foundation-and-ledger-spec.md';
const SPEC_02_REFERENCE = 'docs/specs/02-cards-installments-and-forecast-spec.md';
const SPEC_03_REFERENCE = 'docs/specs/03-allocation-buckets-and-goals-spec.md';
const SPEC_04_REFERENCE = 'docs/specs/04-profile-preferences-and-simulator-spec.md';
const SPEC_05_REFERENCE = 'docs/specs/05-phase2-family-and-imports-spec.md';
const SPEC_06_REFERENCE = 'docs/specs/06-phase3a-family-notes-ledger-spec.md';
const SPEC_07_REFERENCE = 'docs/specs/07-phase3b-cards-deck-containment-spec.md';
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function loadDomainExports(
  moduleBaseName: string,
  specReference = SPEC_01_REFERENCE,
): {
  readonly relativePath: string;
  readonly exportsRecord: Record<string, unknown>;
} {
  const relativePath = `src/domain/${moduleBaseName}.ts`;
  const tsPath = path.join(REPO_ROOT, 'src', 'domain', `${moduleBaseName}.ts`);
  const jsPath = path.join(REPO_ROOT, 'src', 'domain', `${moduleBaseName}.js`);

  if (!fs.existsSync(tsPath) && !fs.existsSync(jsPath)) {
    throw new Error(`TDD RED: Implement ${relativePath} according to ${specReference}`);
  }

  // Dynamic non-literal path prevents TypeScript from failing compilation before the module exists.
  const runtimeTarget = path.join(REPO_ROOT, 'src', 'domain', moduleBaseName);
  const loaded: unknown = require(runtimeTarget);

  if (typeof loaded !== 'object' || loaded === null) {
    throw new Error(
      `TDD RED: ${relativePath} must export the contract symbols defined in ${specReference}`,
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
  specReference = SPEC_01_REFERENCE,
): T {
  const value = exportsRecord[exportName];
  if (typeof value !== 'function') {
    throw new Error(
      `TDD RED: Export '${exportName}' from ${relativePath} according to ${specReference}`,
    );
  }
  return value as T;
}

function requireConstructorExport<T>(
  exportsRecord: Record<string, unknown>,
  exportName: string,
  relativePath: string,
  specReference = SPEC_01_REFERENCE,
): T {
  const value = exportsRecord[exportName];
  if (typeof value !== 'function') {
    throw new Error(
      `TDD RED: Export class '${exportName}' from ${relativePath} according to ${specReference}`,
    );
  }
  return value as T;
}

function requireConstantExport<T>(
  exportsRecord: Record<string, unknown>,
  exportName: string,
  relativePath: string,
  specReference: string,
): T {
  if (!(exportName in exportsRecord)) {
    throw new Error(
      `TDD RED: Export constant '${exportName}' from ${relativePath} according to ${specReference}`,
    );
  }
  return exportsRecord[exportName] as T;
}

export function loadMoneyModule(): MoneyModule {
  const { relativePath, exportsRecord } = loadDomainExports('money', SPEC_01_REFERENCE);

  return {
    get BASIS_POINTS_TOTAL(): 10_000 {
      return requireConstantExport<10_000>(
        exportsRecord,
        'BASIS_POINTS_TOTAL',
        relativePath,
        SPEC_01_REFERENCE,
      );
    },
    get MAX_INSTALLMENT_COUNT(): 120 {
      return requireConstantExport<120>(
        exportsRecord,
        'MAX_INSTALLMENT_COUNT',
        relativePath,
        SPEC_02_REFERENCE,
      );
    },
    get DomainMathError(): DomainMathErrorConstructor {
      return requireConstructorExport<DomainMathErrorConstructor>(
        exportsRecord,
        'DomainMathError',
        relativePath,
        SPEC_01_REFERENCE,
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
        SPEC_01_REFERENCE,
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
        SPEC_01_REFERENCE,
      );
      return fn(totalCents, buckets);
    },
    assertBalancedEntries(entries: readonly LedgerEntryInput[]): void {
      const fn = requireFunctionExport<MoneyModule['assertBalancedEntries']>(
        exportsRecord,
        'assertBalancedEntries',
        relativePath,
        SPEC_01_REFERENCE,
      );
      fn(entries);
    },
  };
}

export function loadBillingCycleModule(): BillingCycleModule {
  const { relativePath, exportsRecord } = loadDomainExports('billing-cycle', SPEC_01_REFERENCE);

  return {
    get BillingCycleError(): BillingCycleErrorConstructor {
      return requireConstructorExport<BillingCycleErrorConstructor>(
        exportsRecord,
        'BillingCycleError',
        relativePath,
        SPEC_01_REFERENCE,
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
        SPEC_01_REFERENCE,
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
        SPEC_01_REFERENCE,
      );
      return fn(input);
    },
  };
}

export function loadForecastModule(): ForecastModule {
  const { relativePath, exportsRecord } = loadDomainExports('forecast', SPEC_02_REFERENCE);

  return {
    get MIN_FORECAST_MONTHS(): 1 {
      return requireConstantExport<1>(
        exportsRecord,
        'MIN_FORECAST_MONTHS',
        relativePath,
        SPEC_02_REFERENCE,
      );
    },
    get MAX_FORECAST_MONTHS(): 12 {
      return requireConstantExport<12>(
        exportsRecord,
        'MAX_FORECAST_MONTHS',
        relativePath,
        SPEC_02_REFERENCE,
      );
    },
    get ForecastError(): ForecastErrorConstructor {
      return requireConstructorExport<ForecastErrorConstructor>(
        exportsRecord,
        'ForecastError',
        relativePath,
        SPEC_02_REFERENCE,
      );
    },
    computeCashflowForecast(input: CashflowForecastInput): CashflowForecastResult {
      const fn = requireFunctionExport<ForecastModule['computeCashflowForecast']>(
        exportsRecord,
        'computeCashflowForecast',
        relativePath,
        SPEC_02_REFERENCE,
      );
      return fn(input);
    },
  };
}

export function loadBucketsAndGoalsModule(): BucketsAndGoalsModule {
  const { relativePath, exportsRecord } = loadDomainExports('buckets-and-goals', SPEC_03_REFERENCE);

  return {
    get MAX_ALLOCATION_BUCKETS(): 20 {
      return requireConstantExport<20>(
        exportsRecord,
        'MAX_ALLOCATION_BUCKETS',
        relativePath,
        SPEC_03_REFERENCE,
      );
    },
    get BucketsGoalsError(): BucketsGoalsErrorConstructor {
      return requireConstructorExport<BucketsGoalsErrorConstructor>(
        exportsRecord,
        'BucketsGoalsError',
        relativePath,
        SPEC_03_REFERENCE,
      );
    },
    computeBucketDrift(buckets: readonly BucketDriftInput[]): BucketDriftResult {
      const fn = requireFunctionExport<BucketsAndGoalsModule['computeBucketDrift']>(
        exportsRecord,
        'computeBucketDrift',
        relativePath,
        SPEC_03_REFERENCE,
      );
      return fn(buckets);
    },
    computeGoalProjection(input: GoalProjectionInput): GoalProjectionResult {
      const fn = requireFunctionExport<BucketsAndGoalsModule['computeGoalProjection']>(
        exportsRecord,
        'computeGoalProjection',
        relativePath,
        SPEC_03_REFERENCE,
      );
      return fn(input);
    },
  };
}

export function loadSimulatorModule(): SimulatorModule {
  const { relativePath, exportsRecord } = loadDomainExports('simulator', SPEC_04_REFERENCE);

  return {
    get MIN_SIMULATOR_YEARS(): 1 {
      return requireConstantExport<1>(
        exportsRecord,
        'MIN_SIMULATOR_YEARS',
        relativePath,
        SPEC_04_REFERENCE,
      );
    },
    get MAX_SIMULATOR_YEARS(): 50 {
      return requireConstantExport<50>(
        exportsRecord,
        'MAX_SIMULATOR_YEARS',
        relativePath,
        SPEC_04_REFERENCE,
      );
    },
    get MAX_ANNUAL_RATE_BPS(): 10_000 {
      return requireConstantExport<10_000>(
        exportsRecord,
        'MAX_ANNUAL_RATE_BPS',
        relativePath,
        SPEC_04_REFERENCE,
      );
    },
    get MAX_INITIAL_BALANCE_CENTS(): 10_000_000_000_000 {
      return requireConstantExport<10_000_000_000_000>(
        exportsRecord,
        'MAX_INITIAL_BALANCE_CENTS',
        relativePath,
        SPEC_04_REFERENCE,
      );
    },
    get MAX_MONTHLY_CONTRIBUTION_CENTS(): 10_000_000_000 {
      return requireConstantExport<10_000_000_000>(
        exportsRecord,
        'MAX_MONTHLY_CONTRIBUTION_CENTS',
        relativePath,
        SPEC_04_REFERENCE,
      );
    },
    get SimulatorError(): SimulatorErrorConstructor {
      return requireConstructorExport<SimulatorErrorConstructor>(
        exportsRecord,
        'SimulatorError',
        relativePath,
        SPEC_04_REFERENCE,
      );
    },
    simulateCompoundYield(input: CompoundYieldInput): CompoundYieldResult {
      const fn = requireFunctionExport<SimulatorModule['simulateCompoundYield']>(
        exportsRecord,
        'simulateCompoundYield',
        relativePath,
        SPEC_04_REFERENCE,
      );
      return fn(input);
    },
  };
}

export function loadStatementImportModule(): StatementImportModule {
  const { relativePath, exportsRecord } = loadDomainExports('statement-import', SPEC_05_REFERENCE);

  return {
    get MAX_IMPORT_BYTES(): 524_288 {
      return requireConstantExport<524_288>(
        exportsRecord,
        'MAX_IMPORT_BYTES',
        relativePath,
        SPEC_05_REFERENCE,
      );
    },
    get MAX_IMPORT_ROWS(): 500 {
      return requireConstantExport<500>(
        exportsRecord,
        'MAX_IMPORT_ROWS',
        relativePath,
        SPEC_05_REFERENCE,
      );
    },
    get MAX_IMPORT_DESCRIPTION_LENGTH(): 200 {
      return requireConstantExport<200>(
        exportsRecord,
        'MAX_IMPORT_DESCRIPTION_LENGTH',
        relativePath,
        SPEC_05_REFERENCE,
      );
    },
    get StatementImportError(): StatementImportErrorConstructor {
      return requireConstructorExport<StatementImportErrorConstructor>(
        exportsRecord,
        'StatementImportError',
        relativePath,
        SPEC_05_REFERENCE,
      );
    },
    sanitizeImportDescription(raw: string): string {
      const fn = requireFunctionExport<StatementImportModule['sanitizeImportDescription']>(
        exportsRecord,
        'sanitizeImportDescription',
        relativePath,
        SPEC_05_REFERENCE,
      );
      return fn(raw);
    },
    parseMoneyStringToCents(raw: string): Cents {
      const fn = requireFunctionExport<StatementImportModule['parseMoneyStringToCents']>(
        exportsRecord,
        'parseMoneyStringToCents',
        relativePath,
        SPEC_05_REFERENCE,
      );
      return fn(raw);
    },
    parseCsvStatement(content: string): ParsedStatementRow[] {
      const fn = requireFunctionExport<StatementImportModule['parseCsvStatement']>(
        exportsRecord,
        'parseCsvStatement',
        relativePath,
        SPEC_05_REFERENCE,
      );
      return fn(content);
    },
    parseOfxStatement(content: string): ParsedStatementRow[] {
      const fn = requireFunctionExport<StatementImportModule['parseOfxStatement']>(
        exportsRecord,
        'parseOfxStatement',
        relativePath,
        SPEC_05_REFERENCE,
      );
      return fn(content);
    },
    computeRowFingerprint(
      accountId: string,
      row: ParsedStatementRow,
      occurrenceIndex: number,
    ): string {
      const fn = requireFunctionExport<StatementImportModule['computeRowFingerprint']>(
        exportsRecord,
        'computeRowFingerprint',
        relativePath,
        SPEC_05_REFERENCE,
      );
      return fn(accountId, row, occurrenceIndex);
    },
  };
}

export function loadNotesFacetsModule(): NotesFacetsModule {
  const { relativePath, exportsRecord } = loadDomainExports('notes-facets', SPEC_06_REFERENCE);

  return {
    get FAMILY_PRESET_50_20_22_8(): readonly FamilyPresetBucketItem[] {
      return requireConstantExport<readonly FamilyPresetBucketItem[]>(
        exportsRecord,
        'FAMILY_PRESET_50_20_22_8',
        relativePath,
        SPEC_06_REFERENCE,
      );
    },
    deriveTransactionDirection(entries: readonly DirectionEntryInput[]): LedgerDirection {
      const fn = requireFunctionExport<NotesFacetsModule['deriveTransactionDirection']>(
        exportsRecord,
        'deriveTransactionDirection',
        relativePath,
        SPEC_06_REFERENCE,
      );
      return fn(entries);
    },
    filterAndComputeNoteFacets<T extends FacetableNote>(
      visibleNotes: readonly T[],
      filters: NotesFilterInput,
    ): FilteredNotesResult<T> {
      const fn = requireFunctionExport<
        (notes: readonly FacetableNote[], f: NotesFilterInput) => FilteredNotesResult<FacetableNote>
      >(
        exportsRecord,
        'filterAndComputeNoteFacets',
        relativePath,
        SPEC_06_REFERENCE,
      );
      return fn(visibleNotes, filters) as FilteredNotesResult<T>;
    },
  };
}

export function loadCreditPlansModule(): CreditPlansModule {
  const { relativePath, exportsRecord } = loadDomainExports('credit-plans', SPEC_07_REFERENCE);

  return {
    get CARD_SKINS(): readonly CardSkin[] {
      return requireConstantExport<readonly CardSkin[]>(
        exportsRecord,
        'CARD_SKINS',
        relativePath,
        SPEC_07_REFERENCE,
      );
    },
    get MIN_EXIT_PLAN_MONTHS(): 1 {
      return requireConstantExport<1>(
        exportsRecord,
        'MIN_EXIT_PLAN_MONTHS',
        relativePath,
        SPEC_07_REFERENCE,
      );
    },
    get MAX_EXIT_PLAN_MONTHS(): 60 {
      return requireConstantExport<60>(
        exportsRecord,
        'MAX_EXIT_PLAN_MONTHS',
        relativePath,
        SPEC_07_REFERENCE,
      );
    },
    get CONTAINMENT_WARNING_THRESHOLD_BPS(): 8_000 {
      return requireConstantExport<8_000>(
        exportsRecord,
        'CONTAINMENT_WARNING_THRESHOLD_BPS',
        relativePath,
        SPEC_07_REFERENCE,
      );
    },
    get CONTAINMENT_EXCEEDED_THRESHOLD_BPS(): 10_000 {
      return requireConstantExport<10_000>(
        exportsRecord,
        'CONTAINMENT_EXCEEDED_THRESHOLD_BPS',
        relativePath,
        SPEC_07_REFERENCE,
      );
    },
    get MAX_PLAN_CENTS(): 10_000_000_000_000 {
      return requireConstantExport<10_000_000_000_000>(
        exportsRecord,
        'MAX_PLAN_CENTS',
        relativePath,
        SPEC_07_REFERENCE,
      );
    },
    get CreditPlanError(): CreditPlanErrorConstructor {
      return requireConstructorExport<CreditPlanErrorConstructor>(
        exportsRecord,
        'CreditPlanError',
        relativePath,
        SPEC_07_REFERENCE,
      );
    },
    evaluateContainmentStatus(input: ContainmentStatusInput): ContainmentStatusResult {
      const fn = requireFunctionExport<CreditPlansModule['evaluateContainmentStatus']>(
        exportsRecord,
        'evaluateContainmentStatus',
        relativePath,
        SPEC_07_REFERENCE,
      );
      return fn(input);
    },
    evaluateCreditExitPlan(input: CreditExitPlanInput): CreditExitPlanResult {
      const fn = requireFunctionExport<CreditPlansModule['evaluateCreditExitPlan']>(
        exportsRecord,
        'evaluateCreditExitPlan',
        relativePath,
        SPEC_07_REFERENCE,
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

export function expectForecastError(
  fn: () => unknown,
  expectedCode: ForecastErrorCode,
  ForecastErrorCtor: ForecastErrorConstructor,
): ForecastErrorInstance {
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
  expect(caught).toBeInstanceOf(ForecastErrorCtor);

  const forecastError = caught as ForecastErrorInstance;
  expect(forecastError.name).toBe('ForecastError');
  expect(forecastError.code).toBe(expectedCode);
  expect(typeof forecastError.message).toBe('string');
  expect(forecastError.message.trim().length).toBeGreaterThan(0);

  return forecastError;
}

export function expectBucketsGoalsError(
  fn: () => unknown,
  expectedCode: BucketsGoalsErrorCode,
  BucketsGoalsErrorCtor: BucketsGoalsErrorConstructor,
): BucketsGoalsErrorInstance {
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
  expect(caught).toBeInstanceOf(BucketsGoalsErrorCtor);

  const bgError = caught as BucketsGoalsErrorInstance;
  expect(bgError.name).toBe('BucketsGoalsError');
  expect(bgError.code).toBe(expectedCode);
  expect(typeof bgError.message).toBe('string');
  expect(bgError.message.trim().length).toBeGreaterThan(0);

  return bgError;
}

export function expectSimulatorError(
  fn: () => unknown,
  expectedCode: SimulatorErrorCode,
  SimulatorErrorCtor: SimulatorErrorConstructor,
): SimulatorErrorInstance {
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
  expect(caught).toBeInstanceOf(SimulatorErrorCtor);

  const simError = caught as SimulatorErrorInstance;
  expect(simError.name).toBe('SimulatorError');
  expect(simError.code).toBe(expectedCode);
  expect(typeof simError.message).toBe('string');
  expect(simError.message.trim().length).toBeGreaterThan(0);

  return simError;
}

export function expectStatementImportError(
  fn: () => unknown,
  expectedCode: StatementImportErrorCode,
  StatementImportErrorCtor: StatementImportErrorConstructor,
): StatementImportErrorInstance {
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
  expect(caught).toBeInstanceOf(StatementImportErrorCtor);

  const importError = caught as StatementImportErrorInstance;
  expect(importError.name).toBe('StatementImportError');
  expect(importError.code).toBe(expectedCode);
  expect(typeof importError.message).toBe('string');
  expect(importError.message.trim().length).toBeGreaterThan(0);

  return importError;
}

export function expectCreditPlanError(
  fn: () => unknown,
  expectedCode: CreditPlanErrorCode,
  CreditPlanErrorCtor: CreditPlanErrorConstructor,
): CreditPlanErrorInstance {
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
  expect(caught).toBeInstanceOf(CreditPlanErrorCtor);

  const planError = caught as CreditPlanErrorInstance;
  expect(planError.name).toBe('CreditPlanError');
  expect(planError.code).toBe(expectedCode);
  expect(typeof planError.message).toBe('string');
  expect(planError.message.trim().length).toBeGreaterThan(0);

  return planError;
}
