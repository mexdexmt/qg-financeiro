import crypto from 'node:crypto';
import type { IsoDateString } from './billing-cycle';
import type { Cents } from './money';

export const MAX_IMPORT_BYTES = 524_288 as const; // 512 KiB
export const MAX_IMPORT_ROWS = 500 as const;
export const MAX_IMPORT_DESCRIPTION_LENGTH = 200 as const;
export const MAX_IMPORT_ROW_ABS_CENTS = 10_000_000_000_000 as const; // R$ 100 billion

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

export class StatementImportError extends Error {
  public readonly code: StatementImportErrorCode;

  constructor(code: StatementImportErrorCode, message: string) {
    super(message);
    this.name = 'StatementImportError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface ParsedStatementRow {
  /** Valid Gregorian ISO date 'YYYY-MM-DD' within 1970-01-01..2100-12-31. */
  effectiveDate: IsoDateString;
  /** Signed non-zero safe-integer cents (>0 inflow, <0 outflow; 0-cent lines skipped). */
  amountCents: Cents;
  /** Sanitized CWE-1236-safe description (1..200 chars; 'Statement entry' fallback if blank). */
  description: string;
  /** Optional sanitized OFX <FITID> (max 128 chars) or null for CSV. */
  fitid: string | null;
}

const MAX_ABS_CENTS_BIG = BigInt(MAX_IMPORT_ROW_ABS_CENTS);
const FALLBACK_DESCRIPTION = 'Statement entry';
const MAX_FITID_LENGTH = 128;

const DATE_HEADER_ALIASES = new Set([
  'data',
  'date',
  'dt',
  'data lancamento',
  'data movimentacao',
  'effective_date',
]);

const AMOUNT_HEADER_ALIASES = new Set([
  'valor',
  'amount',
  'quantia',
  'valor (r$)',
  'value',
]);

const DESCRIPTION_HEADER_ALIASES = new Set([
  'descricao',
  'description',
  'historico',
  'memo',
  'estabelecimento',
  'lancamento',
  'title',
  'titulo',
]);

const UNICODE_FORMAT_INVISIBLE_RE = /[\p{Cf}\u034F\u180E\u115F\u1160\uFFA0]+/gu;
const UNICODE_WHITESPACE_RE = /[\t\r\n\v\f\p{Z}\s]+/gu;
const UNICODE_CONTROL_RE = /\p{Cc}+/gu;

function isFormulaLeadingChar(ch: string): boolean {
  return (
    ch === '=' ||
    ch === '+' ||
    ch === '-' ||
    ch === '@' ||
    ch === '\t' ||
    ch === '\r' ||
    ch === ' '
  );
}

/**
 * Strips Unicode format/invisible/zero-width/bidi characters (`\p{Cf}`, `\uFEFF`, `\u200B`, etc.)
 * and control chars (`\p{Cc}`), normalizes all Unicode whitespace (`\p{Z}`, `\s`) to single ASCII
 * spaces, repeatedly strips leading whitespace and CSV formula injection triggers (`=`, `+`, `-`, `@`)
 * in a fixed-point loop per CWE-1236, trims, and caps length to MAX_IMPORT_DESCRIPTION_LENGTH (200).
 * Returns '' if no safe characters remain.
 */
export function sanitizeImportDescription(
  raw: string,
  maxLength: number = MAX_IMPORT_DESCRIPTION_LENGTH,
): string {
  if (typeof raw !== 'string' || raw.length === 0) {
    return '';
  }

  let normalized = raw
    .replace(UNICODE_FORMAT_INVISIBLE_RE, '')
    .replace(UNICODE_WHITESPACE_RE, ' ')
    .replace(UNICODE_CONTROL_RE, '')
    .replace(/ +/g, ' ')
    .trim();

  // Fixed-point loop guarantees post-trim can never re-expose a leading formula trigger
  let prev = '';
  while (normalized !== prev) {
    prev = normalized;
    let start = 0;
    while (start < normalized.length && isFormulaLeadingChar(normalized[start]!)) {
      start += 1;
    }
    normalized = normalized.slice(start).trim();
  }

  if (normalized.length === 0) {
    return '';
  }

  return normalized.slice(0, maxLength).trim();
}

function sanitizeFitid(raw: string | null): string | null {
  if (raw === null) {
    return null;
  }
  let cleaned = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      continue;
    }
    cleaned += raw[i]!;
  }
  const trimmed = cleaned.trim().slice(0, MAX_FITID_LENGTH);
  return trimmed.length > 0 ? trimmed : null;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 1:
    case 3:
    case 5:
    case 7:
    case 8:
    case 10:
    case 12:
      return 31;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    case 2:
      return isLeapYear(year) ? 29 : 28;
    default:
      return 0;
  }
}

function buildValidatedIsoDate(year: number, month: number, day: number, raw: string): IsoDateString {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    year < 1970 ||
    year > 2100 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month)
  ) {
    throw new StatementImportError('INVALID_DATE', `Invalid statement date "${raw}"`);
  }

  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function parseCsvDate(raw: string): IsoDateString {
  const trimmed = raw.trim();
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (isoMatch !== null) {
    return buildValidatedIsoDate(
      Number(isoMatch[1]),
      Number(isoMatch[2]),
      Number(isoMatch[3]),
      trimmed,
    );
  }

  const brMatch = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(trimmed);
  if (brMatch !== null) {
    return buildValidatedIsoDate(
      Number(brMatch[3]),
      Number(brMatch[2]),
      Number(brMatch[1]),
      trimmed,
    );
  }

  throw new StatementImportError(
    'INVALID_DATE',
    `Unsupported CSV date format "${trimmed}" (expected DD/MM/YYYY or YYYY-MM-DD)`,
  );
}

function parseOfxDate(raw: string): IsoDateString {
  const trimmed = raw.trim();
  const match = /^(\d{4})(\d{2})(\d{2})/.exec(trimmed);
  if (match === null) {
    throw new StatementImportError('INVALID_DATE', `Invalid OFX DTPOSTED value "${trimmed}"`);
  }

  return buildValidatedIsoDate(
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    trimmed,
  );
}

function stripCurrencySymbol(input: string): string {
  const trimmed = input.trim();
  if (/^r\$/i.test(trimmed)) {
    return trimmed.slice(2).trim();
  }
  if (/^(brl|usd|eur)(?=\s|$|[0-9+-])/i.test(trimmed)) {
    return trimmed.slice(3).trim();
  }
  if (trimmed.startsWith('$')) {
    return trimmed.slice(1).trim();
  }
  return trimmed;
}

function validateThousandsGroups(intWithSeparators: string, sep: string): string {
  const parts = intWithSeparators.split(sep);
  if (parts.length === 0) {
    throw new StatementImportError('INVALID_AMOUNT', `Malformed integer part "${intWithSeparators}"`);
  }
  const first = parts[0]!;
  if (first.length === 0 || first.length > 3 || !/^\d+$/.test(first)) {
    throw new StatementImportError('INVALID_AMOUNT', `Invalid thousands grouping in "${intWithSeparators}"`);
  }
  for (let i = 1; i < parts.length; i += 1) {
    const group = parts[i]!;
    if (group.length !== 3 || !/^\d{3}$/.test(group)) {
      throw new StatementImportError('INVALID_AMOUNT', `Invalid thousands grouping in "${intWithSeparators}"`);
    }
  }
  return parts.join('');
}

function parseFractionalCents(frac: string, raw: string): bigint {
  if (frac.length === 0 || !/^\d+$/.test(frac)) {
    throw new StatementImportError('INVALID_AMOUNT', `Invalid fractional part in amount "${raw}"`);
  }
  if (frac.length === 1) {
    return BigInt(`${frac}0`);
  }
  if (frac.length === 2) {
    return BigInt(frac);
  }
  // Allow trailing zeros (e.g. OFX '100.5000'), reject non-zero sub-cent precision ('10.125')
  for (let i = 2; i < frac.length; i += 1) {
    if (frac[i] !== '0') {
      throw new StatementImportError(
        'INVALID_AMOUNT',
        `Non-zero sub-cent precision is not supported in amount "${raw}"`,
      );
    }
  }
  return BigInt(frac.slice(0, 2));
}

/**
 * Pure string/BigInt money parser (ZERO floats).
 * Supports BRL ('1.234,56', '-450,75', 'R$ 1.200,00', '(450,75)', '450,75-') and
 * US/OFX ('1,234.56', '-450.75', '+100.00', '100.5000' trailing-zero decimals).
 */
export function parseMoneyStringToCents(raw: string): Cents {
  if (typeof raw !== 'string') {
    throw new StatementImportError('INVALID_AMOUNT', 'Amount must be a string');
  }

  let s = raw.replace(/\u00a0/g, ' ').trim();
  if (s.length === 0) {
    throw new StatementImportError('INVALID_AMOUNT', 'Amount string cannot be empty');
  }

  let isNegative = false;
  let hasExplicitSign = false;

  if (s.startsWith('(') || s.endsWith(')')) {
    if (!(s.startsWith('(') && s.endsWith(')'))) {
      throw new StatementImportError('INVALID_AMOUNT', `Unbalanced parentheses in amount "${raw}"`);
    }
    isNegative = true;
    hasExplicitSign = true;
    s = s.slice(1, -1).trim();
  }

  // Strip optional leading currency symbol before sign (e.g. "R$ -450,75")
  s = stripCurrencySymbol(s);

  if (s.startsWith('-') || s.startsWith('+')) {
    if (hasExplicitSign) {
      throw new StatementImportError('INVALID_AMOUNT', `Conflicting signs in amount "${raw}"`);
    }
    isNegative = s.startsWith('-');
    hasExplicitSign = true;
    s = s.slice(1).trim();
  }

  // Strip optional currency symbol after sign (e.g. "-R$ 450,75")
  s = stripCurrencySymbol(s);

  // Strip optional trailing sign (e.g. "450,75-")
  if (s.endsWith('-') || s.endsWith('+')) {
    if (hasExplicitSign) {
      throw new StatementImportError('INVALID_AMOUNT', `Conflicting signs in amount "${raw}"`);
    }
    isNegative = s.endsWith('-');
    hasExplicitSign = true;
    s = s.slice(0, -1).trim();
  }

  if (s.length === 0 || !/^\d[\d.,]*$/.test(s)) {
    throw new StatementImportError('INVALID_AMOUNT', `Invalid monetary string "${raw}"`);
  }
  if (s.endsWith('.') || s.endsWith(',')) {
    throw new StatementImportError('INVALID_AMOUNT', `Trailing separator in amount "${raw}"`);
  }

  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');

  let intDigits: string;
  let fracCents = 0n;

  if (lastComma !== -1 && lastDot !== -1) {
    if (lastComma > lastDot) {
      // BRL format: '.' thousands, ',' decimal
      const firstComma = s.indexOf(',');
      if (firstComma !== lastComma) {
        throw new StatementImportError('INVALID_AMOUNT', `Multiple decimal commas in "${raw}"`);
      }
      intDigits = validateThousandsGroups(s.slice(0, lastComma), '.');
      fracCents = parseFractionalCents(s.slice(lastComma + 1), raw);
    } else {
      // US/OFX format: ',' thousands, '.' decimal
      const firstDot = s.indexOf('.');
      if (firstDot !== lastDot) {
        throw new StatementImportError('INVALID_AMOUNT', `Multiple decimal dots in "${raw}"`);
      }
      intDigits = validateThousandsGroups(s.slice(0, lastDot), ',');
      fracCents = parseFractionalCents(s.slice(lastDot + 1), raw);
    }
  } else if (lastComma !== -1) {
    const firstComma = s.indexOf(',');
    if (firstComma !== lastComma) {
      // Multiple commas: US thousands-grouped whole number (e.g., 1,234,567)
      intDigits = validateThousandsGroups(s, ',');
    } else {
      // Single comma: BRL decimal separator
      intDigits = s.slice(0, lastComma);
      if (!/^\d+$/.test(intDigits)) {
        throw new StatementImportError('INVALID_AMOUNT', `Invalid integer digits in "${raw}"`);
      }
      fracCents = parseFractionalCents(s.slice(lastComma + 1), raw);
    }
  } else if (lastDot !== -1) {
    const firstDot = s.indexOf('.');
    if (firstDot !== lastDot) {
      // Multiple dots: BRL thousands-grouped whole number (e.g., 1.234.567)
      intDigits = validateThousandsGroups(s, '.');
    } else {
      // Single dot: US/OFX decimal separator (rejects sub-cent e.g. '10.125')
      intDigits = s.slice(0, lastDot);
      if (!/^\d+$/.test(intDigits)) {
        throw new StatementImportError('INVALID_AMOUNT', `Invalid integer digits in "${raw}"`);
      }
      fracCents = parseFractionalCents(s.slice(lastDot + 1), raw);
    }
  } else {
    intDigits = s;
  }

  const absCents = BigInt(intDigits) * 100n + fracCents;
  if (absCents > MAX_ABS_CENTS_BIG) {
    throw new StatementImportError(
      'INVALID_AMOUNT',
      `Amount "${raw}" exceeds maximum supported magnitude`,
    );
  }

  if (absCents === 0n) {
    return 0;
  }

  const signed = isNegative ? -absCents : absCents;
  return Number(signed);
}

function assertImportSizeWithinLimit(content: string): void {
  if (typeof content !== 'string') {
    throw new StatementImportError('MALFORMED_STATEMENT', 'Statement content must be a string');
  }
  if (Buffer.byteLength(content, 'utf8') > MAX_IMPORT_BYTES) {
    throw new StatementImportError(
      'PAYLOAD_TOO_LARGE',
      `Statement content exceeds maximum allowed size of ${MAX_IMPORT_BYTES} bytes`,
    );
  }
}

function normalizeHeaderCell(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function detectCsvDelimiter(content: string): ',' | ';' {
  let inQuotes = false;
  let commaCount = 0;
  let semicolonCount = 0;
  let sawNonWhitespace = false;

  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i]!;
    if (ch === '"') {
      if (inQuotes && content[i + 1] === '"') {
        i += 1;
        continue;
      }
      inQuotes = !inQuotes;
      sawNonWhitespace = true;
      continue;
    }

    if (!inQuotes && (ch === '\n' || ch === '\r')) {
      if (sawNonWhitespace) {
        break;
      }
      continue;
    }

    if (ch !== ' ' && ch !== '\t') {
      sawNonWhitespace = true;
    }

    if (!inQuotes) {
      if (ch === ',') {
        commaCount += 1;
      } else if (ch === ';') {
        semicolonCount += 1;
      }
    }
  }

  if (commaCount === 0 && semicolonCount === 0) {
    throw new StatementImportError(
      'MALFORMED_STATEMENT',
      'Unable to detect CSV delimiter (expected "," or ";")',
    );
  }

  return semicolonCount > commaCount ? ';' : ',';
}

function parseCsvRecords(content: string, delimiter: ',' | ';'): string[][] {
  const records: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let fieldStart = true;

  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i]!;

    if (inQuotes) {
      if (ch === '"') {
        if (content[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && fieldStart) {
      inQuotes = true;
      fieldStart = false;
      continue;
    }

    if (ch === delimiter) {
      row.push(field);
      field = '';
      fieldStart = true;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && content[i + 1] === '\n') {
        i += 1;
      }
      row.push(field);
      field = '';
      fieldStart = true;
      if (row.some((cell) => cell.trim().length > 0)) {
        records.push(row);
      }
      row = [];
      continue;
    }

    field += ch;
    fieldStart = false;
  }

  if (inQuotes) {
    throw new StatementImportError('MALFORMED_STATEMENT', 'Unclosed quoted field in CSV statement');
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.trim().length > 0)) {
      records.push(row);
    }
  }

  return records;
}

/**
 * Parses CSV bank statements (auto-detecting ',' or ';' delimiter, stripping UTF-8 BOM,
 * matching PT/EN headers case- and accent-insensitively, skipping blank and 0-cent rows,
 * enforcing <= 512 KB and 1..500 non-zero rows).
 */
export function parseCsvStatement(content: string): ParsedStatementRow[] {
  assertImportSizeWithinLimit(content);

  const normalizedContent = content.startsWith('\uFEFF') ? content.slice(1) : content;
  if (normalizedContent.trim().length === 0) {
    throw new StatementImportError('EMPTY_STATEMENT', 'CSV statement is empty');
  }

  const delimiter = detectCsvDelimiter(normalizedContent);
  const records = parseCsvRecords(normalizedContent, delimiter);
  if (records.length === 0) {
    throw new StatementImportError('EMPTY_STATEMENT', 'CSV statement is empty');
  }

  const headerRow = records[0]!;
  let dateIdx = -1;
  let amountIdx = -1;
  let descIdx = -1;

  for (let i = 0; i < headerRow.length; i += 1) {
    const header = normalizeHeaderCell(headerRow[i]!);
    if (dateIdx === -1 && DATE_HEADER_ALIASES.has(header)) {
      dateIdx = i;
    } else if (amountIdx === -1 && AMOUNT_HEADER_ALIASES.has(header)) {
      amountIdx = i;
    } else if (descIdx === -1 && DESCRIPTION_HEADER_ALIASES.has(header)) {
      descIdx = i;
    }
  }

  if (dateIdx === -1 || amountIdx === -1 || descIdx === -1) {
    throw new StatementImportError(
      'MALFORMED_STATEMENT',
      'CSV header must include date, amount, and description columns',
    );
  }

  const requiredCols = Math.max(dateIdx, amountIdx, descIdx) + 1;
  const rows: ParsedStatementRow[] = [];

  for (let i = 1; i < records.length; i += 1) {
    const cols = records[i]!;
    if (cols.length < requiredCols) {
      throw new StatementImportError(
        'MALFORMED_STATEMENT',
        `CSV row ${i + 1} has fewer columns than required (${cols.length} < ${requiredCols})`,
      );
    }

    const effectiveDate = parseCsvDate(cols[dateIdx]!);
    const amountCents = parseMoneyStringToCents(cols[amountIdx]!);

    // BR-505: Skip informational 0-cent rows cleanly
    if (amountCents === 0) {
      continue;
    }

    const sanitizedDesc = sanitizeImportDescription(cols[descIdx]!);
    const description = sanitizedDesc.length > 0 ? sanitizedDesc : FALLBACK_DESCRIPTION;

    rows.push({
      effectiveDate,
      amountCents,
      description,
      fitid: null,
    });

    if (rows.length > MAX_IMPORT_ROWS) {
      throw new StatementImportError(
        'TOO_MANY_ROWS',
        `Statement exceeds maximum allowed limit of ${MAX_IMPORT_ROWS} rows`,
      );
    }
  }

  if (rows.length === 0) {
    throw new StatementImportError(
      'EMPTY_STATEMENT',
      'CSV statement contains no non-zero transactions',
    );
  }

  return rows;
}

function decodeBasicXmlEntities(raw: string): string {
  if (!raw.includes('&')) {
    return raw;
  }
  return raw
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractOfxTag(block: string, upperBlock: string, tagName: string): string | null {
  const openTag = `<${tagName}>`;
  const startIdx = upperBlock.indexOf(openTag);
  if (startIdx === -1) {
    return null;
  }

  const valueStart = startIdx + openTag.length;
  let valueEnd = block.length;

  const closeTag = `</${tagName}>`;
  const closeIdx = upperBlock.indexOf(closeTag, valueStart);
  if (closeIdx !== -1 && closeIdx < valueEnd) {
    valueEnd = closeIdx;
  }

  // In SGML v1, tags may be unclosed and terminated by the next '<' or newline
  for (let i = valueStart; i < valueEnd; i += 1) {
    const ch = block[i]!;
    if (ch === '<' || ch === '\r' || ch === '\n') {
      valueEnd = i;
      break;
    }
  }

  const extracted = decodeBasicXmlEntities(block.slice(valueStart, valueEnd)).trim();
  return extracted.length > 0 ? extracted : null;
}

/**
 * Parses OFX SGML v1 (unclosed tags) and OFX XML v2 (closed tags) bank statements.
 * Security: rejects > 512 KB, rejects <!DOCTYPE / <!ENTITY (case-insensitive) immediately
 * with UNSAFE_IMPORT_PAYLOAD, and scans <STMTTRN> blocks in strictly linear O(N) time.
 */
export function parseOfxStatement(content: string): ParsedStatementRow[] {
  assertImportSizeWithinLimit(content);

  const normalizedContent = content.startsWith('\uFEFF') ? content.slice(1) : content;
  if (normalizedContent.trim().length === 0) {
    throw new StatementImportError('EMPTY_STATEMENT', 'OFX statement is empty');
  }

  const upperContent = normalizedContent.toUpperCase();
  if (upperContent.includes('<!DOCTYPE') || upperContent.includes('<!ENTITY')) {
    throw new StatementImportError(
      'UNSAFE_IMPORT_PAYLOAD',
      'OFX payload contains forbidden DTD or ENTITY declarations',
    );
  }

  const hasOfxRoot = upperContent.includes('<OFX');
  const firstTrn = upperContent.indexOf('<STMTTRN>');
  if (!hasOfxRoot && firstTrn === -1) {
    throw new StatementImportError(
      'MALFORMED_STATEMENT',
      'Invalid OFX statement: missing <OFX> or <STMTTRN> structure',
    );
  }

  if (firstTrn === -1) {
    throw new StatementImportError(
      'EMPTY_STATEMENT',
      'OFX statement contains no <STMTTRN> transactions',
    );
  }

  const rows: ParsedStatementRow[] = [];
  let cursor = 0;

  while (cursor < upperContent.length) {
    const startIdx = upperContent.indexOf('<STMTTRN>', cursor);
    if (startIdx === -1) {
      break;
    }

    const bodyStart = startIdx + '<STMTTRN>'.length;
    const endIdx = upperContent.indexOf('</STMTTRN>', bodyStart);
    if (endIdx === -1) {
      throw new StatementImportError('MALFORMED_STATEMENT', 'Unclosed <STMTTRN> block in OFX');
    }

    const nestedIdx = upperContent.indexOf('<STMTTRN>', bodyStart);
    if (nestedIdx !== -1 && nestedIdx < endIdx) {
      throw new StatementImportError('MALFORMED_STATEMENT', 'Nested <STMTTRN> block in OFX');
    }

    const block = normalizedContent.slice(bodyStart, endIdx);
    const upperBlock = upperContent.slice(bodyStart, endIdx);
    cursor = endIdx + '</STMTTRN>'.length;

    const rawDate = extractOfxTag(block, upperBlock, 'DTPOSTED');
    if (rawDate === null) {
      throw new StatementImportError('INVALID_DATE', 'Missing <DTPOSTED> inside <STMTTRN>');
    }
    const effectiveDate = parseOfxDate(rawDate);

    const rawAmount = extractOfxTag(block, upperBlock, 'TRNAMT');
    if (rawAmount === null) {
      throw new StatementImportError('INVALID_AMOUNT', 'Missing <TRNAMT> inside <STMTTRN>');
    }
    const amountCents = parseMoneyStringToCents(rawAmount);

    // BR-505: Skip 0-cent informational OFX entries cleanly
    if (amountCents === 0) {
      continue;
    }

    const rawName = extractOfxTag(block, upperBlock, 'NAME');
    const rawMemo = extractOfxTag(block, upperBlock, 'MEMO');
    const rawFitid = extractOfxTag(block, upperBlock, 'FITID');

    let combinedDesc = '';
    if (rawName !== null && rawMemo !== null) {
      const lowerName = rawName.toLowerCase();
      const lowerMemo = rawMemo.toLowerCase();
      if (lowerMemo.includes(lowerName)) {
        combinedDesc = rawMemo;
      } else if (lowerName.includes(lowerMemo)) {
        combinedDesc = rawName;
      } else {
        combinedDesc = `${rawName} - ${rawMemo}`;
      }
    } else {
      combinedDesc = rawName ?? rawMemo ?? '';
    }

    const sanitizedDesc = sanitizeImportDescription(combinedDesc);
    const description = sanitizedDesc.length > 0 ? sanitizedDesc : FALLBACK_DESCRIPTION;

    rows.push({
      effectiveDate,
      amountCents,
      description,
      fitid: sanitizeFitid(rawFitid),
    });

    if (rows.length > MAX_IMPORT_ROWS) {
      throw new StatementImportError(
        'TOO_MANY_ROWS',
        `Statement exceeds maximum allowed limit of ${MAX_IMPORT_ROWS} rows`,
      );
    }
  }

  if (rows.length === 0) {
    throw new StatementImportError(
      'EMPTY_STATEMENT',
      'OFX statement contains no non-zero transactions',
    );
  }

  return rows;
}

/**
 * Computes deterministic 64-lowercase-hex SHA-256 deduplication fingerprint.
 */
export function computeRowFingerprint(
  accountId: string,
  row: ParsedStatementRow,
  occurrenceIndex: number,
): string {
  const trimmedFitid = row.fitid !== null ? row.fitid.trim() : '';
  if (trimmedFitid.length > 0) {
    return crypto
      .createHash('sha256')
      .update(`ofx:${accountId}:${trimmedFitid}`, 'utf8')
      .digest('hex');
  }

  const normalizedDesc = row.description.trim().toLowerCase().replace(/\s+/g, ' ');
  return crypto
    .createHash('sha256')
    .update(
      `row:${accountId}:${row.effectiveDate}:${row.amountCents}:${normalizedDesc}:${occurrenceIndex}`,
      'utf8',
    )
    .digest('hex');
}
