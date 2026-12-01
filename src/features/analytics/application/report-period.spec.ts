import { businessDateKey, normalizeReportQuery } from './report-period';

describe('analytics report period', () => {
  it('clamps future end dates to today in the selected IANA time zone', () => {
    const filters = normalizeReportQuery(
      {
        from: '2026-12-01',
        to: '2026-12-02',
        timeZone: 'Asia/Manila',
      },
      new Date('2026-11-30T17:00:00.000Z'),
    );

    expect(filters.to).toBe('2026-12-01');
    expect(filters.from).toBe('2026-12-01');
  });

  it('uses report-specific defaults and requires a start date for an explicit end date', () => {
    const now = new Date('2026-12-01T12:00:00.000Z');
    const dashboard = normalizeReportQuery({}, now, {
      defaultDays: 7,
      requireStartForEnd: true,
    });
    const pageReport = normalizeReportQuery({}, now, {
      defaultDays: 1,
      requireStartForEnd: true,
    });

    expect(dashboard).toMatchObject({ from: '2026-11-25', to: '2026-12-01' });
    expect(pageReport).toMatchObject({ from: '2026-12-01', to: '2026-12-01' });
    expect(() =>
      normalizeReportQuery({ to: '2026-11-30' }, now, {
        defaultDays: 7,
        requireStartForEnd: true,
      }),
    ).toThrow('Give a start date together with the end date.');
  });

  it('uses inclusive local date ranges and the legacy 9 PM boundary', () => {
    const manila = normalizeReportQuery(
      {
        from: '2026-11-30',
        to: '2026-11-30',
        timeZone: 'Asia/Manila',
        businessDayStartHour: 21,
      },
      new Date('2026-12-01T00:00:00.000Z'),
    );
    const losAngeles = normalizeReportQuery(
      {
        from: '2026-12-01',
        to: '2026-12-01',
        timeZone: 'America/Los_Angeles',
        businessDayStartHour: 21,
      },
      new Date('2026-12-02T12:00:00.000Z'),
    );

    expect(manila.since.toISOString()).toBe('2026-11-29T13:00:01.000Z');
    expect(manila.until.toISOString()).toBe('2026-11-30T13:00:01.000Z');
    expect(losAngeles.since.toISOString()).toBe('2026-12-01T05:00:01.000Z');
    expect(losAngeles.until.toISOString()).toBe('2026-12-02T05:00:01.000Z');
  });

  it('assigns the exact 9 PM boundary to the earlier business day in each zone', () => {
    expect(
      businessDateKey(new Date('2026-11-30T13:00:00.000Z'), 'Asia/Manila', 21),
    ).toBe('2026-11-30');
    expect(
      businessDateKey(new Date('2026-11-30T13:00:01.000Z'), 'Asia/Manila', 21),
    ).toBe('2026-12-01');
    expect(
      businessDateKey(
        new Date('2026-12-02T05:00:00.000Z'),
        'America/Los_Angeles',
        21,
      ),
    ).toBe('2026-12-01');
    expect(
      businessDateKey(
        new Date('2026-12-02T05:00:01.000Z'),
        'America/Los_Angeles',
        21,
      ),
    ).toBe('2026-12-02');
  });

  it('uses the selected business-day boundary to determine today', () => {
    const now = new Date('2026-11-30T13:00:01.000Z');
    const filters = normalizeReportQuery(
      { timeZone: 'Asia/Manila', businessDayStartHour: 21 },
      now,
      { defaultDays: 1 },
    );

    expect(filters).toMatchObject({ from: '2026-12-01', to: '2026-12-01' });
    expect(filters.since.toISOString()).toBe('2026-11-30T13:00:01.000Z');
    expect(filters.until.toISOString()).toBe('2026-12-01T13:00:01.000Z');
  });

  it('uses DST-aware local-midnight boundaries', () => {
    const filters = normalizeReportQuery(
      {
        from: '2025-03-09',
        to: '2025-03-09',
        timeZone: 'America/New_York',
      },
      new Date('2025-03-10T12:00:00.000Z'),
    );

    expect(filters.since.toISOString()).toBe('2025-03-09T05:00:00.000Z');
    expect(filters.until.toISOString()).toBe('2025-03-10T04:00:00.000Z');
  });

  it('rejects invalid dates, time zones, and ranges longer than 366 days', () => {
    expect(() => normalizeReportQuery({ from: '2026-02-30' })).toThrow(
      'The start date must use YYYY-MM-DD.',
    );
    expect(() =>
      normalizeReportQuery({ timeZone: 'Mars/Olympus_Mons' }),
    ).toThrow('The reporting time zone must be a valid IANA time zone.');
    expect(() =>
      normalizeReportQuery({ from: '2025-11-30', to: '2026-12-01' }),
    ).toThrow('Choose a date range of at most 366 days.');
  });
});
