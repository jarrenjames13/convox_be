import axios from 'axios';
import {
  MetaPageHistoryClient,
  MetaPageHistoryError,
} from './meta-page-history.client';

describe('MetaPageHistoryClient', () => {
  const client = new MetaPageHistoryClient();

  afterEach(() => jest.restoreAllMocks());

  it('requests Page Messenger conversations with a bounded cursor page', async () => {
    const get = jest.spyOn(axios, 'get').mockResolvedValueOnce({
      status: 200,
      headers: {},
      data: { data: [{ id: 'thread-1' }] },
    });

    await expect(
      client.listConversations({
        metaPageId: 'page / one',
        accessToken: 'synthetic-page-token',
        graphApiVersion: 'v26.0',
      }),
    ).resolves.toEqual({ items: [{ id: 'thread-1' }], nextCursor: null });

    expect(get).toHaveBeenCalledWith(
      'https://graph.facebook.com/v26.0/page%20%2F%20one/conversations',
      {
        params: {
          platform: 'MESSENGER',
          fields: 'id,updated_time,participants{id,name}',
          limit: 50,
        },
        headers: { Authorization: 'Bearer synthetic-page-token' },
        timeout: 10_000,
      },
    );
    expect(get.mock.calls[0][0]).not.toContain('synthetic-page-token');
    expect(get.mock.calls[0][1]?.params).not.toHaveProperty('access_token');
  });

  it('requests conversation messages with the required fields and limit', async () => {
    const get = jest.spyOn(axios, 'get').mockResolvedValueOnce({
      status: 200,
      headers: {},
      data: { data: [{ id: 'message-1' }] },
    });

    await client.listMessages({
      conversationId: 'thread/with?reserved=chars',
      accessToken: 'synthetic-page-token',
      graphApiVersion: 'v26.0',
    });

    expect(get).toHaveBeenCalledWith(
      'https://graph.facebook.com/v26.0/thread%2Fwith%3Freserved%3Dchars/messages',
      {
        params: {
          fields:
            'id,created_time,from,to,message,attachments{id,mime_type,name,size,image_data,file_url,video_data},sticker,tags',
          limit: 100,
        },
        headers: { Authorization: 'Bearer synthetic-page-token' },
        timeout: 10_000,
      },
    );
  });

  it('continues with the opaque after cursor and never follows paging.next', async () => {
    const get = jest
      .spyOn(axios, 'get')
      .mockResolvedValueOnce({
        status: 200,
        headers: {},
        data: {
          data: [{ id: 'thread-1' }],
          paging: {
            cursors: { after: 'opaque +/= cursor' },
            next: 'https://attacker.example/not-a-continuation-url',
          },
        },
      })
      .mockResolvedValueOnce({
        status: 200,
        headers: {},
        data: { data: [{ id: 'thread-2' }] },
      });

    const first = await client.listConversations({
      metaPageId: 'page-1',
      accessToken: 'synthetic-page-token',
      graphApiVersion: 'v26.0',
    });
    expect(first.nextCursor).toBe('opaque +/= cursor');

    const second = await client.listConversations({
      metaPageId: 'page-1',
      accessToken: 'synthetic-page-token',
      graphApiVersion: 'v26.0',
      after: first.nextCursor ?? undefined,
    });

    expect(second).toEqual({ items: [{ id: 'thread-2' }], nextCursor: null });
    expect(get).toHaveBeenCalledTimes(2);
    expect(get.mock.calls[1][0]).toBe(
      'https://graph.facebook.com/v26.0/page-1/conversations',
    );
    expect(get.mock.calls[1][1]?.params).toMatchObject({
      after: 'opaque +/= cursor',
    });
    expect(
      get.mock.calls.every(
        ([url]) => !String(url).includes('attacker.example'),
      ),
    ).toBe(true);
  });

  it.each([
    ['missing data', { paging: {} }],
    ['non-array data', { data: {} }],
    ['non-object item', { data: ['thread-1'] }],
    [
      'next page without an after cursor',
      { data: [], paging: { next: 'https://graph.facebook.com/next' } },
    ],
  ])('rejects a malformed response (%s)', async (_description, data) => {
    jest.spyOn(axios, 'get').mockResolvedValueOnce({
      status: 200,
      headers: {},
      data,
    });

    const error = await captureError(
      client.listConversations({
        metaPageId: 'page-1',
        accessToken: 'synthetic-page-token',
        graphApiVersion: 'v26.0',
      }),
    );
    expect(error).toBeInstanceOf(MetaPageHistoryError);
    expect(error).toMatchObject({
      failureKind: 'malformed_response',
      httpStatus: 200,
      graphCode: null,
    });
    expect(error.message).not.toContain('graph.facebook.com');
  });

  it('rejects invalid Graph versions before making a request', async () => {
    const get = jest.spyOn(axios, 'get');
    const error = await captureError(
      client.listConversations({
        metaPageId: 'page-1',
        accessToken: 'synthetic-page-token',
        graphApiVersion: 'v26.0/../../evil',
      }),
    );

    expect(error).toMatchObject({
      failureKind: 'invalid_request',
      httpStatus: null,
    });
    expect(get).not.toHaveBeenCalled();
  });

  it('exposes only safe fields for an ordinary permanent Graph error', async () => {
    jest.spyOn(axios, 'get').mockResolvedValueOnce({
      status: 400,
      headers: {},
      data: {
        error: {
          message: 'secret provider text synthetic-page-token',
          code: 190,
          fbtrace_id: 'raw-provider-trace',
        },
      },
    });

    const error = await captureError(
      client.listConversations({
        metaPageId: 'page-1',
        accessToken: 'synthetic-page-token',
        graphApiVersion: 'v26.0',
      }),
    );

    expect(error).toMatchObject({
      failureKind: 'graph',
      graphCode: 190,
      httpStatus: 400,
      isRateLimited: false,
      isTransient: false,
      retryAfterMs: null,
    });
    expect(error.message).not.toContain('secret provider text');
    expect(error.message).not.toContain('synthetic-page-token');
    expect(error.message).not.toContain('raw-provider-trace');
    expect(Object.keys(error).sort()).toEqual(
      [
        'failureKind',
        'graphCode',
        'httpStatus',
        'isRateLimited',
        'isCursorInvalid',
        'isTransient',
        'name',
        'retryAfterMs',
      ].sort(),
    );
  });

  it('classifies Graph code 100 as a cursor error only for a continuation request', async () => {
    jest
      .spyOn(axios, 'get')
      .mockResolvedValueOnce({
        status: 400,
        headers: {},
        data: { error: { code: 100, message: 'private provider text' } },
      })
      .mockResolvedValueOnce({
        status: 400,
        headers: {},
        data: { error: { code: 100, message: 'private provider text' } },
      });

    const continuationError = await captureError(
      client.listMessages({
        conversationId: 'thread-1',
        accessToken: 'synthetic-page-token',
        graphApiVersion: 'v26.0',
        after: 'opaque-cursor',
      }),
    );
    const initialError = await captureError(
      client.listMessages({
        conversationId: 'thread-1',
        accessToken: 'synthetic-page-token',
        graphApiVersion: 'v26.0',
      }),
    );

    expect(continuationError).toMatchObject({
      graphCode: 100,
      isCursorInvalid: true,
    });
    expect(initialError).toMatchObject({
      graphCode: 100,
      isCursorInvalid: false,
    });
    expect(continuationError.message).not.toContain('private provider text');
  });

  it('marks transient HTTP failures without retaining provider details', async () => {
    jest.spyOn(axios, 'get').mockRejectedValueOnce({
      isAxiosError: true,
      response: {
        status: 503,
        headers: {},
        data: { message: 'raw body should not be retained' },
      },
    });
    jest.spyOn(axios, 'isAxiosError').mockReturnValue(true);

    const error = await captureError(
      client.listMessages({
        conversationId: 'thread-1',
        accessToken: 'synthetic-page-token',
        graphApiVersion: 'v26.0',
      }),
    );

    expect(error).toMatchObject({
      failureKind: 'http',
      httpStatus: 503,
      isRateLimited: false,
      isTransient: true,
    });
    expect(error.message).not.toContain('raw body');
  });

  it.each([4, 17, 32, 613, 80001, 80006])(
    'classifies Graph rate-limit code %s and parses Retry-After',
    async (code) => {
      jest.spyOn(axios, 'get').mockResolvedValueOnce({
        status: 400,
        headers: { 'retry-after': '2' },
        data: { error: { code, message: 'provider text must stay private' } },
      });

      const error = await captureError(
        client.listConversations({
          metaPageId: 'page-1',
          accessToken: 'synthetic-page-token',
          graphApiVersion: 'v26.0',
        }),
      );

      expect(error).toMatchObject({
        graphCode: code,
        httpStatus: 400,
        isRateLimited: true,
        isTransient: true,
        retryAfterMs: 2000,
      });
      expect(error.message).not.toContain('provider text');
    },
  );

  it('classifies HTTP 429 as rate limited and parses an HTTP-date Retry-After', async () => {
    const retryAt = new Date(Date.now() + 5000).toUTCString();
    jest.spyOn(axios, 'get').mockRejectedValueOnce({
      isAxiosError: true,
      response: {
        status: 429,
        headers: { 'Retry-After': retryAt },
        data: { error: { message: 'private message', code: 1 } },
      },
    });
    jest.spyOn(axios, 'isAxiosError').mockReturnValue(true);

    const error = await captureError(
      client.listConversations({
        metaPageId: 'page-1',
        accessToken: 'synthetic-page-token',
        graphApiVersion: 'v26.0',
      }),
    );

    expect(error).toMatchObject({
      failureKind: 'graph',
      httpStatus: 429,
      isRateLimited: true,
      isTransient: true,
    });
    expect(error.retryAfterMs).toBeGreaterThan(0);
    expect(error.retryAfterMs).toBeLessThanOrEqual(5000);
    expect(error.message).not.toContain('private message');
  });

  it('marks network failures transient without exposing Axios error text', async () => {
    jest.spyOn(axios, 'get').mockRejectedValueOnce({
      isAxiosError: true,
      message: 'request included synthetic-page-token',
    });
    jest.spyOn(axios, 'isAxiosError').mockReturnValue(true);

    const error = await captureError(
      client.listConversations({
        metaPageId: 'page-1',
        accessToken: 'synthetic-page-token',
        graphApiVersion: 'v26.0',
      }),
    );

    expect(error).toMatchObject({
      failureKind: 'network',
      httpStatus: null,
      isRateLimited: false,
      isTransient: true,
    });
    expect(error.message).not.toContain('synthetic-page-token');
  });
});

async function captureError(
  promise: Promise<unknown>,
): Promise<MetaPageHistoryError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof MetaPageHistoryError) return error;
    throw error;
  }
  throw new Error('Expected MetaPageHistoryError, but the request succeeded.');
}
