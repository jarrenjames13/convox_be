import { classifyEchoMessage } from './classify-echo-message';

const at = (time: string) => new Date(`2026-12-03T${time}Z`);

describe('classifyEchoMessage', () => {
  it('recognizes the ad greeting before the first customer text', () => {
    expect(
      classifyEchoMessage(
        { sentAt: at('05:43:46') },
        {
          firstInboundText: { sentAt: at('05:43:47') },
          precedingSystem: {
            sentAt: at('05:43:45'),
            content: 'Sample Customer replied to an ad.',
          },
        },
      ),
    ).toMatchObject({ verdict: 'automated', reasons: ['AD_EVENT_WITHIN_5S'] });
  });

  it('keeps a same-second opening greeting out of human reply metrics', () => {
    expect(
      classifyEchoMessage(
        { sentAt: at('08:42:27'), content: 'Hi Kate!' },
        {
          firstInboundText: { sentAt: at('08:42:27') },
        },
      ),
    ).toMatchObject({
      verdict: 'automated',
      reasons: ['PRECEDES_FIRST_INBOUND'],
    });
  });

  it('suggests human review for a later saved reply', () => {
    const inbound = { sentAt: at('00:00:00') };
    expect(
      classifyEchoMessage(
        {
          sentAt: at('08:00:00'),
          content: 'Good morning, anong inquiry po nila?',
        },
        {
          firstInboundText: inbound,
          precedingInbound: inbound,
        },
      ),
    ).toMatchObject({ verdict: 'likely_human', reasons: ['LATENCY_OVER_20S'] });
  });

  it.each(['00:00:14', '00:08:00'])(
    'keeps unfilled templates unknown at %s',
    (time) => {
      const inbound = { sentAt: at('00:00:00') };
      expect(
        classifyEchoMessage(
          { sentAt: at(time), content: 'Hi , for faster response.' },
          {
            firstInboundText: inbound,
            precedingInbound: inbound,
          },
        ),
      ).toMatchObject({
        verdict: 'unknown',
        reasons: ['UNFILLED_GREETING_PLACEHOLDER'],
      });
    },
  );

  it('does not classify system notes', () => {
    expect(
      classifyEchoMessage(
        {
          sentAt: at('05:43:45'),
          content: 'Someone assigned this conversation to an agent.',
          system: true,
        },
        {},
      ),
    ).toBeNull();
  });

  it('handles missing and invalid timestamps', () => {
    for (const sentAt of [null, undefined, new Date(NaN)]) {
      expect(classifyEchoMessage({ sentAt }, {})).toMatchObject({
        verdict: 'unknown',
      });
    }
  });
});
