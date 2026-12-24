import { createApp } from './app';
import { loadEnv } from './config/env';
import {
  createInMemoryM1Repositories,
  type InMemoryM1Repositories,
} from './repositories/in-memory-m1-repository';
import {
  computeCardPurchaseRequestHash,
  computeTransactionRequestHash,
} from './repositories/types';
import { hashPassword } from './security/password';

export const DEMO_USER_EMAIL = 'demo@qgfinanceiro.local';
export const DEMO_USER_PASSWORD = 'DemoBanking!2026';
export const DEMO_USER_DISPLAY_NAME = 'QG Demo User';

export const DEMO_PARTNER_EMAIL = 'partner@qgfinanceiro.local';
export const DEMO_PARTNER_PASSWORD = 'PartnerBanking!2026';
export const DEMO_PARTNER_DISPLAY_NAME = 'QG Demo Partner';

function assertNotProduction(): void {
  const rawNodeEnv = process.env['NODE_ENV']?.trim().toLowerCase();
  if (rawNodeEnv === 'production') {
    throw new Error(
      '[qg-financeiro:demo] REFUSING TO START: local demo server is strictly forbidden in NODE_ENV=production',
    );
  }
}

function demoAnchorDate(dayOfMonth: number): string {
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 1;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(dayOfMonth).padStart(2, '0')}`;
}

function demoFutureDate(monthsAhead: number, dayOfMonth = 28): string {
  const now = new Date();
  const totalMonths = now.getUTCFullYear() * 12 + now.getUTCMonth() + monthsAhead;
  const year = Math.floor(totalMonths / 12);
  const month = (totalMonths % 12) + 1;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(dayOfMonth).padStart(2, '0')}`;
}

function demoCurrentYearMonth(): string {
  return new Date().toISOString().slice(0, 7);
}

export async function seedDemoRepositories(): Promise<{
  readonly repositories: InMemoryM1Repositories;
  readonly userId: string;
  readonly workspaceId: string;
  readonly familyWorkspaceId: string;
}> {
  assertNotProduction();

  const repositories = createInMemoryM1Repositories();
  const passwordHash = await hashPassword(DEMO_USER_PASSWORD);

  const registered = await repositories.auth.registerUserWithPersonalWorkspace({
    email: DEMO_USER_EMAIL,
    passwordHash,
    displayName: DEMO_USER_DISPLAY_NAME,
    allowPublicRegistration: true,
  });

  const userId = registered.user.id;
  const workspaceId = registered.defaultWorkspace.id;

  // 1. Chart of Accounts (ASSET, INCOME, EXPENSE)
  const checking = await repositories.accounts.createAccount({
    workspaceId,
    ownerUserId: userId,
    name: 'Conta Corrente Principal',
    type: 'ASSET',
    subtype: 'CHECKING',
    currency: 'BRL',
    visibility: 'PRIVATE',
  });

  const salaryIncome = await repositories.accounts.createAccount({
    workspaceId,
    ownerUserId: userId,
    name: 'Salário Mensal',
    type: 'INCOME',
    subtype: 'SALARY',
    currency: 'BRL',
    visibility: 'PRIVATE',
  });

  const housingExpense = await repositories.accounts.createAccount({
    workspaceId,
    ownerUserId: userId,
    name: 'Moradia & Contas',
    type: 'EXPENSE',
    subtype: 'OPERATING_EXPENSE',
    currency: 'BRL',
    visibility: 'PRIVATE',
  });

  const groceriesExpense = await repositories.accounts.createAccount({
    workspaceId,
    ownerUserId: userId,
    name: 'Supermercado',
    type: 'EXPENSE',
    subtype: 'OPERATING_EXPENSE',
    currency: 'BRL',
    visibility: 'PRIVATE',
  });

  const electronicsExpense = await repositories.accounts.createAccount({
    workspaceId,
    ownerUserId: userId,
    name: 'Eletrônicos & Casa',
    type: 'EXPENSE',
    subtype: 'OPERATING_EXPENSE',
    currency: 'BRL',
    visibility: 'PRIVATE',
  });

  const insuranceExpense = await repositories.accounts.createAccount({
    workspaceId,
    ownerUserId: userId,
    name: 'Seguros & Proteção',
    type: 'EXPENSE',
    subtype: 'OPERATING_EXPENSE',
    currency: 'BRL',
    visibility: 'PRIVATE',
  });

  const openingEquity = await repositories.accounts.createAccount({
    workspaceId,
    ownerUserId: userId,
    name: 'Patrimônio Inicial',
    type: 'EQUITY',
    subtype: 'OPENING_BALANCE',
    currency: 'BRL',
    visibility: 'PRIVATE',
  });

  // Dedicated ASSET accounts backing Allocation Buckets (live drift & rebalance metrics)
  const emergencyAsset = await repositories.accounts.createAccount({
    workspaceId,
    ownerUserId: userId,
    name: 'CDB Liquidez Diária',
    type: 'ASSET',
    subtype: 'SAVINGS',
    currency: 'BRL',
    visibility: 'PRIVATE',
  });

  const fixedIncomeAsset = await repositories.accounts.createAccount({
    workspaceId,
    ownerUserId: userId,
    name: 'Tesouro IPCA+ 2035',
    type: 'ASSET',
    subtype: 'INVESTMENT',
    currency: 'BRL',
    visibility: 'PRIVATE',
  });

  const variableIncomeAsset = await repositories.accounts.createAccount({
    workspaceId,
    ownerUserId: userId,
    name: 'Corretora Ações & ETFs',
    type: 'ASSET',
    subtype: 'INVESTMENT',
    currency: 'BRL',
    visibility: 'PRIVATE',
  });

  const goalsAsset = await repositories.accounts.createAccount({
    workspaceId,
    ownerUserId: userId,
    name: 'Conta Metas & Viagens',
    type: 'ASSET',
    subtype: 'SAVINGS',
    currency: 'BRL',
    visibility: 'PRIVATE',
  });

  // 2. Seed balanced double-entry transactions yielding exact R$ 9.200,00 net liquid Checking balance
  // (+13.500,00 salary - 3.100,00 housing - 1.200,00 groceries = +9.200,00)
  const seedLedgerTxs: ReadonlyArray<{
    readonly key: string;
    readonly date: string;
    readonly description: string;
    readonly entries: ReadonlyArray<{
      readonly accountId: string;
      readonly amountCents: number;
      readonly memo: string | null;
    }>;
  }> = [
    {
      key: 'demo-seed-salary-01',
      date: demoAnchorDate(1),
      description: 'Crédito Salário Mensal',
      entries: [
        { accountId: checking.id, amountCents: 1_350_000, memo: 'Salário líquido' },
        { accountId: salaryIncome.id, amountCents: -1_350_000, memo: 'Folha mensal' },
      ],
    },
    {
      key: 'demo-seed-housing-02',
      date: demoAnchorDate(3),
      description: 'Aluguel e Condomínio',
      entries: [
        { accountId: housingExpense.id, amountCents: 310_000, memo: 'Aluguel + condomínio' },
        { accountId: checking.id, amountCents: -310_000, memo: 'Débito automático' },
      ],
    },
    {
      key: 'demo-seed-groceries-03',
      date: demoAnchorDate(5),
      description: 'Compras do Mês Supermercado',
      entries: [
        { accountId: groceriesExpense.id, amountCents: 120_000, memo: 'Feira e mercado' },
        { accountId: checking.id, amountCents: -120_000, memo: 'Pix débito' },
      ],
    },
    {
      key: 'demo-seed-opening-portfolio-04',
      date: demoAnchorDate(1),
      description: 'Saldo Inicial Carteira de Alocação',
      entries: [
        { accountId: emergencyAsset.id, amountCents: 2_800_000, memo: 'CDB 100% CDI' },
        { accountId: fixedIncomeAsset.id, amountCents: 850_000, memo: 'Tesouro IPCA+' },
        { accountId: variableIncomeAsset.id, amountCents: 1_100_000, memo: 'ETFs & Ações' },
        { accountId: goalsAsset.id, amountCents: 250_000, memo: 'Fundo Viagens' },
        { accountId: openingEquity.id, amountCents: -5_000_000, memo: 'Abertura patrimônio' },
      ],
    },
  ];

  for (const tx of seedLedgerTxs) {
    const requestHash = computeTransactionRequestHash({
      workspaceId,
      effectiveDate: tx.date,
      description: tx.description,
      visibility: 'PRIVATE',
      reversalOfTransactionId: null,
      entries: tx.entries,
    });
    await repositories.ledger.createLedgerTransaction({
      workspaceId,
      ownerUserId: userId,
      idempotencyKey: tx.key,
      requestHash,
      effectiveDate: tx.date,
      description: tx.description,
      visibility: 'PRIVATE',
      reversalOfTransactionId: null,
      entries: tx.entries,
    });
  }

  // 3. Seed 2 Credit Cards with auto-provisioned LIABILITY accounts
  const nubank = await repositories.cards.createCard({
    workspaceId,
    ownerUserId: userId,
    name: 'Nubank Platinum',
    lastFour: '4821',
    currency: 'BRL',
    creditLimitCents: 1_200_000, // R$ 12.000,00
    closingDay: 25,
    dueDay: 5,
    visibility: 'PRIVATE',
    autoCreateAccount: true,
  });

  const inter = await repositories.cards.createCard({
    workspaceId,
    ownerUserId: userId,
    name: 'Inter Black',
    lastFour: '9042',
    currency: 'BRL',
    creditLimitCents: 800_000, // R$ 8.000,00
    closingDay: 10,
    dueDay: 17,
    visibility: 'PRIVATE',
    autoCreateAccount: true,
  });

  // 4. Seed 4 realistic active installment plans (3x..12x) spanning 6-12 month forecast
  const demoPurchases: ReadonlyArray<{
    readonly key: string;
    readonly cardId: string;
    readonly description: string;
    readonly purchaseDate: string;
    readonly totalCents: number;
    readonly installmentCount: number;
    readonly expenseAccountId: string;
  }> = [
    {
      key: 'demo-purchase-monitor-12x',
      cardId: nubank.id,
      description: 'Monitor Workstation 4K',
      purchaseDate: demoAnchorDate(4),
      totalCents: 360_000, // R$ 3.600,00 in 12x
      installmentCount: 12,
      expenseAccountId: electronicsExpense.id,
    },
    {
      key: 'demo-purchase-appliance-6x',
      cardId: nubank.id,
      description: 'Eletrodoméstico Cozinha',
      purchaseDate: demoAnchorDate(6),
      totalCents: 210_000, // R$ 2.100,00 in 6x
      installmentCount: 6,
      expenseAccountId: electronicsExpense.id,
    },
    {
      key: 'demo-purchase-grocery-3x',
      cardId: inter.id,
      description: 'Estoque Supermercado Atacado',
      purchaseDate: demoAnchorDate(2),
      totalCents: 96_000, // R$ 960,00 in 3x
      installmentCount: 3,
      expenseAccountId: groceriesExpense.id,
    },
    {
      key: 'demo-purchase-insurance-10x',
      cardId: inter.id,
      description: 'Seguro Residencial Anual',
      purchaseDate: demoAnchorDate(5),
      totalCents: 185_000, // R$ 1.850,00 in 10x
      installmentCount: 10,
      expenseAccountId: insuranceExpense.id,
    },
  ];

  for (const p of demoPurchases) {
    const requestHash = computeCardPurchaseRequestHash({
      cardId: p.cardId,
      description: p.description,
      purchaseDate: p.purchaseDate,
      totalCents: p.totalCents,
      installmentCount: p.installmentCount,
      expenseAccountId: p.expenseAccountId,
      remainderStrategy: 'FIRST',
      allowOverLimit: false,
    });
    await repositories.cards.createCardPurchase({
      cardId: p.cardId,
      ownerUserId: userId,
      idempotencyKey: p.key,
      requestHash,
      description: p.description,
      purchaseDate: p.purchaseDate,
      totalCents: p.totalCents,
      installmentCount: p.installmentCount,
      expenseAccountId: p.expenseAccountId,
      remainderStrategy: 'FIRST',
      allowOverLimit: false,
    });
  }

  // 5. Seed recurring monthly cash-flows for the 6-12 month forecast
  const recurringItems: ReadonlyArray<{
    readonly name: string;
    readonly direction: 'INCOME' | 'EXPENSE';
    readonly amountCents: number;
    readonly dayOfMonth: number;
  }> = [
    { name: 'Salário Líquido Mensal', direction: 'INCOME', amountCents: 1_150_000, dayOfMonth: 5 },
    { name: 'Aluguel & Condomínio', direction: 'EXPENSE', amountCents: 320_000, dayOfMonth: 10 },
    { name: 'Energia, Água & Internet', direction: 'EXPENSE', amountCents: 65_000, dayOfMonth: 15 },
    { name: 'Alimentação & Mercado Base', direction: 'EXPENSE', amountCents: 180_000, dayOfMonth: 20 },
  ];

  for (const item of recurringItems) {
    await repositories.forecast.createRecurringCashflow({
      workspaceId,
      ownerUserId: userId,
      visibility: 'PRIVATE',
      name: item.name,
      direction: item.direction,
      amountCents: item.amountCents,
      currency: 'BRL',
      dayOfMonth: item.dayOfMonth,
    });
  }

  // 6. Seed Configurable Allocation Buckets (10_000 bps exact) linked to dedicated ASSET accounts
  const bucketsResult = await repositories.buckets.replaceBuckets({
    workspaceId,
    ownerUserId: userId,
    visibility: 'PRIVATE',
    currency: 'BRL',
    buckets: [
      {
        name: 'Reserva de Emergência',
        category: 'EMERGENCY_RESERVE',
        targetBps: 5_000,
        linkedAccountId: emergencyAsset.id,
        sortOrder: 0,
      },
      {
        name: 'Renda Fixa IPCA+',
        category: 'FIXED_INCOME',
        targetBps: 2_000,
        linkedAccountId: fixedIncomeAsset.id,
        sortOrder: 1,
      },
      {
        name: 'Renda Variável',
        category: 'VARIABLE_INCOME',
        targetBps: 2_200,
        linkedAccountId: variableIncomeAsset.id,
        sortOrder: 2,
      },
      {
        name: 'Estilo de Vida & Metas',
        category: 'GOALS',
        targetBps: 800,
        linkedAccountId: goalsAsset.id,
        sortOrder: 3,
      },
    ],
  });

  const emergencyBucketId = bucketsResult.buckets[0]?.id ?? null;
  const goalsBucketId = bucketsResult.buckets[3]?.id ?? null;
  const currentMonth = demoCurrentYearMonth();

  // 7. Seed 3 realistic Savings Goals (2 ledger-linked + 1 manual)
  await repositories.goals.createGoal({
    workspaceId,
    ownerUserId: userId,
    name: 'Reserva de Emergência (12 meses)',
    currency: 'BRL',
    targetCents: 4_800_000, // R$ 48.000,00
    targetDate: demoFutureDate(12),
    monthlyContributionCents: 200_000, // R$ 2.000,00/mês -> ON_TRACK
    manualCurrentCents: 0,
    allocationBucketId: emergencyBucketId,
    linkedAccountId: emergencyAsset.id,
    visibility: 'PRIVATE',
    currentMonth,
  });

  await repositories.goals.createGoal({
    workspaceId,
    ownerUserId: userId,
    name: 'Upgrade Home Office & Setup',
    currency: 'BRL',
    targetCents: 650_000, // R$ 6.500,00
    targetDate: demoFutureDate(8),
    monthlyContributionCents: 45_000, // R$ 450,00/mês -> BEHIND (needs 550/mês)
    manualCurrentCents: 210_000, // R$ 2.100,00 saved manually
    allocationBucketId: goalsBucketId,
    linkedAccountId: null,
    visibility: 'PRIVATE',
    currentMonth,
  });

  await repositories.goals.createGoal({
    workspaceId,
    ownerUserId: userId,
    name: 'Fundo Viagem Internacional',
    currency: 'BRL',
    targetCents: 1_200_000, // R$ 12.000,00
    targetDate: demoFutureDate(10),
    monthlyContributionCents: 110_000, // R$ 1.100,00/mês -> ON_TRACK
    manualCurrentCents: 0,
    allocationBucketId: goalsBucketId,
    linkedAccountId: goalsAsset.id,
    visibility: 'PRIVATE',
    currentMonth,
  });

  // 8. Seed Phase 2 Shared FAMILY Workspace + Partner user for Family & CSV/OFX demo
  const partnerPasswordHash = await hashPassword(DEMO_PARTNER_PASSWORD);
  const partnerRegistered = await repositories.auth.registerUserWithPersonalWorkspace({
    email: DEMO_PARTNER_EMAIL,
    passwordHash: partnerPasswordHash,
    displayName: DEMO_PARTNER_DISPLAY_NAME,
    allowPublicRegistration: true,
  });

  const familyWorkspace = await repositories.family.createFamilyWorkspace({
    ownerUserId: userId,
    name: 'Família QG',
    defaultCurrency: 'BRL',
    ipHash: null,
  });

  const familyInvite = await repositories.family.createInvite({
    workspaceId: familyWorkspace.id,
    invitedByUserId: userId,
    inviteeEmail: DEMO_PARTNER_EMAIL,
    role: 'PARTNER',
    expiresInHours: 72,
    ipHash: null,
  });

  await repositories.family.acceptInvite({
    token: familyInvite.inviteToken,
    userId: partnerRegistered.user.id,
    ipHash: null,
  });

  const familyChecking = await repositories.accounts.createAccount({
    workspaceId: familyWorkspace.id,
    ownerUserId: userId,
    name: 'Conta Conjunta Família',
    type: 'ASSET',
    subtype: 'CHECKING',
    currency: 'BRL',
    visibility: 'SHARED',
  });

  const familyIncome = await repositories.accounts.createAccount({
    workspaceId: familyWorkspace.id,
    ownerUserId: userId,
    name: 'Receitas da Casa',
    type: 'INCOME',
    subtype: 'SALARY',
    currency: 'BRL',
    visibility: 'SHARED',
  });

  const familyGroceries = await repositories.accounts.createAccount({
    workspaceId: familyWorkspace.id,
    ownerUserId: userId,
    name: 'Supermercado & Casa',
    type: 'EXPENSE',
    subtype: 'OPERATING_EXPENSE',
    currency: 'BRL',
    visibility: 'SHARED',
  });

  const familyOpeningEntries = [
    { accountId: familyChecking.id, amountCents: 750_000, memo: 'Aporte inicial família' },
    { accountId: familyIncome.id, amountCents: -750_000, memo: 'Aporte conjunto mensal' },
  ];
  await repositories.ledger.createLedgerTransaction({
    workspaceId: familyWorkspace.id,
    ownerUserId: userId,
    idempotencyKey: 'demo-family-seed-income-1',
    requestHash: computeTransactionRequestHash({
      workspaceId: familyWorkspace.id,
      effectiveDate: demoAnchorDate(2),
      description: 'Aporte Mensal Conjunto',
      visibility: 'SHARED',
      reversalOfTransactionId: null,
      entries: familyOpeningEntries,
    }),
    effectiveDate: demoAnchorDate(2),
    description: 'Aporte Mensal Conjunto',
    visibility: 'SHARED',
    reversalOfTransactionId: null,
    entries: familyOpeningEntries,
  });

  const familyGroceriesEntries = [
    { accountId: familyGroceries.id, amountCents: 100_000, memo: 'Compras do mês' },
    { accountId: familyChecking.id, amountCents: -100_000, memo: 'Débito conta conjunta' },
  ];
  await repositories.ledger.createLedgerTransaction({
    workspaceId: familyWorkspace.id,
    ownerUserId: partnerRegistered.user.id,
    idempotencyKey: 'demo-family-seed-groceries-1',
    requestHash: computeTransactionRequestHash({
      workspaceId: familyWorkspace.id,
      effectiveDate: demoAnchorDate(6),
      description: 'Supermercado Família',
      visibility: 'SHARED',
      reversalOfTransactionId: null,
      entries: familyGroceriesEntries,
    }),
    effectiveDate: demoAnchorDate(6),
    description: 'Supermercado Família',
    visibility: 'SHARED',
    reversalOfTransactionId: null,
    entries: familyGroceriesEntries,
  });

  return { repositories, userId, workspaceId, familyWorkspaceId: familyWorkspace.id };
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1']);

export function resolveDemoBindHost(rawHost: string | undefined = process.env['HOST']): '127.0.0.1' | '::1' {
  if (rawHost === undefined || rawHost.trim() === '') {
    return '127.0.0.1';
  }
  const normalized = rawHost.trim();
  if (!LOOPBACK_HOSTS.has(normalized)) {
    throw new Error(
      `[qg-financeiro:demo] REFUSING TO START: non-loopback HOST "${normalized}" is forbidden in demo mode (only 127.0.0.1 or ::1 allowed)`,
    );
  }
  return normalized as '127.0.0.1' | '::1';
}

async function startDemoServer(): Promise<void> {
  assertNotProduction();
  const bindHost = resolveDemoBindHost(process.env['HOST']);

  const env = loadEnv({
    ...process.env,
    NODE_ENV: 'development',
    HOST: bindHost,
    PORT: process.env['PORT'] ?? '3000',
    CORS_ORIGIN:
      process.env['CORS_ORIGIN'] ?? 'http://localhost:5173,http://127.0.0.1:5173',
  });

  const { repositories } = await seedDemoRepositories();
  const app = createApp({
    env,
    checkDb: async () => true,
    repositories,
    rateLimits: {
      register: { maxRequests: 60, windowMs: 60_000 },
      loginIp: { maxRequests: 60, windowMs: 60_000 },
      loginEmail: { maxRequests: 60, windowMs: 60_000 },
      preAuthIp: { maxRequests: 1_000, windowMs: 60_000 },
      api: { maxRequests: 1_000, windowMs: 60_000 },
    },
  });

  const server = app.listen(env.PORT, bindHost, () => {
    console.log(
      `[qg-financeiro:demo] local in-memory demo API listening on http://${bindHost}:${env.PORT}`,
    );
    console.log(
      `[qg-financeiro:demo] seeded demo login -> email: ${DEMO_USER_EMAIL} | password: ${DEMO_USER_PASSWORD}`,
    );
    console.log(
      `[qg-financeiro:demo] seeded family partner -> email: ${DEMO_PARTNER_EMAIL} | password: ${DEMO_PARTNER_PASSWORD}`,
    );
  });

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 30_000;

  const shutdown = (signal: string): void => {
    console.log(`[qg-financeiro:demo] received ${signal}, shutting down...`);
    server.close(() => process.exit(0));
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (require.main === module) {
  startDemoServer().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : 'Failed to start demo server';
    console.error(message);
    process.exit(1);
  });
}
