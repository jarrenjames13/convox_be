import { isWithinProviderReopenWindow } from './conversation-reopen-window';

describe('isWithinProviderReopenWindow', () => {
  const resolvedAt = new Date('2026-11-26T00:00:00.000Z');
  const receivedAt = new Date('2026-11-27T12:00:00.000Z');
  const reopenWindowMs = 24 * 60 * 60 * 1000;

  it('includes both exact provider-time boundaries', () => {
    expect(
      isWithinProviderReopenWindow({
        resolvedAt,
        providerMessageAt: resolvedAt,
        receivedAt,
        reopenWindowMs,
      }),
    ).toBe(true);
    expect(
      isWithinProviderReopenWindow({
        resolvedAt,
        providerMessageAt: new Date(resolvedAt.getTime() + reopenWindowMs),
        receivedAt,
        reopenWindowMs,
      }),
    ).toBe(true);
  });

  it('rejects messages before resolution, beyond the window, or after receipt time', () => {
    for (const providerMessageAt of [
      new Date(resolvedAt.getTime() - 1),
      new Date(resolvedAt.getTime() + reopenWindowMs + 1),
      new Date(receivedAt.getTime() + 1),
    ]) {
      expect(
        isWithinProviderReopenWindow({
          resolvedAt,
          providerMessageAt,
          receivedAt,
          reopenWindowMs,
        }),
      ).toBe(false);
    }
  });
});
