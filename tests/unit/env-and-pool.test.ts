import { Pool, type PoolClient } from 'pg';
import { ZodError } from 'zod';
import { loadEnv, parseCorsOrigins } from '../../src/config/env';
import { checkDatabaseHealth, closePool, getPool, withTransaction } from '../../src/db/pool';

jest.mock('pg', () => ({
  Pool: jest.fn(),
}));

const VALID_PROD_ENV: Readonly<NodeJS.ProcessEnv> = {
  NODE_ENV: 'production',
  HOST: '0.0.0.0',
  PORT: '8080',
  TRUST_PROXY_HOPS: '1',
  DATABASE_URL: 'postgresql://qg_prod_app:S3cur3_Pr0d-Pass9876@db.internal:5432/qg_financeiro',
  DATABASE_SSL: 'true',
  DATABASE_STATEMENT_TIMEOUT_MS: '5000',
  CORS_ORIGIN: 'https://app.qgfinanceiro.com',
  JWT_SECRET: 'K9#mP2$vL8@nQ5!xR7%tW4^yB6&zC3*fH1',
  JWT_ACCESS_TTL: '15m',
  IAM_ENCRYPTION_KEY: '7c4e91b2a8f5036d2e4a7c9b1f0e3d5a8b6c4e2f1a9d7c5b3e0f8a6d4c2b1e9f',
};

function expectZodPathFailure(fn: () => unknown, expectedField: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err: unknown) {
    caught = err;
  }

  expect(caught).toBeInstanceOf(ZodError);
  const zodErr = caught as ZodError;
  const issuePaths = zodErr.issues.map((issue) => issue.path.join('.'));
  expect(issuePaths).toContain(expectedField);
}

describe('src/config/env.ts — Environment Validation & Production Fail-Closed Guards', () => {
  describe('Non-production defaults', () => {
    it('loads safe local defaults when optional variables are omitted or empty strings', () => {
      const env = loadEnv({
        NODE_ENV: '',
        HOST: '   ',
        PORT: '',
        TRUST_PROXY_HOPS: '',
        DATABASE_SSL: '',
        CORS_ORIGIN: '',
      });

      expect(env.NODE_ENV).toBe('development');
      expect(env.HOST).toBe('127.0.0.1');
      expect(env.PORT).toBe(3_000);
      expect(env.TRUST_PROXY_HOPS).toBe(0);
      expect(env.DATABASE_SSL).toBe(false);
      expect(env.DATABASE_STATEMENT_TIMEOUT_MS).toBe(5_000);
      expect(env.CORS_ORIGIN).toBe('http://localhost:5173');
      expect(env.JWT_ACCESS_TTL).toBe('15m');
      expect(env.DATABASE_URL.startsWith('postgresql://')).toBe(true);
      expect(env.JWT_SECRET.length).toBeGreaterThanOrEqual(32);
    });
  });

  describe('Production fail-closed checks (NODE_ENV=production)', () => {
    it('accepts a fully hardened production configuration', () => {
      const env = loadEnv({ ...VALID_PROD_ENV });

      expect(env.NODE_ENV).toBe('production');
      expect(env.HOST).toBe('0.0.0.0');
      expect(env.PORT).toBe(8_080);
      expect(env.TRUST_PROXY_HOPS).toBe(1);
      expect(env.DATABASE_SSL).toBe(true);
      expect(env.CORS_ORIGIN).toBe('https://app.qgfinanceiro.com');
      expect(env.JWT_SECRET).toBe(VALID_PROD_ENV['JWT_SECRET']);
    });

    it('rejects missing or blank DATABASE_URL in production', () => {
      const withoutDb = { ...VALID_PROD_ENV };
      delete withoutDb['DATABASE_URL'];

      expectZodPathFailure(() => loadEnv(withoutDb), 'DATABASE_URL');
      expectZodPathFailure(() => loadEnv({ ...VALID_PROD_ENV, DATABASE_URL: '   ' }), 'DATABASE_URL');
    });

    it.each([
      ['.env.example qg_dev placeholder', 'postgresql://qg_dev:change_me_local_dev_only@127.0.0.1:5432/qg_financeiro'],
      ['.env.example qg_app placeholder', 'postgresql://qg_app:change_me_local_app_only@127.0.0.1:5432/qg_financeiro'],
      ['local_migrator_only marker', 'postgresql://qg_migrator:local_migrator_only@db.internal:5432/qg_financeiro'],
      ['test_only marker', 'postgresql://qg_app:test_only_password@db.internal:5432/qg_financeiro'],
      ['qg_dev user marker', 'postgresql://qg_dev:Str0ng!Rand0mPass987@db.internal:5432/qg_financeiro'],
      ['non-postgres protocol', 'mysql://qg_prod:Str0ng!Rand0mPass987@db.internal:3306/qg_financeiro'],
      ['malformed URL', 'not-a-valid-database-url'],
    ])('rejects invalid or placeholder DATABASE_URL in production (%s)', (_label, badUrl) => {
      expectZodPathFailure(
        () => loadEnv({ ...VALID_PROD_ENV, DATABASE_URL: badUrl }),
        'DATABASE_URL',
      );
    });

    it('rejects missing or blank JWT_SECRET in production', () => {
      const withoutJwt = { ...VALID_PROD_ENV };
      delete withoutJwt['JWT_SECRET'];

      expectZodPathFailure(() => loadEnv(withoutJwt), 'JWT_SECRET');
      expectZodPathFailure(() => loadEnv({ ...VALID_PROD_ENV, JWT_SECRET: '' }), 'JWT_SECRET');
    });

    it.each([
      ['31 chars (below 32-char minimum)', 'A1!b2@C3#d4$E5%f6^G7&h8*I9(j0)K'],
      ['very short secret', 'short-secret'],
      ['change_me placeholder >= 32 chars', 'change_me_to_a_real_random_secret_1234567890'],
      ['replace_me placeholder >= 32 chars', 'replace_me_production_jwt_key_1234567890abcd'],
      ['dev_only placeholder >= 32 chars', 'dev_only_local_jwt_secret_not_for_prod_01234567'],
      ['your_secret placeholder >= 32 chars', 'your_secret_key_for_signing_tokens_1234567890'],
      ['low-entropy repeated character (>= 32 chars)', 'a'.repeat(48)],
      ['low-entropy < 8 unique characters', 'ab12cd12ab12cd12ab12cd12ab12cd12ab12cd12'],
    ])('rejects weak or placeholder JWT_SECRET in production (%s)', (_label, badSecret) => {
      expectZodPathFailure(
        () => loadEnv({ ...VALID_PROD_ENV, JWT_SECRET: badSecret }),
        'JWT_SECRET',
      );
    });

    it('accepts an exactly 32-character high-entropy JWT_SECRET in production', () => {
      const exact32 = 'A1!b2@C3#d4$E5%f6^G7&h8*I9(j0)Kl';
      expect(exact32).toHaveLength(32);

      const env = loadEnv({ ...VALID_PROD_ENV, JWT_SECRET: exact32 });
      expect(env.JWT_SECRET).toBe(exact32);
    });
  });

  describe('CORS_ORIGIN, DATABASE_SSL & TRUST_PROXY_HOPS validation', () => {
    it.each([
      ['bare wildcard *', '*'],
      ['subdomain wildcard', 'https://*.qgfinanceiro.com'],
      ['wildcard inside comma list', 'https://app.qgfinanceiro.com,*'],
      ['origin with trailing path', 'https://app.qgfinanceiro.com/api'],
      ['origin with trailing slash', 'https://app.qgfinanceiro.com/'],
      ['non-http protocol', 'ftp://app.qgfinanceiro.com'],
      ['malformed origin', 'not-a-url'],
      ['empty entry in comma list', 'https://app.qgfinanceiro.com,'],
    ])('rejects invalid or wildcard CORS_ORIGIN (%s)', (_label, badOrigin) => {
      expectZodPathFailure(
        () => loadEnv({ ...VALID_PROD_ENV, CORS_ORIGIN: badOrigin }),
        'CORS_ORIGIN',
      );
    });

    it('parses single and comma-separated CORS_ORIGIN allowlists via parseCorsOrigins()', () => {
      expect(parseCorsOrigins('https://app.qgfinanceiro.com')).toBe('https://app.qgfinanceiro.com');
      expect(
        parseCorsOrigins('https://app.qgfinanceiro.com, https://admin.qgfinanceiro.com'),
      ).toEqual(['https://app.qgfinanceiro.com', 'https://admin.qgfinanceiro.com']);
    });

    it('coerces DATABASE_SSL boolean strings accurately (including "false" -> false)', () => {
      expect(loadEnv({ ...VALID_PROD_ENV, DATABASE_SSL: 'true' }).DATABASE_SSL).toBe(true);
      expect(loadEnv({ ...VALID_PROD_ENV, DATABASE_SSL: 'TRUE' }).DATABASE_SSL).toBe(true);
      expect(loadEnv({ ...VALID_PROD_ENV, DATABASE_SSL: '1' }).DATABASE_SSL).toBe(true);
      expect(loadEnv({ ...VALID_PROD_ENV, DATABASE_SSL: 'yes' }).DATABASE_SSL).toBe(true);

      expect(loadEnv({ ...VALID_PROD_ENV, DATABASE_SSL: 'false' }).DATABASE_SSL).toBe(false);
      expect(loadEnv({ ...VALID_PROD_ENV, DATABASE_SSL: 'FALSE' }).DATABASE_SSL).toBe(false);
      expect(loadEnv({ ...VALID_PROD_ENV, DATABASE_SSL: '0' }).DATABASE_SSL).toBe(false);
      expect(loadEnv({ ...VALID_PROD_ENV, DATABASE_SSL: 'no' }).DATABASE_SSL).toBe(false);
      expect(loadEnv({ ...VALID_PROD_ENV, DATABASE_SSL: '' }).DATABASE_SSL).toBe(false);

      const withoutSsl = { ...VALID_PROD_ENV };
      delete withoutSsl['DATABASE_SSL'];
      expect(loadEnv(withoutSsl).DATABASE_SSL).toBe(false);

      expectZodPathFailure(
        () => loadEnv({ ...VALID_PROD_ENV, DATABASE_SSL: 'maybe' }),
        'DATABASE_SSL',
      );
      expectZodPathFailure(
        () => loadEnv({ ...VALID_PROD_ENV, DATABASE_SSL: 'enabled' }),
        'DATABASE_SSL',
      );
    });

    it('enforces TRUST_PROXY_HOPS integer bounds [0, 5]', () => {
      expect(loadEnv({ ...VALID_PROD_ENV, TRUST_PROXY_HOPS: '0' }).TRUST_PROXY_HOPS).toBe(0);
      expect(loadEnv({ ...VALID_PROD_ENV, TRUST_PROXY_HOPS: '1' }).TRUST_PROXY_HOPS).toBe(1);
      expect(loadEnv({ ...VALID_PROD_ENV, TRUST_PROXY_HOPS: '5' }).TRUST_PROXY_HOPS).toBe(5);

      expectZodPathFailure(
        () => loadEnv({ ...VALID_PROD_ENV, TRUST_PROXY_HOPS: '-1' }),
        'TRUST_PROXY_HOPS',
      );
      expectZodPathFailure(
        () => loadEnv({ ...VALID_PROD_ENV, TRUST_PROXY_HOPS: '6' }),
        'TRUST_PROXY_HOPS',
      );
      expectZodPathFailure(
        () => loadEnv({ ...VALID_PROD_ENV, TRUST_PROXY_HOPS: '1.5' }),
        'TRUST_PROXY_HOPS',
      );
      expectZodPathFailure(
        () => loadEnv({ ...VALID_PROD_ENV, TRUST_PROXY_HOPS: 'abc' }),
        'TRUST_PROXY_HOPS',
      );
    });
  });
});

describe('src/db/pool.ts — Pool Lifecycle, checkDatabaseHealth & withTransaction', () => {
  let mockPoolConnect: jest.Mock<Promise<PoolClient>, []>;
  let mockPoolQuery: jest.Mock<Promise<unknown>, [string]>;
  let mockPoolOn: jest.Mock<void, [string, (err: Error) => void]>;
  let mockPoolEnd: jest.Mock<Promise<void>, []>;

  function createMockClient(
    queryImpl?: (sql: string) => Promise<unknown>,
  ): {
    readonly client: PoolClient;
    readonly queryMock: jest.Mock<Promise<unknown>, [string]>;
    readonly releaseMock: jest.Mock<void, [boolean | Error | undefined]>;
  } {
    const queryMock = jest.fn<Promise<unknown>, [string]>(
      queryImpl ?? (async () => ({ rows: [], rowCount: 0 })),
    );
    const releaseMock = jest.fn<void, [boolean | Error | undefined]>();

    const client = {
      query: queryMock,
      release: releaseMock,
    } as unknown as PoolClient;

    return { client, queryMock, releaseMock };
  }

  beforeEach(async () => {
    await closePool();

    mockPoolConnect = jest.fn<Promise<PoolClient>, []>();
    mockPoolQuery = jest.fn<Promise<unknown>, [string]>();
    mockPoolOn = jest.fn<void, [string, (err: Error) => void]>();
    mockPoolEnd = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);

    const mockedPoolCtor = jest.mocked(Pool);
    mockedPoolCtor.mockImplementation(
      () =>
        ({
          connect: mockPoolConnect,
          query: mockPoolQuery,
          on: mockPoolOn,
          end: mockPoolEnd,
        }) as unknown as Pool,
    );
  });

  afterEach(async () => {
    await closePool();
  });

  describe('getPool() & closePool()', () => {
    it('attaches an idle-client error listener and reuses the singleton pool until closePool()', async () => {
      const mockedPoolCtor = jest.mocked(Pool);

      const first = getPool();
      const second = getPool();

      expect(first).toBe(second);
      expect(mockedPoolCtor).toHaveBeenCalledTimes(1);
      expect(mockPoolOn).toHaveBeenCalledWith('error', expect.any(Function));

      await closePool();
      expect(mockPoolEnd).toHaveBeenCalledTimes(1);

      getPool();
      expect(mockedPoolCtor).toHaveBeenCalledTimes(2);
    });
  });

  describe('checkDatabaseHealth()', () => {
    it('returns true when SELECT 1 succeeds within timeout', async () => {
      mockPoolQuery.mockResolvedValue({ rows: [{ ok: 1 }] });

      const healthy = await checkDatabaseHealth(500);

      expect(healthy).toBe(true);
      expect(mockPoolQuery).toHaveBeenCalledWith('SELECT 1 AS ok');
    });

    it('returns false without throwing when the database query fails', async () => {
      mockPoolQuery.mockRejectedValue(
        new Error('connection failed: postgresql://qg_app:secret@127.0.0.1:5432/qg_financeiro'),
      );

      const healthy = await checkDatabaseHealth(500);

      expect(healthy).toBe(false);
    });

    it('returns false when the database query exceeds the bounded timeout', async () => {
      mockPoolQuery.mockImplementation(() => new Promise(() => undefined));

      const healthy = await checkDatabaseHealth(100);

      expect(healthy).toBe(false);
    });
  });

  describe('withTransaction()', () => {
    it('executes BEGIN -> callback -> COMMIT and releases client cleanly (release(false))', async () => {
      const { client, queryMock, releaseMock } = createMockClient();
      mockPoolConnect.mockResolvedValue(client);

      const result = await withTransaction(async (txClient) => {
        expect(txClient).toBe(client);
        await txClient.query('INSERT INTO ledger_transactions VALUES ($1)');
        return { transactionId: 'tx-001', committed: true };
      });

      expect(result).toEqual({ transactionId: 'tx-001', committed: true });
      expect(queryMock.mock.calls.map(([sql]) => sql)).toEqual([
        'BEGIN',
        'INSERT INTO ledger_transactions VALUES ($1)',
        'COMMIT',
      ]);
      expect(releaseMock).toHaveBeenCalledTimes(1);
      expect(releaseMock).toHaveBeenCalledWith(false);
    });

    it('executes BEGIN -> callback throw -> ROLLBACK and releases client cleanly (release(false))', async () => {
      const { client, queryMock, releaseMock } = createMockClient();
      mockPoolConnect.mockResolvedValue(client);
      const businessError = new Error('UNBALANCED_LEDGER_ENTRIES');

      await expect(
        withTransaction(async (txClient) => {
          await txClient.query('INSERT INTO ledger_entries VALUES ($1)');
          throw businessError;
        }),
      ).rejects.toBe(businessError);

      expect(queryMock.mock.calls.map(([sql]) => sql)).toEqual([
        'BEGIN',
        'INSERT INTO ledger_entries VALUES ($1)',
        'ROLLBACK',
      ]);
      expect(releaseMock).toHaveBeenCalledTimes(1);
      expect(releaseMock).toHaveBeenCalledWith(false);
    });

    it('rolls back and rethrows when COMMIT fails (e.g. deferred balance trigger violation)', async () => {
      const commitError = new Error('ledger transaction is unbalanced');
      const { client, queryMock, releaseMock } = createMockClient(async (sql) => {
        if (sql === 'COMMIT') {
          throw commitError;
        }
        return { rows: [], rowCount: 0 };
      });
      mockPoolConnect.mockResolvedValue(client);

      await expect(withTransaction(async () => 'should-not-commit')).rejects.toBe(commitError);

      expect(queryMock.mock.calls.map(([sql]) => sql)).toEqual(['BEGIN', 'COMMIT', 'ROLLBACK']);
      expect(releaseMock).toHaveBeenCalledTimes(1);
      expect(releaseMock).toHaveBeenCalledWith(false);
    });

    it('destroys poisoned client (release(true)) and preserves original error when ROLLBACK also fails', async () => {
      const originalError = new Error('statement timeout exceeded');
      const rollbackError = new Error('connection terminated unexpectedly');

      const { client, queryMock, releaseMock } = createMockClient(async (sql) => {
        if (sql === 'ROLLBACK') {
          throw rollbackError;
        }
        return { rows: [], rowCount: 0 };
      });
      mockPoolConnect.mockResolvedValue(client);

      await expect(
        withTransaction(async () => {
          throw originalError;
        }),
      ).rejects.toBe(originalError);

      expect(queryMock.mock.calls.map(([sql]) => sql)).toEqual(['BEGIN', 'ROLLBACK']);
      expect(releaseMock).toHaveBeenCalledTimes(1);
      expect(releaseMock).toHaveBeenCalledWith(true);
    });
  });
});
