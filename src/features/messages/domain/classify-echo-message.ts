export const ECHO_TIMING = {
  adWindowMs: 5_000,
  instantReplyMs: 3_000,
  likelyHumanMs: 20_000,
  clockToleranceMs: 250,
} as const;

export type EchoVerdict = 'automated' | 'likely_human' | 'unknown';
export type EchoClassification = {
  verdict: EchoVerdict;
  confidence: number;
  reasons: string[];
};
type TimedMessage = { sentAt?: Date | null; content?: string | null };

export function isAdEvent(content?: string | null) {
  return /.+ replied to (?:an|your) ad[.!]?$/i.test(content?.trim() ?? '');
}

export function classifyEchoMessage(
  message: TimedMessage & { system?: boolean },
  context: {
    firstInboundText?: TimedMessage | null;
    precedingInbound?: TimedMessage | null;
    precedingSystem?: TimedMessage | null;
  },
): EchoClassification | null {
  if (message.system) return null;
  const unknown = { verdict: 'unknown', confidence: 0, reasons: [] } as const;
  const timed = message.sentAt?.getTime();
  if (timed === undefined || !Number.isFinite(timed))
    return { ...unknown, reasons: ['MISSING_TIMESTAMP'] };
  const adAt = context.precedingSystem?.sentAt?.getTime() ?? NaN;
  const adDelay = timed - adAt;
  if (
    isAdEvent(context.precedingSystem?.content) &&
    adDelay >= 0 &&
    adDelay <= ECHO_TIMING.adWindowMs
  ) {
    return {
      verdict: 'automated',
      confidence: 0.98,
      reasons: ['AD_EVENT_WITHIN_5S'],
    };
  }
  const firstAt = context.firstInboundText?.sentAt?.getTime();
  if (firstAt !== undefined && Number.isFinite(firstAt) && timed <= firstAt) {
    return {
      verdict: 'automated',
      confidence: 0.95,
      reasons: ['PRECEDES_FIRST_INBOUND'],
    };
  }
  if (/^\s*(?:hi|hello)\s+,/i.test(message.content ?? '')) {
    return { ...unknown, reasons: ['UNFILLED_GREETING_PLACEHOLDER'] };
  }
  const nearest = context.precedingInbound?.sentAt?.getTime();
  if (nearest === undefined || !Number.isFinite(nearest))
    return { ...unknown, reasons: ['NO_PRECEDING_INBOUND'] };
  const latency = timed - nearest;
  if (latency >= 0 && latency <= ECHO_TIMING.instantReplyMs) {
    return {
      verdict: 'automated',
      confidence: 0.75,
      reasons: ['SUB_3S_REPLY'],
    };
  }
  if (latency < -ECHO_TIMING.clockToleranceMs)
    return { ...unknown, reasons: ['CLOCK_SKEW'] };
  if (latency > ECHO_TIMING.likelyHumanMs) {
    return {
      verdict: 'likely_human',
      confidence: 0.65,
      reasons: ['LATENCY_OVER_20S'],
    };
  }
  return { ...unknown, reasons: ['AMBIGUOUS_TIMING'] };
}
