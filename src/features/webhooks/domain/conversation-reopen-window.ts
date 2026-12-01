export function isWithinProviderReopenWindow(input: {
  resolvedAt: Date;
  providerMessageAt: Date;
  receivedAt: Date;
  reopenWindowMs: number;
}): boolean {
  const elapsedMs =
    input.providerMessageAt.getTime() - input.resolvedAt.getTime();
  return (
    elapsedMs >= 0 &&
    input.providerMessageAt.getTime() <= input.receivedAt.getTime() &&
    elapsedMs <= input.reopenWindowMs
  );
}
