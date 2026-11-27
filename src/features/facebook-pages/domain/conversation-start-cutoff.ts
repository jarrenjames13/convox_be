const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const HOUR_MS = 60 * 60 * 1000;

type LocalParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

/** Resolve the inclusive start of a local calendar date to a UTC instant. */
export function resolveConversationCutoff(
  dateOnly: string,
  timeZone: string,
): Date {
  const match = DATE_ONLY_PATTERN.exec(dateOnly);
  if (!match) throw new InvalidConversationStartDateError();

  const [, yearText, monthText, dayText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const wallTime = Date.UTC(year, month - 1, day);
  const dateCheck = new Date(wallTime);
  if (
    dateCheck.getUTCFullYear() !== year ||
    dateCheck.getUTCMonth() + 1 !== month ||
    dateCheck.getUTCDate() !== day
  ) {
    throw new InvalidConversationStartDateError();
  }

  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-US-u-ca-gregory-nu-latn', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    throw new InvalidConversationTimeZoneError();
  }

  const offsets = new Set<number>();
  for (let hours = -36; hours <= 36; hours += 6) {
    const probe = wallTime + hours * HOUR_MS;
    const parts = partsAt(formatter, probe);
    offsets.add(
      Date.UTC(
        parts.year,
        parts.month - 1,
        parts.day,
        parts.hour,
        parts.minute,
        parts.second,
      ) - probe,
    );
  }

  const midnightCandidates = [...offsets]
    .map((offset) => wallTime - offset)
    .filter((timestamp) => {
      const parts = partsAt(formatter, timestamp);
      return (
        parts.year === year &&
        parts.month === month &&
        parts.day === day &&
        parts.hour === 0 &&
        parts.minute === 0 &&
        parts.second === 0
      );
    });

  // Some time zones repeat midnight on a clock change. The earlier instant is
  // the start of the date and keeps the configured date inclusive.
  if (midnightCandidates.length === 0)
    throw new InvalidConversationStartDateError();
  return new Date(Math.min(...midnightCandidates));
}

/** Return the current calendar date in the selected Page time zone. */
export function currentDateInTimeZone(
  timeZone: string,
  now: Date = new Date(),
): string {
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-US-u-ca-gregory-nu-latn', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
  } catch {
    throw new InvalidConversationTimeZoneError();
  }
  const parts = Object.fromEntries(
    formatter.formatToParts(now).map(({ type, value }) => [type, value]),
  );
  return `${parts.year.padStart(4, '0')}-${parts.month}-${parts.day}`;
}

function partsAt(
  formatter: Intl.DateTimeFormat,
  timestamp: number,
): LocalParts {
  const parts = Object.fromEntries(
    formatter
      .formatToParts(new Date(timestamp))
      .map(({ type, value }) => [type, value]),
  );
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

export class InvalidConversationStartDateError extends Error {
  constructor() {
    super('The conversation start date is invalid for the selected time zone.');
    this.name = 'InvalidConversationStartDateError';
  }
}

export class InvalidConversationTimeZoneError extends Error {
  constructor() {
    super('The selected time zone is not a valid IANA time zone.');
    this.name = 'InvalidConversationTimeZoneError';
  }
}

export class FutureConversationStartDateError extends Error {
  constructor() {
    super('The conversation start date cannot be in the future.');
    this.name = 'FutureConversationStartDateError';
  }
}
