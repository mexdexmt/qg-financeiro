import crypto from 'node:crypto';
import { createApp } from './app';
import { loadEnv, type Env } from './config/env';
import { OPEN_FINANCE_DEFAULT_SCOPES, type OpenFinanceProvider } from './domain/open-finance';
import {
  createInMemoryM1Repositories,
  type InMemoryM1Repositories,
} from './repositories/in-memory-m1-repository';
import {
  computeCardPurchaseRequestHash,
  computeTransactionRequestHash,
} from './repositories/types';
import { createIamCryptoService } from './security/crypto.service';
import {
  createDefaultOpenFinanceProviders,
  type OpenFinanceAggregatorClient,
} from './security/open-finance-provider';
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

function demoPastMonthDate(monthsBack: number, dayOfMonth: number): string {
  const now = new Date();
  const totalMonths = now.getUTCFullYear() * 12 + now.getUTCMonth() - monthsBack;
  const year = Math.floor(totalMonths / 12);
  const month = (totalMonths % 12) + 1;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(dayOfMonth).padStart(2, '0')}`;
}

function demoPastYearMonth(monthsBack: number): string {
  return demoPastMonthDate(monthsBack, 1).slice(0, 7);
}

export async function seedDemoRepositories(seedEnv?: Env): Promise<{
  readonly repositories: InMemoryM1Repositories;
  readonly openFinanceProviders: Partial<Record<OpenFinanceProvider, OpenFinanceAggregatorClient>>;
  readonly userId: string;
  readonly workspaceId: string;
  readonly familyWorkspaceId: string;
}> {
  assertNotProduction();

  const resolvedEnv =
    seedEnv ??
    loadEnv({
      ...process.env,
      NODE_ENV: 'development',
    });
  const repositories = createInMemoryM1Repositories();
  const openFinanceProviders = createDefaultOpenFinanceProviders(resolvedEnv);
  const cryptoService = createIamCryptoService(resolvedEnv.IAM_ENCRYPTION_KEY);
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

  const personalTxIdsByKey = new Map<string, string>();
  for (const tx of seedLedgerTxs) {
    const requestHash = computeTransactionRequestHash({
      workspaceId,
      effectiveDate: tx.date,
      description: tx.description,
      visibility: 'PRIVATE',
      reversalOfTransactionId: null,
      entries: tx.entries,
    });
    const createdTx = await repositories.ledger.createLedgerTransaction({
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
    personalTxIdsByKey.set(tx.key, createdTx.transaction.id);
  }

  // 3. Seed 3 Credit Cards with custom Phase 3B skins & auto-provisioned LIABILITY accounts
  const nubank = await repositories.cards.createCard({
    workspaceId,
    ownerUserId: userId,
    name: 'Nubank Platinum',
    lastFour: '4829',
    skin: 'black',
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
    lastFour: '9041',
    skin: 'qg_orange',
    currency: 'BRL',
    creditLimitCents: 800_000, // R$ 8.000,00
    closingDay: 10,
    dueDay: 17,
    visibility: 'PRIVATE',
    autoCreateAccount: true,
  });

  const c6Carbon = await repositories.cards.createCard({
    workspaceId,
    ownerUserId: userId,
    name: 'C6 Carbon',
    lastFour: '3317',
    skin: 'platinum',
    currency: 'BRL',
    creditLimitCents: 1_500_000, // R$ 15.000,00
    closingDay: 15,
    dueDay: 22,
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
    {
      key: 'demo-purchase-notebook-accessories-6x',
      cardId: c6Carbon.id,
      description: 'Teclado Mecânico & Dock USB-C',
      purchaseDate: demoAnchorDate(3),
      totalCents: 150_000, // R$ 1.500,00 in 6x
      installmentCount: 6,
      expenseAccountId: electronicsExpense.id,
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
  const familyOpeningTx = await repositories.ledger.createLedgerTransaction({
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
  const familyGroceriesTx = await repositories.ledger.createLedgerTransaction({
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

  // 9. Seed Phase 3A Transaction Metadata (categories & counterparties) + Unified Notes & 1/5/10y Plans
  const salaryTxId = personalTxIdsByKey.get('demo-seed-salary-01');
  const housingTxId = personalTxIdsByKey.get('demo-seed-housing-02');
  const groceriesTxId = personalTxIdsByKey.get('demo-seed-groceries-03');

  if (salaryTxId !== undefined) {
    await repositories.phase3a.ledgerMetadata.upsertMetadata({
      transactionId: salaryTxId,
      userId,
      category: 'Salário',
      counterparty: 'Empresa Tech Brasil S.A.',
      ipHash: null,
    });
  }
  if (housingTxId !== undefined) {
    await repositories.phase3a.ledgerMetadata.upsertMetadata({
      transactionId: housingTxId,
      userId,
      category: 'Moradia',
      counterparty: 'Imobiliária Central',
      ipHash: null,
    });
  }
  if (groceriesTxId !== undefined) {
    await repositories.phase3a.ledgerMetadata.upsertMetadata({
      transactionId: groceriesTxId,
      userId,
      category: 'Alimentação',
      counterparty: 'Supermercado Pão & Arte',
      ipHash: null,
    });
  }

  await repositories.phase3a.ledgerMetadata.upsertMetadata({
    transactionId: familyOpeningTx.transaction.id,
    userId,
    category: 'Receitas',
    counterparty: 'Aporte Casal',
    ipHash: null,
  });
  await repositories.phase3a.ledgerMetadata.upsertMetadata({
    transactionId: familyGroceriesTx.transaction.id,
    userId: partnerRegistered.user.id,
    category: 'Alimentação',
    counterparty: 'Mercado da Família',
    ipHash: null,
  });

  // Personal 1y / 5y / 10y plans (Phase 3C 'document' format with headings, bullets & checklists)
  const personalPlan1yNote = await repositories.phase3a.notes.createNote({
    workspaceId,
    authorUserId: userId,
    scope: 'personal',
    sourceType: 'plan',
    format: 'document',
    horizon: '1y',
    sourceId: null,
    accountId: emergencyAsset.id,
    category: 'Reserva',
    noteDate: demoAnchorDate(2),
    title: 'Completar Reserva de 12 Meses em CDB Liquidez Diária',
    content: [
      '## Objetivo Central (12 Meses)',
      'Consolidar a reserva de emergência completa (R$ 48.000,00) em CDB 100% CDI com liquidez D+0 sem comprometer o fluxo de caixa mensal.',
      '',
      '## Regras de Aporte',
      '- Transferir R$ 2.000,00 todo dia 02 imediatamente após o crédito do salário',
      '- Direcionar 50% de bônus, 13º e restituição do IRPF para o CDB Liquidez Diária',
      '- Revisar taxa líquida e cobertura FGC a cada 6 meses',
      '',
      '## Checklist de Execução',
      '- [x] Mapear custo fixo mensal essencial (R$ 4.000/mês)',
      '- [x] Atingir os primeiros 6 meses de liquidez (R$ 24.000)',
      '- [ ] Alcançar meta de 12 meses completos (R$ 48.000)',
      '- [ ] Configurar revisão semestral de rentabilidade real',
    ].join('\n'),
    ipHash: null,
  });
  await repositories.phase3a.notes.createNote({
    workspaceId,
    authorUserId: userId,
    scope: 'personal',
    sourceType: 'plan',
    format: 'document',
    horizon: '5y',
    sourceId: null,
    accountId: fixedIncomeAsset.id,
    category: 'Investimentos',
    noteDate: demoAnchorDate(4),
    title: 'Rebalancear Carteira 50/20/22/8 e Atingir R$ 250k em Ativos',
    content: [
      '## Estratégia de Alocação (50/20/22/8)',
      'Manter disciplina de rebalanceamento trimestral via aportes novos, evitando vendas desnecessárias e giro excessivo de carteira.',
      '',
      '## Pilares da Carteira',
      '- 50% Reserva de Emergência e liquidez imediata',
      '- 20% Renda Fixa Tesouro IPCA+ 2035 (proteção inflacionária)',
      '- 22% Renda Variável diversificada (ETFs globais e ações de qualidade)',
      '- 8% Metas de médio prazo, viagens e qualidade de vida',
      '',
      '## Marcos do Plano de 5 Anos',
      '- [x] Configurar pesos-alvo nos Baldes de Alocação (10.000 bps)',
      '- [x] Vincular contas patrimoniais para medir drift em tempo real',
      '- [ ] Superar R$ 150.000 em ativos investidos no Ano 3',
      '- [ ] Atingir R$ 250.000 em patrimônio produtivo no Ano 5',
    ].join('\n'),
    ipHash: null,
  });
  await repositories.phase3a.notes.createNote({
    workspaceId,
    authorUserId: userId,
    scope: 'personal',
    sourceType: 'plan',
    format: 'document',
    horizon: '10y',
    sourceId: null,
    accountId: variableIncomeAsset.id,
    category: 'Independência',
    noteDate: demoAnchorDate(5),
    title: 'Independência Financeira Parcial (Renda Passiva Real)',
    content: [
      '## Visão de 10 Anos',
      'Construir carteira diversificada capaz de cobrir 100% dos custos essenciais mensais ajustados pela inflação.',
      '',
      '## Checklist Estratégico',
      '- [x] Eliminar rotativo e manter teto mensal nos cartões',
      '- [ ] Atingir taxa de poupança recorrente acima de 28%',
      '- [ ] Reinvestir 100% de dividendos e cupons até o Ano 10',
    ].join('\n'),
    ipHash: null,
  });

  // Family 1y / 5y / 10y plans
  await repositories.phase3a.notes.createNote({
    workspaceId: familyWorkspace.id,
    authorUserId: userId,
    scope: 'family',
    sourceType: 'plan',
    format: 'document',
    horizon: '1y',
    sourceId: null,
    accountId: familyChecking.id,
    category: 'Moradia',
    noteDate: demoAnchorDate(3),
    title: 'Orçamento Anual da Casa e Fundo de Manutenção',
    content: [
      '## Fundo Anual da Residência',
      'Separar R$ 600,00/mês na conta conjunta para cobrir despesas sazonais sem estourar o orçamento mensal.',
      '',
      '## Itens Cobertos',
      '- IPTU à vista com desconto',
      '- Seguro residencial e revisão preventiva anual',
      '- Manutenções elétricas e hidráulicas emergenciais',
      '',
      '## Checklist da Família',
      '- [x] Criar sub-balão Fundo Manutenção Anual na Conta Conjunta',
      '- [ ] Quitar IPTU à vista no próximo exercício',
      '- [ ] Revisar plano de internet e condomínio no 2º semestre',
    ].join('\n'),
    ipHash: null,
  });
  await repositories.phase3a.notes.createNote({
    workspaceId: familyWorkspace.id,
    authorUserId: partnerRegistered.user.id,
    scope: 'family',
    sourceType: 'plan',
    horizon: '5y',
    sourceId: null,
    accountId: familyChecking.id,
    category: 'Viagens',
    noteDate: demoAnchorDate(5),
    title: 'Viagem Internacional da Família e Reforma do Apartamento',
    content: 'Alocar 8% das receitas mensais conjuntas para projetos de médio prazo sem usar crédito rotativo.',
    ipHash: null,
  });
  await repositories.phase3a.notes.createNote({
    workspaceId: familyWorkspace.id,
    authorUserId: userId,
    scope: 'family',
    sourceType: 'plan',
    horizon: '10y',
    sourceId: null,
    accountId: null,
    category: 'Patrimônio',
    noteDate: demoAnchorDate(6),
    title: 'Patrimônio Familiar de Longo Prazo e Educação',
    content: 'Consolidar reservas de longo prazo em títulos indexados à inflação e fundos de índice.',
    ipHash: null,
  });

  // Synced transaction, card, and free notes
  if (groceriesTxId !== undefined) {
    await repositories.phase3a.notes.createNote({
      workspaceId,
      authorUserId: userId,
      scope: 'personal',
      sourceType: 'transaction',
      horizon: null,
      sourceId: groceriesTxId,
      accountId: checking.id,
      category: 'Alimentação',
      noteDate: demoAnchorDate(5),
      title: 'Compra mensal atacarejo + feira orgânica',
      content: 'Incluiu estoque de limpeza para 2 meses; valor ficou R$ 120 abaixo do teto planejado.',
      ipHash: null,
    });
  }
  await repositories.phase3a.notes.createNote({
    workspaceId: familyWorkspace.id,
    authorUserId: partnerRegistered.user.id,
    scope: 'family',
    sourceType: 'transaction',
    horizon: null,
    sourceId: familyGroceriesTx.transaction.id,
    accountId: familyChecking.id,
    category: 'Alimentação',
    noteDate: demoAnchorDate(6),
    title: 'Recibo compra quinzenal da casa',
    content: 'Dividido igualmente no orçamento da família; sem itens extras fora da lista.',
    ipHash: null,
  });
  await repositories.phase3a.notes.createNote({
    workspaceId,
    authorUserId: userId,
    scope: 'personal',
    sourceType: 'card',
    horizon: null,
    sourceId: nubank.id,
    accountId: null,
    category: 'Cartões',
    noteDate: demoAnchorDate(4),
    title: 'Melhor dia de compra Nubank Platinum (dia 25)',
    content: 'Concentrar parcelas maiores a partir do dia 25 para ganhar até 40 dias de fôlego no fluxo de caixa.',
    ipHash: null,
  });
  await repositories.phase3a.notes.createNote({
    workspaceId,
    authorUserId: userId,
    scope: 'personal',
    sourceType: 'free',
    horizon: null,
    sourceId: null,
    accountId: checking.id,
    category: 'Impostos',
    noteDate: demoAnchorDate(7),
    title: 'Checklist Declaração Anual IRPF',
    content: 'Baixar informes de rendimentos do banco principal e corretora até o fim do mês.',
    ipHash: null,
  });

  // 10. Seed Phase 3B Credit Containment Plan (global + per-card ceilings) & 12-Month Exit Plan
  await repositories.phase3b.upsertContainmentPlan({
    workspaceId,
    userId,
    visibility: 'PRIVATE',
    currency: 'BRL',
    month: currentMonth,
    globalMonthlyCeilingCents: 165_000, // R$ 1.650,00 global cap -> shows live WARNING/EXCEEDED ramp
    cardCeilings: [
      { cardId: nubank.id, monthlyCeilingCents: 80_000 }, // R$ 800,00
      { cardId: inter.id, monthlyCeilingCents: 60_000 }, // R$ 600,00
      { cardId: c6Carbon.id, monthlyCeilingCents: 45_000 }, // R$ 450,00
    ],
    ipHash: null,
  });

  await repositories.phase3b.upsertCreditExitPlan({
    workspaceId,
    userId,
    visibility: 'PRIVATE',
    currency: 'BRL',
    monthlyCreditCapCents: 110_000, // R$ 1.100,00 monthly glidepath cap
    targetMonths: 12,
    startMonth: currentMonth,
    ipHash: null,
  });

  // 11. Seed Phase 3C Account Sub-Balloons (pockets — organizational only, ledger balances untouched)
  await repositories.accounts.updateAccount({
    accountId: checking.id,
    userId,
    pockets: [
      {
        name: 'Reserva Imediata',
        allocatedCents: 350_000, // R$ 3.500,00
        targetCents: 500_000, // R$ 5.000,00
        note: 'Colchão operacional na conta corrente para imprevistos do mês',
        sortOrder: 0,
      },
      {
        name: 'Contas do Mês',
        allocatedCents: 420_000, // R$ 4.200,00
        targetCents: 450_000, // R$ 4.500,00
        note: 'Aluguel, condomínio, energia e mercado previstos',
        sortOrder: 1,
      },
      {
        name: 'Viagem',
        allocatedCents: 150_000, // R$ 1.500,00
        targetCents: 600_000, // R$ 6.000,00
        note: 'Reserva mensal para férias de fim de ano',
        sortOrder: 2,
      },
    ],
    ipHash: null,
  });

  await repositories.accounts.updateAccount({
    accountId: emergencyAsset.id,
    userId,
    pockets: [
      {
        name: 'Liquidez Diária 6m',
        allocatedCents: 1_800_000, // R$ 18.000,00
        targetCents: 2_400_000, // R$ 24.000,00
        note: 'Primeiros 6 meses de custo fixo em CDB 100% CDI com resgate D+0',
        sortOrder: 0,
      },
      {
        name: 'Impostos & Seguros Anuais',
        allocatedCents: 1_000_000, // R$ 10.000,00
        targetCents: 1_200_000, // R$ 12.000,00
        note: 'IPTU, IPVA e renovações anuais sem parcelamento',
        sortOrder: 1,
      },
    ],
    ipHash: null,
  });

  await repositories.accounts.updateAccount({
    accountId: familyChecking.id,
    userId,
    pockets: [
      {
        name: 'Casa & Condomínio',
        allocatedCents: 400_000, // R$ 4.000,00
        targetCents: 450_000, // R$ 4.500,00
        note: 'Despesas fixas compartilhadas do mês',
        sortOrder: 0,
      },
      {
        name: 'Fundo Manutenção Anual',
        allocatedCents: 250_000, // R$ 2.500,00
        targetCents: 600_000, // R$ 6.000,00
        note: 'Revisões, reparos e seguros residenciais',
        sortOrder: 1,
      },
    ],
    ipHash: null,
  });

  // 12. Seed Phase 5 Open Finance Brasil Sandbox Connections (Itaú + Mercado Pago)
  const sandboxProvider = openFinanceProviders.sandbox;
  if (sandboxProvider !== undefined && sandboxProvider.isConfigured) {
    // 12a. Itaú Unibanco — Cofrinho CDB Liquidez Diária mapped to Emergency Reserve bucket + 1y plan
    const itauSession = await sandboxProvider.createConnectSession({
      workspaceId,
      userId,
      institutionCode: 'itau',
      consentDays: 365,
    });
    const itauConnId = crypto.randomUUID();
    await repositories.openFinance.createPendingConnection({
      id: itauConnId,
      workspaceId,
      ownerUserId: userId,
      visibility: 'PRIVATE',
      provider: 'sandbox',
      institutionCode: 'itau',
      institutionName: 'Itaú Unibanco',
      externalConsentId: itauSession.externalConsentId,
      consentScopes: [...OPEN_FINANCE_DEFAULT_SCOPES],
      credentialsEncrypted: cryptoService.encrypt(
        JSON.stringify({
          provider: 'sandbox',
          connectToken: itauSession.connectToken,
          externalConsentId: itauSession.externalConsentId,
          consentDays: 365,
        }),
        `of_conn:${workspaceId}:${itauConnId}`,
      ),
      ipHash: null,
    });

    if (itauSession.sandboxItemId !== undefined) {
      const itauSnapshot = await sandboxProvider.fetchConnectionSnapshot({
        externalItemId: itauSession.sandboxItemId,
        institutionCode: 'itau',
        consentDays: 365,
      });
      const itauSynced = await repositories.openFinance.syncConnectionSnapshot({
        connectionId: itauConnId,
        actorUserId: userId,
        snapshot: itauSnapshot,
        credentialsEncrypted: cryptoService.encrypt(
          JSON.stringify({
            provider: 'sandbox',
            externalItemId: itauSnapshot.externalItemId,
            externalConsentId: itauSnapshot.externalConsentId,
            consentDays: 365,
          }),
          `of_conn:${workspaceId}:${itauConnId}`,
        ),
        isInitialCompletion: true,
        eventType: 'ITEM_CREATED',
        externalEventId: `demo-seed-itau-${itauConnId}`,
        payloadHash: crypto.createHash('sha256').update(`demo-itau:${itauConnId}`).digest('hex'),
        ipHash: null,
      });

      const itauReserve = itauSynced.connection.linkedAccounts.find(
        (acct) => acct.externalType === 'RESERVE_BOX',
      );
      if (itauReserve !== undefined) {
        await repositories.openFinance.updateLinkedAccountMapping({
          linkedAccountId: itauReserve.id,
          userId,
          mappedBucketId: emergencyBucketId,
          mappedPlanNoteId: personalPlan1yNote.id,
          mappedPlanHorizon: '1y',
          ipHash: null,
        });
      }
    }

    // 12b. Mercado Pago — Caixinha 105% CDI ready to inspect & remap in UI
    const mpSession = await sandboxProvider.createConnectSession({
      workspaceId,
      userId,
      institutionCode: 'mercado_pago',
      consentDays: 180,
    });
    const mpConnId = crypto.randomUUID();
    await repositories.openFinance.createPendingConnection({
      id: mpConnId,
      workspaceId,
      ownerUserId: userId,
      visibility: 'PRIVATE',
      provider: 'sandbox',
      institutionCode: 'mercado_pago',
      institutionName: 'Mercado Pago',
      externalConsentId: mpSession.externalConsentId,
      consentScopes: [...OPEN_FINANCE_DEFAULT_SCOPES],
      credentialsEncrypted: cryptoService.encrypt(
        JSON.stringify({
          provider: 'sandbox',
          connectToken: mpSession.connectToken,
          externalConsentId: mpSession.externalConsentId,
          consentDays: 180,
        }),
        `of_conn:${workspaceId}:${mpConnId}`,
      ),
      ipHash: null,
    });

    if (mpSession.sandboxItemId !== undefined) {
      const mpSnapshot = await sandboxProvider.fetchConnectionSnapshot({
        externalItemId: mpSession.sandboxItemId,
        institutionCode: 'mercado_pago',
        consentDays: 180,
      });
      await repositories.openFinance.syncConnectionSnapshot({
        connectionId: mpConnId,
        actorUserId: userId,
        snapshot: mpSnapshot,
        credentialsEncrypted: cryptoService.encrypt(
          JSON.stringify({
            provider: 'sandbox',
            externalItemId: mpSnapshot.externalItemId,
            externalConsentId: mpSnapshot.externalConsentId,
            consentDays: 180,
          }),
          `of_conn:${workspaceId}:${mpConnId}`,
        ),
        isInitialCompletion: true,
        eventType: 'ITEM_CREATED',
        externalEventId: `demo-seed-mp-${mpConnId}`,
        payloadHash: crypto.createHash('sha256').update(`demo-mp:${mpConnId}`).digest('hex'),
        ipHash: null,
      });
    }
  }

  // 13. Seed Phase 6A (Stage 11A) Reconciliation, Rules, Profitability Yields, Subscriptions & Rollover Budgets
  const subscriptionsExpense = await repositories.accounts.createAccount({
    workspaceId,
    ownerUserId: userId,
    name: 'Assinaturas Digitais',
    type: 'EXPENSE',
    subtype: 'OPERATING_EXPENSE',
    currency: 'BRL',
    visibility: 'PRIVATE',
  });

  const transportExpense = await repositories.accounts.createAccount({
    workspaceId,
    ownerUserId: userId,
    name: 'Transporte & Mobilidade',
    type: 'EXPENSE',
    subtype: 'OPERATING_EXPENSE',
    currency: 'BRL',
    visibility: 'PRIVATE',
  });

  const yieldIncome = await repositories.accounts.createAccount({
    workspaceId,
    ownerUserId: userId,
    name: 'Rendimentos Financeiros',
    type: 'INCOME',
    subtype: 'OTHER',
    currency: 'BRL',
    visibility: 'PRIVATE',
  });

  const transferOffsetExpense = await repositories.accounts.createAccount({
    workspaceId,
    ownerUserId: userId,
    name: 'Transferências Enviadas (Conciliar)',
    type: 'EXPENSE',
    subtype: 'OTHER',
    currency: 'BRL',
    visibility: 'PRIVATE',
  });

  const transferOffsetIncome = await repositories.accounts.createAccount({
    workspaceId,
    ownerUserId: userId,
    name: 'Transferências Recebidas (Conciliar)',
    type: 'INCOME',
    subtype: 'OTHER',
    currency: 'BRL',
    visibility: 'PRIVATE',
  });

  const phase11LedgerSeeds: ReadonlyArray<{
    readonly key: string;
    readonly date: string;
    readonly description: string;
    readonly category?: string;
    readonly counterparty?: string;
    readonly entries: ReadonlyArray<{
      readonly accountId: string;
      readonly amountCents: number;
      readonly memo: string | null;
    }>;
  }> = [
    // Unreconciled R$ 1.500,00 internal transfer pair ready to confirm (Checking -> CDB Liquidez Diária)
    {
      key: 'demo-phase11-transfer-out-01',
      date: demoAnchorDate(7),
      description: 'PIX Enviado - Aplicação CDB Liquidez Diária',
      entries: [
        { accountId: transferOffsetExpense.id, amountCents: 150_000, memo: 'Saída Pix CDB' },
        { accountId: checking.id, amountCents: -150_000, memo: 'Pix aplicação reserva' },
      ],
    },
    {
      key: 'demo-phase11-transfer-in-01',
      date: demoAnchorDate(7),
      description: 'PIX Recebido - Aplicação CDB Liquidez Diária',
      entries: [
        { accountId: emergencyAsset.id, amountCents: 150_000, memo: 'Entrada Pix CDB' },
        { accountId: transferOffsetIncome.id, amountCents: -150_000, memo: 'Crédito reserva' },
      ],
    },
    // Uncategorized Uber ride ready for rules preview/apply
    {
      key: 'demo-phase11-uber-01',
      date: demoAnchorDate(6),
      description: 'UBER *TRIP Aeroporto Congonhas',
      entries: [
        { accountId: transportExpense.id, amountCents: 6_850, memo: 'Corrida aplicativo' },
        { accountId: checking.id, amountCents: -6_850, memo: 'Débito conta' },
      ],
    },
    // Prior-month grocery spend (R$ 1.250,00 vs R$ 1.600,00 limit -> +R$ 350,00 rollover surplus)
    {
      key: 'demo-phase11-groceries-prev-01',
      date: demoPastMonthDate(1, 12),
      description: 'SUPERMERCADO Pão & Arte Compra Mensal',
      category: 'Alimentação',
      counterparty: 'Supermercado Pão & Arte',
      entries: [
        { accountId: groceriesExpense.id, amountCents: 125_000, memo: 'Compras mês anterior' },
        { accountId: checking.id, amountCents: -125_000, memo: 'Débito' },
      ],
    },
    // Recurring Subscription #1: Cloud Storage Pro with realistic price hike (R$ 34,90 -> R$ 49,90!)
    {
      key: 'demo-phase11-sub-cloud-m2',
      date: demoPastMonthDate(2, 8),
      description: 'PAG*Cloud Storage Pro',
      category: 'Assinaturas',
      counterparty: 'Cloud Storage Pro',
      entries: [
        { accountId: subscriptionsExpense.id, amountCents: 3_490, memo: 'Plano 2TB' },
        { accountId: checking.id, amountCents: -3_490, memo: 'Cobrança recorrente' },
      ],
    },
    {
      key: 'demo-phase11-sub-cloud-m1',
      date: demoPastMonthDate(1, 8),
      description: 'PAG*Cloud Storage Pro',
      category: 'Assinaturas',
      counterparty: 'Cloud Storage Pro',
      entries: [
        { accountId: subscriptionsExpense.id, amountCents: 3_490, memo: 'Plano 2TB' },
        { accountId: checking.id, amountCents: -3_490, memo: 'Cobrança recorrente' },
      ],
    },
    {
      key: 'demo-phase11-sub-cloud-m0',
      date: demoAnchorDate(8),
      description: 'PAG*Cloud Storage Pro',
      category: 'Assinaturas',
      counterparty: 'Cloud Storage Pro',
      entries: [
        { accountId: subscriptionsExpense.id, amountCents: 4_990, memo: 'Reajuste plano 2TB' },
        { accountId: checking.id, amountCents: -4_990, memo: 'Cobrança recorrente' },
      ],
    },
    // Recurring Subscription #2: Streaming Cinema 4K (steady R$ 55,90/mo)
    {
      key: 'demo-phase11-sub-stream-m2',
      date: demoPastMonthDate(2, 14),
      description: 'MP *Streaming Cinema 4K',
      category: 'Assinaturas',
      counterparty: 'Streaming Cinema 4K',
      entries: [
        { accountId: subscriptionsExpense.id, amountCents: 5_590, memo: 'Assinatura 4K' },
        { accountId: checking.id, amountCents: -5_590, memo: 'Cobrança recorrente' },
      ],
    },
    {
      key: 'demo-phase11-sub-stream-m1',
      date: demoPastMonthDate(1, 14),
      description: 'MP *Streaming Cinema 4K',
      category: 'Assinaturas',
      counterparty: 'Streaming Cinema 4K',
      entries: [
        { accountId: subscriptionsExpense.id, amountCents: 5_590, memo: 'Assinatura 4K' },
        { accountId: checking.id, amountCents: -5_590, memo: 'Cobrança recorrente' },
      ],
    },
    {
      key: 'demo-phase11-sub-stream-m0',
      date: demoAnchorDate(14),
      description: 'MP *Streaming Cinema 4K',
      category: 'Assinaturas',
      counterparty: 'Streaming Cinema 4K',
      entries: [
        { accountId: subscriptionsExpense.id, amountCents: 5_590, memo: 'Assinatura 4K' },
        { accountId: checking.id, amountCents: -5_590, memo: 'Cobrança recorrente' },
      ],
    },
    // Realistic monthly investment yields (beats IPCA and tracks ~102% CDI)
    {
      key: 'demo-phase11-yield-m2',
      date: demoPastMonthDate(2, 25),
      description: 'Rendimento Mensal CDB & Tesouro IPCA+',
      entries: [
        { accountId: emergencyAsset.id, amountCents: 31_000, memo: 'Juros CDB 100% CDI' },
        { accountId: fixedIncomeAsset.id, amountCents: 18_500, memo: 'Cupom IPCA+' },
        { accountId: yieldIncome.id, amountCents: -49_500, memo: 'Rendimento carteira' },
      ],
    },
    {
      key: 'demo-phase11-yield-m1',
      date: demoPastMonthDate(1, 25),
      description: 'Rendimento Mensal CDB & Tesouro IPCA+',
      entries: [
        { accountId: emergencyAsset.id, amountCents: 32_200, memo: 'Juros CDB 100% CDI' },
        { accountId: fixedIncomeAsset.id, amountCents: 19_800, memo: 'Cupom IPCA+' },
        { accountId: yieldIncome.id, amountCents: -52_000, memo: 'Rendimento carteira' },
      ],
    },
    {
      key: 'demo-phase11-yield-m0',
      date: demoAnchorDate(18),
      description: 'Rendimento Mensal CDB & Tesouro IPCA+',
      entries: [
        { accountId: emergencyAsset.id, amountCents: 33_500, memo: 'Juros CDB 100% CDI' },
        { accountId: fixedIncomeAsset.id, amountCents: 21_000, memo: 'Cupom IPCA+' },
        { accountId: yieldIncome.id, amountCents: -54_500, memo: 'Rendimento carteira' },
      ],
    },
  ];

  for (const tx of phase11LedgerSeeds) {
    const requestHash = computeTransactionRequestHash({
      workspaceId,
      effectiveDate: tx.date,
      description: tx.description,
      visibility: 'PRIVATE',
      reversalOfTransactionId: null,
      entries: tx.entries,
    });
    const created = await repositories.ledger.createLedgerTransaction({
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
    if (tx.category !== undefined || tx.counterparty !== undefined) {
      await repositories.phase3a.ledgerMetadata.upsertMetadata({
        transactionId: created.transaction.id,
        userId,
        category: tx.category,
        counterparty: tx.counterparty,
        ipHash: null,
      });
    }
  }

  // 2 Active Auto-Categorization Rules
  await repositories.reconciliation.createRule({
    workspaceId,
    ownerUserId: userId,
    visibility: 'PRIVATE',
    name: 'Corridas Uber',
    priority: 10,
    matchField: 'DESCRIPTION',
    matchOperator: 'CONTAINS',
    matchPattern: 'UBER',
    directionFilter: 'OUTFLOW',
    minAmountCents: null,
    maxAmountCents: null,
    targetCategory: 'Transporte',
    targetCounterparty: 'Uber Brasil',
    markAsInternalTransfer: false,
    ipHash: null,
  });

  await repositories.reconciliation.createRule({
    workspaceId,
    ownerUserId: userId,
    visibility: 'PRIVATE',
    name: 'Supermercados & Feira',
    priority: 20,
    matchField: 'DESCRIPTION',
    matchOperator: 'CONTAINS',
    matchPattern: 'SUPERMERCADO',
    directionFilter: 'OUTFLOW',
    minAmountCents: null,
    maxAmountCents: null,
    targetCategory: 'Alimentação',
    targetCounterparty: null,
    markAsInternalTransfer: false,
    ipHash: null,
  });

  // Auto-detect subscriptions and confirm the steady Streaming subscription while keeping Cloud Storage Pro price hike highlighted
  const seededSubs = await repositories.reconciliation.listSubscriptions({
    workspaceId,
    userId,
    includeIgnored: false,
  });
  const streamingSub = seededSubs.subscriptions.find((s) =>
    s.normalizedMerchant.includes('streaming cinema'),
  );
  if (streamingSub !== undefined) {
    await repositories.reconciliation.updateSubscription({
      subscriptionId: streamingSub.id,
      userId,
      status: 'CONFIRMED',
      ipHash: null,
    });
  }

  // 2 Category Budgets (1 with rollover enabled carrying surplus, 1 strict cap without rollover)
  await repositories.reconciliation.upsertBudget({
    workspaceId,
    ownerUserId: userId,
    visibility: 'PRIVATE',
    category: 'Alimentação',
    currency: 'BRL',
    monthlyLimitCents: 160_000, // R$ 1.600,00/mês (+ R$ 350,00 rollover from prior month!)
    rolloverEnabled: true,
    rolloverCapCents: 60_000, // cap R$ 600,00
    effectiveFromMonth: demoPastYearMonth(1),
    isActive: true,
    evaluationMonth: currentMonth,
    ipHash: null,
  });

  await repositories.reconciliation.upsertBudget({
    workspaceId,
    ownerUserId: userId,
    visibility: 'PRIVATE',
    category: 'Moradia',
    currency: 'BRL',
    monthlyLimitCents: 300_000, // R$ 3.000,00/mês vs R$ 3.100,00 spent -> live over-budget alert
    rolloverEnabled: false,
    rolloverCapCents: null,
    effectiveFromMonth: currentMonth,
    isActive: true,
    evaluationMonth: currentMonth,
    ipHash: null,
  });

  // 14. Seed Phase 6B (Stage 11B) Default Payday Rule so R$ 13.500,00 Salary surfaces live on Overview
  await repositories.reconciliation.upsertPaydayRule({
    workspaceId,
    ownerUserId: userId,
    visibility: 'PRIVATE',
    name: 'Salário Mensal',
    matchPattern: 'SALARIO',
    minAmountCents: 500_000, // R$ 5.000,00 minimum threshold
    sourceAccountId: checking.id,
    prioritizeDrift: false,
    isActive: true,
    ipHash: null,
  });

  // 15. Seed Phase 7A (Stage 12A) Living Financial Notes Chips & Family Collaborative Review Inbox
  const seededGoals = await repositories.goals.listGoals({
    workspaceId,
    userId,
    includeInactive: false,
    currentMonth,
  });
  const primaryGoalId = seededGoals.goals[0]?.id ?? null;
  const seededCards = await repositories.cards.listVisibleCards({
    workspaceId,
    userId,
    includeArchived: false,
  });
  const primaryCardId = seededCards[0]?.id ?? null;

  await repositories.phase3a.notes.updateNote({
    noteId: personalPlan1yNote.id,
    userId,
    content: [
      '## Objetivo Central (12 Meses)',
      `Consolidar a reserva de emergência em {{account:${emergencyAsset.id}}} mantendo o patrimônio consolidado em {{networth}} e o balde {{bucket:${emergencyBucketId}}} alinhado ao alvo.`,
      ...(primaryGoalId !== null || primaryCardId !== null
        ? [
            '',
            '## Indicadores Vivos Monitorados',
            ...(primaryGoalId !== null ? [`- Meta ativa acompanhada: {{goal:${primaryGoalId}}}`] : []),
            ...(primaryCardId !== null
              ? [`- Fatura e teto do cartão principal: {{card:${primaryCardId}}}`]
              : []),
          ]
        : []),
      '',
      '## Regras de Aporte',
      '- Transferir R$ 2.000,00 todo dia 02 imediatamente após o crédito do salário',
      '- Direcionar 50% de bônus, 13º e restituição do IRPF para o CDB Liquidez Diária',
      '- Revisar taxa líquida e cobertura FGC a cada 6 meses',
      '',
      '## Checklist de Execução',
      '- [x] Mapear custo fixo mensal essencial (R$ 4.000/mês)',
      '- [x] Atingir os primeiros 6 meses de liquidez (R$ 24.000)',
      '- [ ] Alcançar meta de 12 meses completos (R$ 48.000)',
      '- [ ] Configurar revisão semestral de rentabilidade real',
    ].join('\n'),
  });

  // Family living note with SHARED account & networth chips
  await repositories.phase3a.notes.createNote({
    workspaceId: familyWorkspace.id,
    authorUserId: userId,
    scope: 'family',
    sourceType: 'plan',
    format: 'document',
    horizon: '1y',
    sourceId: null,
    accountId: familyChecking.id,
    category: 'Casa',
    noteDate: demoAnchorDate(7),
    title: 'Ritual Financeiro da Família — Caixa Conjunto',
    content: [
      '## Painel Vivo da Casa',
      `Saldo atual em {{account:${familyChecking.id}}} dentro do patrimônio familiar {{networth}}.`,
      '',
      '## Acordos do Mês',
      '- [x] Revisar compras compartilhadas acima de R$ 300 na caixa Para Revisar',
      '- [ ] Confirmar divisão de manutenção residencial do trimestre',
    ].join('\n'),
    ipHash: null,
  });

  // Family Review Inbox seeded workflow (1 REVIEWED, 1 FLAGGED with partner QUESTION, 1 NEEDS_REVIEW)
  await repositories.collaboration.upsertTransactionReview({
    workspaceId: familyWorkspace.id,
    transactionId: familyOpeningTx.transaction.id,
    userId,
    reviewStatus: 'REVIEWED',
    noteHint: 'Aporte mensal conferido pelos dois',
    ipHash: null,
  });
  await repositories.collaboration.createTransactionComment({
    workspaceId: familyWorkspace.id,
    transactionId: familyOpeningTx.transaction.id,
    authorUserId: userId,
    body: 'Aporte do mês caiu certinho na Conta Conjunta.',
    reactionTag: 'CONFIRMED',
    autoFlagOnQuestion: false,
    ipHash: null,
  });

  await repositories.collaboration.createTransactionComment({
    workspaceId: familyWorkspace.id,
    transactionId: familyGroceriesTx.transaction.id,
    authorUserId: partnerRegistered.user.id,
    body: 'Incluí itens de limpeza e despensa do mês — fechamos como despesa da casa ou dividimos 50/50?',
    reactionTag: 'QUESTION',
    autoFlagOnQuestion: true,
    ipHash: null,
  });

  const familyUtilityEntries = [
    { accountId: familyGroceries.id, amountCents: 38_500, memo: 'Energia & internet residencial' },
    { accountId: familyChecking.id, amountCents: -38_500, memo: 'Débito conta conjunta' },
  ];
  const familyUtilityTx = await repositories.ledger.createLedgerTransaction({
    workspaceId: familyWorkspace.id,
    ownerUserId: userId,
    idempotencyKey: 'demo-family-seed-utility-1',
    requestHash: computeTransactionRequestHash({
      workspaceId: familyWorkspace.id,
      effectiveDate: demoAnchorDate(9),
      description: 'Energia & Fibra Residencial',
      visibility: 'SHARED',
      reversalOfTransactionId: null,
      entries: familyUtilityEntries,
    }),
    effectiveDate: demoAnchorDate(9),
    description: 'Energia & Fibra Residencial',
    visibility: 'SHARED',
    reversalOfTransactionId: null,
    entries: familyUtilityEntries,
  });
  await repositories.phase3a.ledgerMetadata.upsertMetadata({
    transactionId: familyUtilityTx.transaction.id,
    userId,
    category: 'Moradia',
    counterparty: 'Concessionária Energia',
    ipHash: null,
  });

  return {
    repositories,
    openFinanceProviders,
    userId,
    workspaceId,
    familyWorkspaceId: familyWorkspace.id,
  };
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
    WEBAUTHN_RP_ID: process.env['WEBAUTHN_RP_ID'] ?? 'localhost',
    WEBAUTHN_ORIGINS:
      process.env['WEBAUTHN_ORIGINS'] ?? 'http://localhost:5173,http://127.0.0.1:5173',
  });

  const { repositories, openFinanceProviders } = await seedDemoRepositories(env);
  const app = createApp({
    env,
    checkDb: async () => true,
    repositories,
    openFinanceProviders,
    mfaEmailSender: async ({ email, code, purpose }) => {
      console.log(`[qg-financeiro:demo:mfa-email] (${purpose}) -> ${email}: code ${code}`);
    },
    securityAlertHook: async (event) => {
      console.log(
        `[qg-financeiro:demo:security-alert] NEW_DEVICE_LOGIN -> ${event.email} (${event.deviceInfo}, ${event.approxIp ?? 'unknown'})`,
      );
    },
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
