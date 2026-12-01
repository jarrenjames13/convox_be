import { classifyPageReplySource } from './report-source';

describe('Page reply source classification', () => {
  it('counts only verified Page human replies as human and keeps unknown echoes unattributed', () => {
    expect(classifyPageReplySource(null)).toBe('UNKNOWN');
    expect(classifyPageReplySource({ attachments: [] })).toBe('UNKNOWN');
    expect(classifyPageReplySource({ verifiedHumanReply: true })).toBe(
      'VERIFIED_HUMAN',
    );
    expect(classifyPageReplySource({ verifiedHumanReply: 'true' })).toBe(
      'VERIFIED_HUMAN',
    );
    expect(classifyPageReplySource({ automated: true })).toBe('AUTOMATED');
    expect(classifyPageReplySource({ classification: 'automated' })).toBe(
      'AUTOMATED',
    );
    expect(
      classifyPageReplySource({ verifiedHumanReply: true, automated: true }),
    ).toBe('AUTOMATED');
    expect(
      classifyPageReplySource({
        verifiedHumanReply: true,
        classification: 'AUTOMATED',
      }),
    ).toBe('AUTOMATED');
  });
});
