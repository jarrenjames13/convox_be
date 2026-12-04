import { replyOrigin } from './reply-origin';

describe('replyOrigin', () => {
  it('recognizes a Page post-reply notice as a system message', () => {
    expect(
      replyOrigin({
        senderType: 'PAGE',
        content: 'Sample Contact replied to a post. ',
        metadata: { tags: { data: [{ name: 'source:web' }] } },
      }),
    ).toBe('system');
  });

  it('preserves identical wording sent by the customer', () => {
    expect(
      replyOrigin({
        senderType: 'CUSTOMER',
        content: 'Sample Contact replied to a post.',
        metadata: null,
      }),
    ).toBe('customer');
  });
});
