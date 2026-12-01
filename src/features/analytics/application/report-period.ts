import { HttpStatus } from '@nestjs/common';
import { ApplicationException } from '../../../core/common/application.exception';

export const MAX_REPORT_RANGE_DAYS = 366;
export const DEFAULT_REPORT_RANGE_DAYS = 30;

export type ReportQuery = {
  from?: string;
  to?: string;
  timeZone?: string;
  pageIds?: string[];
  businessDayStartHour?: 0 | 21;
};

export type ReportDefaults = {
  defaultDays: number;
  requireStartForEnd?: boolean;
};

export type ReportFilters = {
  from: string;
  to: string;
  timeZone: string;
  pageIds?: string[];
  businessDayStartHour: 0 | 21;
  since: Date;
  until: Date;
};

export function normalizeReportQuery(
  query: ReportQuery,
  now = new Date(),
  defaults: ReportDefaults = { defaultDays: DEFAULT_REPORT_RANGE_DAYS },
): ReportFilters {
  const timeZone = query.timeZone?.trim() || 'Asia/Manila';
  const businessDayStartHour = query.businessDayStartHour ?? 0;
  if (businessDayStartHour !== 0 && businessDayStartHour !== 21) {
    throw invalid('The business-day boundary must be midnight or 9 PM.');
  }
  let today: string;
  try {
    today = businessDateKey(now, timeZone, businessDayStartHour);
  } catch {
    throw invalid('The reporting time zone must be a valid IANA time zone.');
  }

  let to = query.to ?? today;
  let from = query.from;
  if (!isDateOnly(to)) throw invalid('The end date must use YYYY-MM-DD.');
  if (defaults.requireStartForEnd && query.to && !query.from) {
    throw invalid('Give a start date together with the end date.');
  }
  if (to > today) to = today;
  if (from !== undefined && !isDateOnly(from)) {
    throw invalid('The start date must use YYYY-MM-DD.');
  }
  if (!from) from = addDays(to, -(defaults.defaultDays - 1));
  if (from > today) throw invalid('The start date cannot be in the future.');
  if (from > to)
    throw invalid('The start date must be on or before the end date.');
  if (dayDistance(from, to) + 1 > MAX_REPORT_RANGE_DAYS) {
    throw invalid(
      `Choose a date range of at most ${MAX_REPORT_RANGE_DAYS} days.`,
    );
  }

  const since =
    businessDayStartHour === 0
      ? localDateTimeToUtc(from, timeZone, 0, 0, 0)
      : localDateTimeToUtc(addDays(from, -1), timeZone, 21, 0, 1);
  const until =
    businessDayStartHour === 0
      ? localDateTimeToUtc(addDays(to, 1), timeZone, 0, 0, 0)
      : localDateTimeToUtc(to, timeZone, 21, 0, 1);

  return {
    from,
    to,
    timeZone,
    ...(query.pageIds ? { pageIds: [...new Set(query.pageIds)] } : {}),
    businessDayStartHour,
    since,
    until,
  };
}

export function businessDateKey(
  timestamp: Date,
  timeZone: string,
  businessDayStartHour: 0 | 21,
): string {
  const local = dateTimeParts(timestamp, timeZone);
  const localWallClock = Date.UTC(
    local.year,
    local.month - 1,
    local.day,
    local.hour,
    local.minute,
    local.second,
  );
  const shiftSeconds =
    businessDayStartHour === 0 ? 0 : (24 - businessDayStartHour) * 3_600 - 1;
  return new Date(localWallClock + shiftSeconds * 1000)
    .toISOString()
    .slice(0, 10);
}

export function formatDateInTimeZone(value: Date, timeZone: string): string {
  const parts = dateTimeParts(value, timeZone);
  return [
    parts.year,
    String(parts.month).padStart(2, '0'),
    String(parts.day).padStart(2, '0'),
  ].join('-');
}

function invalid(message: string): ApplicationException {
  return new ApplicationException(
    'ANALYTICS_INVALID_PERIOD',
    message,
    HttpStatus.BAD_REQUEST,
  );
}

function isDateOnly(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

function addDays(value: string, days: number): string {
  const [year, month, day] = value.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days))
    .toISOString()
    .slice(0, 10);
}

function dayDistance(from: string, to: string): number {
  const parse = (value: string) => {
    const [year, month, day] = value.split('-').map(Number);
    return Date.UTC(year, month - 1, day);
  };
  return (parse(to) - parse(from)) / 86_400_000;
}

function dateTimeParts(value: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(value);
  const part = (type: string) =>
    Number(parts.find((item) => item.type === type)?.value);
  return {
    year: part('year'),
    month: part('month'),
    day: part('day'),
    hour: part('hour'),
    minute: part('minute'),
    second: part('second'),
  };
}

function localDateTimeToUtc(
  date: string,
  timeZone: string,
  hour: number,
  minute: number,
  second: number,
): Date {
  const [year, month, day] = date.split('-').map(Number);
  const desired = Date.UTC(year, month - 1, day, hour, minute, second);
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  let candidate = desired;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const parts = formatter.formatToParts(new Date(candidate));
    const part = (type: string) =>
      Number(parts.find((item) => item.type === type)?.value);
    const actualLocal = Date.UTC(
      part('year'),
      part('month') - 1,
      part('day'),
      part('hour'),
      part('minute'),
      part('second'),
    );
    const difference = desired - actualLocal;
    if (difference === 0) return new Date(candidate);
    candidate += difference;
  }
  // Midnight can be skipped in a few time zones when DST begins. Find the first
  // representable local instant at or after the boundary with a bounded binary search.
  const localValue = (instant: number) => {
    const parts = formatter.formatToParts(new Date(instant));
    const part = (type: string) =>
      Number(parts.find((item) => item.type === type)?.value);
    return Date.UTC(
      part('year'),
      part('month') - 1,
      part('day'),
      part('hour'),
      part('minute'),
      part('second'),
    );
  };
  let low = desired - 18 * 3_600_000;
  let high = desired + 18 * 3_600_000;
  while (high - low > 1000) {
    const middle = Math.floor((low + high) / 2000) * 1000;
    if (localValue(middle) < desired) low = middle;
    else high = middle;
  }
  if (localValue(high) >= desired) return new Date(high);
  throw invalid('The reporting time-zone boundary could not be resolved.');
}
