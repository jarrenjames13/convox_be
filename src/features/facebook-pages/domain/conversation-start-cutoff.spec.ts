import {
  currentDateInTimeZone,
  InvalidConversationStartDateError,
  InvalidConversationTimeZoneError,
  resolveConversationCutoff,
} from './conversation-start-cutoff';

describe('resolveConversationCutoff', () => {
  it('reads the current date from the selected time zone', () => {
    const instant = new Date('2026-11-26T16:00:00.000Z');
    expect(currentDateInTimeZone('Asia/Manila', instant)).toBe('2026-11-27');
    expect(currentDateInTimeZone('America/Los_Angeles', instant)).toBe(
      '2026-11-26',
    );
  });

  it('resolves local midnight for time zones east of UTC', () => {
    expect(
      resolveConversationCutoff('2026-01-01', 'Asia/Manila').toISOString(),
    ).toBe('2025-12-31T16:00:00.000Z');
  });

  it('uses the applicable daylight saving offset at local midnight', () => {
    expect(
      resolveConversationCutoff('2026-03-08', 'America/New_York').toISOString(),
    ).toBe('2026-03-08T05:00:00.000Z');
  });

  it('chooses the earlier instant when a zone repeats local midnight', () => {
    expect(
      resolveConversationCutoff('2020-11-01', 'America/Havana').toISOString(),
    ).toBe('2020-11-01T04:00:00.000Z');
  });

  it('rejects malformed and nonexistent local dates', () => {
    expect(() => resolveConversationCutoff('2026-02-30', 'UTC')).toThrow(
      InvalidConversationStartDateError,
    );
    expect(() =>
      resolveConversationCutoff('2026-01-01', 'Mars/Olympus'),
    ).toThrow(InvalidConversationTimeZoneError);
  });
});
