const MONTH_SHORT_EN = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

export function getTodayIsoDate(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getCurrentYearMonth(): string {
  return getTodayIsoDate().slice(0, 7);
}

export function formatYearMonthLabel(ym: string): string {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(ym);
  if (!match) {
    return ym;
  }
  const year = match[1];
  const monthIdx = Number.parseInt(match[2] ?? '1', 10) - 1;
  const label = MONTH_SHORT_EN[monthIdx] ?? match[2];
  return `${label} ${year}`;
}

export function formatIsoDateShort(isoDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) {
    return isoDate;
  }
  const year = match[1];
  const monthIdx = Number.parseInt(match[2] ?? '1', 10) - 1;
  const day = match[3];
  const label = MONTH_SHORT_EN[monthIdx] ?? match[2];
  return `${day} ${label} ${year}`;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return isLeap ? 29 : 28;
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) {
    return 30;
  }
  return 31;
}

function addMonths(year: number, month: number, delta: number): { year: number; month: number } {
  const total = year * 12 + (month - 1) + delta;
  const nextYear = Math.floor(total / 12);
  const nextMonth = ((total % 12) + 12) % 12 + 1;
  return { year: nextYear, month: nextMonth };
}

function formatClampedDate(year: number, month: number, day: number): string {
  const clamped = Math.min(day, daysInMonth(year, month));
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(clamped).padStart(2, '0')}`;
}

export interface BillingCyclePreview {
  statementMonth: string;
  closingDate: string;
  dueDate: string;
  rolledToNextCycle: boolean;
}

/**
 * Pure calendar preview mirroring Spec 01 resolveBillingCycle (no Date timezone drift).
 */
export function previewFirstBillingCycle(
  purchaseDate: string,
  closingDay: number,
  dueDay: number,
): BillingCyclePreview | null {
  const match = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.exec(purchaseDate);
  if (!match) {
    return null;
  }
  const year = Number.parseInt(match[1] ?? '0', 10);
  const month = Number.parseInt(match[2] ?? '0', 10);
  const day = Number.parseInt(match[3] ?? '0', 10);
  if (day > daysInMonth(year, month)) {
    return null;
  }
  if (closingDay < 1 || closingDay > 31 || dueDay < 1 || dueDay > 31) {
    return null;
  }

  const currentMonthClosing = formatClampedDate(year, month, closingDay);
  const rolledToNextCycle = purchaseDate >= currentMonthClosing;
  const closingYM = rolledToNextCycle ? addMonths(year, month, 1) : { year, month };
  const closingDate = formatClampedDate(closingYM.year, closingYM.month, closingDay);
  const dueYM = dueDay > closingDay ? closingYM : addMonths(closingYM.year, closingYM.month, 1);
  const dueDate = formatClampedDate(dueYM.year, dueYM.month, dueDay);

  return {
    statementMonth: dueDate.slice(0, 7),
    closingDate,
    dueDate,
    rolledToNextCycle,
  };
}
