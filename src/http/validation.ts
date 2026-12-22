import { z } from 'zod';
import { fromZodError } from './errors';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const YEAR_MONTH_REGEX = /^(\d{4})-(0[1-9]|1[0-2])$/;

export const uuidSchema = z.string().regex(UUID_REGEX, 'Expected a valid UUID');

export const boundedYearMonthSchema = z
  .string()
  .regex(YEAR_MONTH_REGEX, 'Expected a valid YYYY-MM calendar month')
  .refine((value) => {
    const year = Number(value.slice(0, 4));
    return year >= 1970 && year <= 2100;
  }, 'Month must be between 1970-01 and 2100-12');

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

export function isValidIsoCalendarDate(value: string): boolean {
  const match = ISO_DATE_REGEX.exec(value);
  if (match === null) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) {
    return false;
  }
  return day >= 1 && day <= daysInMonth(year, month);
}

export const isoDateSchema = z
  .string()
  .refine(isValidIsoCalendarDate, 'Expected a valid calendar date in YYYY-MM-DD format');

export const boundedEffectiveDateSchema = isoDateSchema.refine(
  (value) => value >= '1970-01-01' && value <= '2100-12-31',
  'Date must be between 1970-01-01 and 2100-12-31',
);

export function parseWithSchema<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw fromZodError(result.error);
  }
  return result.data;
}
