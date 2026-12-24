import { sanitizeImportFilename } from '../../src/repositories/m5-types';
import {
  expectStatementImportError,
  loadStatementImportModule,
  type ParsedStatementRow,
  type StatementImportModule,
} from '../helpers/domain-loader';

describe('Phase 2 Pure Domain Invariants — Hardened CSV/OFX Statement Import (INV-504..INV-506)', () => {
  let imp: StatementImportModule | undefined;

  beforeAll(() => {
    imp = loadStatementImportModule();
  });

  function getImp(): StatementImportModule {
    return imp ?? loadStatementImportModule();
  }

  describe('Contract Constants & StatementImportError', () => {
    it('exports canonical import bounds and StatementImportError class', () => {
      const mod = getImp();
      expect(mod.MAX_IMPORT_BYTES).toBe(524_288);
      expect(mod.MAX_IMPORT_ROWS).toBe(500);
      expect(mod.MAX_IMPORT_DESCRIPTION_LENGTH).toBe(200);

      const err = new mod.StatementImportError('UNSAFE_IMPORT_PAYLOAD', 'XXE rejected');
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(mod.StatementImportError);
      expect(err.name).toBe('StatementImportError');
      expect(err.code).toBe('UNSAFE_IMPORT_PAYLOAD');
      expect(err.message).toBe('XXE rejected');
    });
  });

  describe('sanitizeImportDescription — CSV Formula Injection Defense (CWE-1236, INV-505)', () => {
    it.each([
      ["formula CMD injection", "=CMD|' /C calc'!A0", "CMD|' /C calc'!A0"],
      ['leading plus', '+1+1', '1+1'],
      ['leading minus', '-2+3', '2+3'],
      ['leading @SUM', '@SUM(A1:A2)', 'SUM(A1:A2)'],
      ['leading tab + equals', '\t=1+1', '1+1'],
      ['leading CR + plus', '\r+2+2', '2+2'],
      ['chained formula triggers', '=+-@Attack', 'Attack'],
      ['spec worked vector with whitespace & CRLF', '  +=-@\tSUM(A1:A9)\r\n', 'SUM(A1:A9)'],
      ['only trigger chars -> empty', '====', ''],
      ['normal description with internal hyphen & plus preserved', 'Pix - Padaria Central + Cafe', 'Pix - Padaria Central + Cafe'],
    ])('neutralizes %s cleanly', (_label, raw, expected) => {
      const mod = getImp();
      expect(mod.sanitizeImportDescription(raw)).toBe(expected);
    });

    it('strips ASCII control characters, collapses whitespace, and caps output to 200 chars', () => {
      const mod = getImp();
      expect(mod.sanitizeImportDescription('Super\u0000mercado\u0007   Central\nLoja 2')).toBe(
        'Supermercado Central Loja 2',
      );
      const longDesc = `Store ${'X'.repeat(300)}`;
      expect(mod.sanitizeImportDescription(longDesc).length).toBeLessThanOrEqual(200);
    });

    it('neutralizes Unicode BOM, ideographic space, zero-width, and bidi formula-injection bypasses (QG-SEC-033)', () => {
      const mod = getImp();

      expect(mod.sanitizeImportDescription('=\uFEFF=CMD|calc')).toBe('CMD|calc');
      expect(mod.sanitizeImportDescription("=\uFEFF=CMD|' /C calc'!A0")).toBe("CMD|' /C calc'!A0");
      expect(mod.sanitizeImportDescription('+\u3000=SUM(1,2)')).toBe('SUM(1,2)');
      expect(mod.sanitizeImportDescription('+\u3000-@\u2003=SUM(A1:A9)')).toBe('SUM(A1:A9)');
      expect(mod.sanitizeImportDescription('\u200B=HYPERLINK(evil)')).toBe('HYPERLINK(evil)');
      expect(mod.sanitizeImportDescription('=\uFEFF+\u3000-\u200B@\u202E')).toBe('');

      const unicodePayloads = [
        '\uFEFF=1+1',
        '\u200B\u200C\u200D+=@CMD|calc',
        '\u202E-=\u3000+HYPERLINK("https://evil.invalid")',
        '\u00A0\u2000\u3000=+-@\uFEFFPayload',
        '\u2060=\u00A0+\u200B-\u3000@Chained',
        '\u00AD\u061C\u2066\u2067\u180E\u115F\uFFA0=+-\u202F\u205F\u2028\u2029@DeepNested',
      ];

      for (const payload of unicodePayloads) {
        const sanitized = mod.sanitizeImportDescription(payload);
        expect(sanitized.length).toBeGreaterThan(0);
        expect(/^[=+\-@\t\r\s\p{Z}]/u.test(sanitized)).toBe(false);
        expect(/[\p{Cf}\p{Cc}]/u.test(sanitized)).toBe(false);
      }
    });

    it('neutralizes dot-shielded, path-traversal, and Unicode-obfuscated filenames in sanitizeImportFilename (QG-SEC-033)', () => {
      expect(sanitizeImportFilename('..=CMD|calc.csv', 'CSV')).toBe('CMD|calc.csv');
      expect(sanitizeImportFilename('.=HYPERLINK(x).csv', 'CSV')).toBe('HYPERLINK(x).csv');
      expect(sanitizeImportFilename('.=.+\uFEFF-\u3000@evil.csv', 'CSV')).toBe('evil.csv');
      expect(sanitizeImportFilename('../../.\u200B=CMD|calc.ofx', 'OFX')).toBe('CMD|calc.ofx');
      expect(sanitizeImportFilename('C:\\fakepath\\..=SUM(1,2).csv', 'CSV')).toBe('SUM(1,2).csv');
      expect(sanitizeImportFilename('...=+-@\uFEFF', 'CSV')).toBe('statement.csv');
      expect(sanitizeImportFilename('...=+-@\u3000', 'OFX')).toBe('statement.ofx');

      const adversarialFilenames: ReadonlyArray<readonly [string, 'CSV' | 'OFX']> = [
        ['..=CMD|calc.csv', 'CSV'],
        ['.=HYPERLINK(evil).csv', 'CSV'],
        ['..+\u3000.-@\u200B=payload.csv', 'CSV'],
        ['/tmp/..=+-@\uFEFFreport.ofx', 'OFX'],
        ['...=+-@', 'CSV'],
      ];

      for (const [rawFilename, format] of adversarialFilenames) {
        const sanitized = sanitizeImportFilename(rawFilename, format);
        expect(sanitized.length).toBeGreaterThan(0);
        expect(/^[=+\-@. \t\r\n\p{Z}]/u.test(sanitized)).toBe(false);
        expect(/[/\\]/.test(sanitized)).toBe(false);
        expect(/[\p{Cf}\p{Cc}]/u.test(sanitized)).toBe(false);
      }
    });
  });

  describe('parseMoneyStringToCents — Pure BigInt BRL & US/OFX Money Parsing (INV-504)', () => {
    it.each([
      ['BRL thousands + comma', '1.234,56', 123_456],
      ['BRL negative', '-450,75', -45_075],
      ['BRL currency prefix', 'R$ 1.200,00', 120_000],
      ['BRL currency prefix + negative', 'R$ -450,75', -45_075],
      ['BRL single cent', '0,01', 1],
      ['BRL accounting parens', '(450,75)', -45_075],
      ['BRL trailing minus', '450,75-', -45_075],
      ['BRL zero', '0,00', 0],
      ['US thousands + dot', '1,234.56', 123_456],
      ['US/OFX negative', '-450.75', -45_075],
      ['US/OFX leading plus', '+100.00', 10_000],
      ['US accounting parens', '(1,234.56)', -123_456],
      ['OFX trailing-zero decimals', '100.5000', 10_050],
      ['US zero', '0.00', 0],
    ])('parses %s (%s) to exact integer cents %d', (_label, raw, expected) => {
      const mod = getImp();
      const parsed = mod.parseMoneyStringToCents(raw);
      expect(parsed).toBe(expected);
      expect(Number.isSafeInteger(parsed)).toBe(true);
      if (expected === 0) {
        expect(Object.is(parsed, 0)).toBe(true);
      }
    });

    it.each([
      ['US sub-cent fraction', '10.125'],
      ['BRL sub-cent fraction', '10,125'],
      ['scientific notation', '1e5'],
      ['non-numeric text', 'not-a-number'],
      ['empty string', ''],
      ['exceeds 10^13 cap', '99999999999999.00'],
    ])('rejects %s (%s) with StatementImportError(INVALID_AMOUNT)', (_label, badRaw) => {
      const mod = getImp();
      expectStatementImportError(
        () => mod.parseMoneyStringToCents(badRaw),
        'INVALID_AMOUNT',
        mod.StatementImportError,
      );
    });
  });

  describe('parseCsvStatement — Delimiters, BOM, Quotes, PT/EN Headers & Bounds (INV-504..INV-506)', () => {
    it('parses semicolon-delimited Brazilian CSV with UTF-8 BOM, accented headers, DD/MM/YYYY, formula neutralization, and skips 0-cent lines', () => {
      const mod = getImp();
      const csv = [
        '\uFEFFData;Descrição;Valor',
        '14/03/2026;SALDO ANTERIOR;0,00',
        '15/03/2026;=CMD|\' /C calc\'!A0;-350,75',
        '15/03/2026;=\uFEFF=CMD|calc;-10,00',
        '15/03/2026;+\u3000=SUM(1,2);-20,00',
        '',
        '16/03/2026;Salário Mensal;R$ 8.000,00',
      ].join('\r\n');

      const rows = mod.parseCsvStatement(csv);
      expect(rows).toEqual([
        {
          effectiveDate: '2026-03-15',
          amountCents: -35_075,
          description: "CMD|' /C calc'!A0",
          fitid: null,
        },
        {
          effectiveDate: '2026-03-15',
          amountCents: -1_000,
          description: 'CMD|calc',
          fitid: null,
        },
        {
          effectiveDate: '2026-03-15',
          amountCents: -2_000,
          description: 'SUM(1,2)',
          fitid: null,
        },
        {
          effectiveDate: '2026-03-16',
          amountCents: 800_000,
          description: 'Salário Mensal',
          fitid: null,
        },
      ]);
    });

    it('parses comma-delimited EN CSV with quoted commas and YYYY-MM-DD dates', () => {
      const mod = getImp();
      const csv = [
        'Date,Description,Amount',
        '2026-03-15,"Coffee, Bakery & Tea",-45.50',
        '2026-03-16,"Client Payment, March",+2500.00',
      ].join('\n');

      const rows = mod.parseCsvStatement(csv);
      expect(rows).toEqual([
        {
          effectiveDate: '2026-03-15',
          amountCents: -4_550,
          description: 'Coffee, Bakery & Tea',
          fitid: null,
        },
        {
          effectiveDate: '2026-03-16',
          amountCents: 250_000,
          description: 'Client Payment, March',
          fitid: null,
        },
      ]);
    });

    it('rejects >500 rows (TOO_MANY_ROWS), >512KB (PAYLOAD_TOO_LARGE), empty statements (EMPTY_STATEMENT), and invalid dates (INVALID_DATE)', () => {
      const mod = getImp();

      const rows501 = [
        'Date,Description,Amount',
        ...Array.from({ length: 501 }, (_, i) => `2026-03-15,Item ${i + 1},-1.00`),
      ].join('\n');
      expectStatementImportError(
        () => mod.parseCsvStatement(rows501),
        'TOO_MANY_ROWS',
        mod.StatementImportError,
      );

      const oversized = `Date,Description,Amount\n2026-03-15,${'A'.repeat(530_000)},-1.00`;
      expectStatementImportError(
        () => mod.parseCsvStatement(oversized),
        'PAYLOAD_TOO_LARGE',
        mod.StatementImportError,
      );

      expectStatementImportError(
        () => mod.parseCsvStatement('Date,Description,Amount\n2026-03-15,Zero Only,0.00\n'),
        'EMPTY_STATEMENT',
        mod.StatementImportError,
      );

      expectStatementImportError(
        () => mod.parseCsvStatement('Date,Description,Amount\n29/02/2026,Impossible Feb,-10.00'),
        'INVALID_DATE',
        mod.StatementImportError,
      );
    });
  });

  describe('parseOfxStatement — SGML v1, XML v2, Zero XXE & Linear O(N) Safety (INV-505)', () => {
    it('parses OFX SGML v1 (unclosed tags) with timezone suffix stripping and formula sanitization', () => {
      const mod = getImp();
      const ofxV1 = [
        'OFXHEADER:100',
        'DATA:OFXSGML',
        '<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>',
        '<STMTTRN>',
        '<TRNTYPE>DEBIT',
        '<DTPOSTED>20261215120000[-3:BRT]',
        '<TRNAMT>-125.40',
        '<FITID>TX-SGML-001',
        '<MEMO>=SUM(A1:A9) Coffee Shop',
        '</STMTTRN>',
        '<STMTTRN>',
        '<TRNTYPE>DEBIT',
        '<DTPOSTED>20261215130000[-3:BRT]',
        '<TRNAMT>-15.00',
        '<FITID>TX-SGML-002',
        '<MEMO>\u200B=HYPERLINK(evil)',
        '</STMTTRN>',
        '<STMTTRN>',
        '<TRNTYPE>OTHER',
        '<DTPOSTED>20261216000000[0:GMT]',
        '<TRNAMT>0.00',
        '<FITID>TX-ZERO',
        '<MEMO>Balance marker',
        '</STMTTRN>',
        '</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>',
      ].join('\n');

      const rows = mod.parseOfxStatement(ofxV1);
      expect(rows).toEqual([
        {
          effectiveDate: '2026-12-15',
          amountCents: -12_540,
          description: 'SUM(A1:A9) Coffee Shop',
          fitid: 'TX-SGML-001',
        },
        {
          effectiveDate: '2026-12-15',
          amountCents: -1_500,
          description: 'HYPERLINK(evil)',
          fitid: 'TX-SGML-002',
        },
      ]);
    });

    it('parses OFX XML v2 (closed tags) accurately', () => {
      const mod = getImp();
      const ofxV2 = `<?xml version="1.0" encoding="UTF-8"?>
        <OFX>
          <BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
            <STMTTRN>
              <TRNTYPE>CREDIT</TRNTYPE>
              <DTPOSTED>20260320090000[-3:BRT]</DTPOSTED>
              <TRNAMT>+5000.00</TRNAMT>
              <FITID>XML-2026-01</FITID>
              <NAME>Salary Transfer</NAME>
            </STMTTRN>
          </BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1>
        </OFX>`;

      const rows = mod.parseOfxStatement(ofxV2);
      expect(rows).toEqual([
        {
          effectiveDate: '2026-03-20',
          amountCents: 500_000,
          description: 'Salary Transfer',
          fitid: 'XML-2026-01',
        },
      ]);
    });

    it.each([
      ['uppercase DOCTYPE + ENTITY', "<!DOCTYPE foo [<!ENTITY xxe SYSTEM 'file:///etc/passwd'>]><OFX></OFX>"],
      ['lowercase doctype', '<!doctype ofx><OFX><STMTTRN></STMTTRN></OFX>'],
      ['mixed-case entity', '<OFX><!EnTiTy bomb "lol"></OFX>'],
    ])('rejects XXE payload (%s) immediately with UNSAFE_IMPORT_PAYLOAD (INV-505)', (_label, payload) => {
      const mod = getImp();
      expectStatementImportError(
        () => mod.parseOfxStatement(payload),
        'UNSAFE_IMPORT_PAYLOAD',
        mod.StatementImportError,
      );
    });

    it('handles pathological ~400KB nested/unclosed OFX AND large ~400KB valid OFX in strictly linear O(N) time without ReDoS stall', () => {
      const mod = getImp();

      // 1. Pathological nested unclosed <STMTTRN> flood fails closed in linear time (< 500ms)
      const pathological =
        '<OFX>' +
        '<STMTTRN><MEMO>unclosed '.repeat(15_000) +
        '<STMTTRN><DTPOSTED>20260315<TRNAMT>-10.00<FITID>OK-1<MEMO>Safe Row</STMTTRN></OFX>';
      expect(Buffer.byteLength(pathological, 'utf8')).toBeLessThan(524_288);

      const startBadMs = Date.now();
      expectStatementImportError(
        () => mod.parseOfxStatement(pathological),
        'MALFORMED_STATEMENT',
        mod.StatementImportError,
      );
      expect(Date.now() - startBadMs).toBeLessThan(500);

      // 2. Large valid ~400KB OFX with 450 blocks parses cleanly in linear time (< 500ms)
      const padding = ' '.repeat(700);
      const validLargeOfx =
        '<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>' +
        Array.from(
          { length: 450 },
          (_, i) =>
            `<STMTTRN><DTPOSTED>20260315<TRNAMT>-10.00<FITID>FIT-${i}<MEMO>Row ${i}${padding}</STMTTRN>`,
        ).join('\n') +
        '</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>';
      expect(Buffer.byteLength(validLargeOfx, 'utf8')).toBeGreaterThan(300_000);
      expect(Buffer.byteLength(validLargeOfx, 'utf8')).toBeLessThan(524_288);

      const startGoodMs = Date.now();
      const rows = mod.parseOfxStatement(validLargeOfx);
      expect(Date.now() - startGoodMs).toBeLessThan(500);
      expect(rows).toHaveLength(450);
    });
  });

  describe('computeRowFingerprint — Deterministic Dedup & Same-Day Multiplicity (INV-506)', () => {
    it('fingerprints OFX by (accountId, fitid) and CSV by (accountId, date, amount, normalizedDesc, occurrenceIndex)', () => {
      const mod = getImp();
      const acctA = '33333333-3333-4333-8333-333333333333';
      const acctB = '44444444-4444-4444-8444-444444444444';

      // OFX fitid fingerprint
      const ofxRow: ParsedStatementRow = {
        effectiveDate: '2026-03-15',
        amountCents: -1_500,
        description: 'Coffee',
        fitid: 'FIT-123',
      };
      const fpOfx1 = mod.computeRowFingerprint(acctA, ofxRow, 0);
      const fpOfx2 = mod.computeRowFingerprint(acctA, { ...ofxRow, description: 'Changed Memo' }, 5);
      const fpOfxOtherAcct = mod.computeRowFingerprint(acctB, ofxRow, 0);

      expect(fpOfx1).toMatch(/^[0-9a-f]{64}$/);
      expect(fpOfx1).toBe(fpOfx2); // fitid dominates regardless of memo/occurrence
      expect(fpOfx1).not.toBe(fpOfxOtherAcct); // scoped per account

      // CSV same-day identical purchases preserve multiplicity via occurrenceIndex
      const csvRow: ParsedStatementRow = {
        effectiveDate: '2026-03-15',
        amountCents: -1_500,
        description: '  Coffee   Shop  ',
        fitid: null,
      };
      const fpCsv0 = mod.computeRowFingerprint(acctA, csvRow, 0);
      const fpCsv1 = mod.computeRowFingerprint(acctA, csvRow, 1);
      const fpCsv0Norm = mod.computeRowFingerprint(
        acctA,
        { ...csvRow, description: 'coffee shop' },
        0,
      );

      expect(fpCsv0).toMatch(/^[0-9a-f]{64}$/);
      expect(fpCsv1).toMatch(/^[0-9a-f]{64}$/);
      expect(fpCsv0).not.toBe(fpCsv1);
      expect(fpCsv0).toBe(fpCsv0Norm);
    });
  });
});
