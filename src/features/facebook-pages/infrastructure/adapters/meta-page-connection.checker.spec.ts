import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { MetaPageConnectionChecker } from './meta-page-connection.checker';

describe('MetaPageConnectionChecker', () => {
  afterEach(() => jest.restoreAllMocks());

  it('validates the app, Page identity, permissions, and subscribed webhook fields', async () => {
    const get = jest.spyOn(axios, 'get');
    get
      .mockResolvedValueOnce({
        data: {
          data: {
            app_id: 'synthetic-app-id',
            is_valid: true,
            expires_at: Math.floor(Date.now() / 1000) + 3600,
            scopes: [
              'pages_manage_metadata',
              'pages_show_list',
              'pages_messaging',
              'pages_read_engagement',
            ],
          },
        },
      })
      .mockResolvedValueOnce({
        data: {
          id: 'synthetic-page-id',
          name: 'Synthetic Page',
          category: 'Community',
        },
      })
      .mockResolvedValueOnce({
        data: {
          data: [
            {
              id: 'synthetic-app-id',
              subscribed_fields: ['messages', 'message_echoes'],
            },
          ],
        },
      });

    await expect(
      makeChecker().checkPage({
        metaPageId: 'synthetic-page-id',
        accessToken: 'synthetic-page-token',
      }),
    ).resolves.toEqual({ name: 'Synthetic Page', category: 'Community' });
    expect(get).toHaveBeenCalledTimes(3);
    expect(get.mock.calls[0][1]?.params).toMatchObject({
      input_token: 'synthetic-page-token',
      access_token: 'synthetic-app-id|synthetic-app-secret',
    });
    expect(get.mock.calls[2][0]).toContain(
      '/synthetic-page-id/subscribed_apps',
    );
  });

  it('rejects a token that belongs to a different Facebook app', async () => {
    jest.spyOn(axios, 'get').mockResolvedValueOnce({
      data: {
        data: {
          app_id: 'different-app',
          is_valid: true,
          scopes: [
            'pages_manage_metadata',
            'pages_messaging',
            'pages_read_engagement',
          ],
        },
      },
    });
    await expect(
      makeChecker().checkPage({
        metaPageId: 'synthetic-page-id',
        accessToken: 'synthetic-page-token',
      }),
    ).rejects.toThrow('The saved Page token belongs to a different Meta app.');
  });

  it('reports an app mismatch when Meta rejects token inspection without exposing the provider error', async () => {
    const get = jest.spyOn(axios, 'get').mockRejectedValueOnce({
      isAxiosError: true,
      response: {
        data: {
          error: {
            message:
              'The App_id in the input_token did not match the Viewing App: synthetic-sensitive-data',
          },
        },
      },
    });

    await expect(
      makeChecker().checkPage({
        metaPageId: 'synthetic-page-id',
        accessToken: 'synthetic-page-token',
      }),
    ).rejects.toMatchObject({
      code: 'FACEBOOK_PAGE_CONNECTION_CHECK_FAILED',
      message:
        'The saved Page token belongs to a different Meta app. Generate a Page token using the Meta app configured in Convox.',
    });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('rejects a token without required Messenger permissions', async () => {
    jest.spyOn(axios, 'get').mockResolvedValueOnce({
      data: {
        data: {
          app_id: 'synthetic-app-id',
          is_valid: true,
          scopes: ['pages_manage_metadata'],
        },
      },
    });
    await expect(
      makeChecker().checkPage({
        metaPageId: 'synthetic-page-id',
        accessToken: 'synthetic-page-token',
      }),
    ).rejects.toThrow(
      'pages_show_list, pages_messaging, pages_read_engagement',
    );
  });

  it('requires pages_show_list to inspect Page webhook subscriptions', async () => {
    jest.spyOn(axios, 'get').mockResolvedValueOnce({
      data: {
        data: {
          app_id: 'synthetic-app-id',
          is_valid: true,
          scopes: [
            'pages_manage_metadata',
            'pages_messaging',
            'pages_read_engagement',
          ],
        },
      },
    });
    await expect(
      makeChecker().checkPage({
        metaPageId: 'synthetic-page-id',
        accessToken: 'synthetic-page-token',
      }),
    ).rejects.toThrow('missing these permissions: pages_show_list.');
  });

  it('rejects a Page identity mismatch before checking the subscription', async () => {
    const get = jest.spyOn(axios, 'get');
    get
      .mockResolvedValueOnce({
        data: {
          data: {
            app_id: 'synthetic-app-id',
            is_valid: true,
            scopes: [
              'pages_manage_metadata',
              'pages_show_list',
              'pages_messaging',
              'pages_read_engagement',
            ],
          },
        },
      })
      .mockResolvedValueOnce({
        data: { id: 'different-page-id', name: 'Other' },
      });

    await expect(
      makeChecker().checkPage({
        metaPageId: 'synthetic-page-id',
        accessToken: 'synthetic-page-token',
      }),
    ).rejects.toThrow('Meta returned different or incomplete Page details.');
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('rejects when this app lacks one of the Page webhooks', async () => {
    jest
      .spyOn(axios, 'get')
      .mockResolvedValueOnce({
        data: {
          data: {
            app_id: 'synthetic-app-id',
            is_valid: true,
            scopes: [
              'pages_manage_metadata',
              'pages_show_list',
              'pages_messaging',
              'pages_read_engagement',
            ],
          },
        },
      })
      .mockResolvedValueOnce({
        data: { id: 'synthetic-page-id', name: 'Synthetic Page' },
      })
      .mockResolvedValueOnce({
        data: {
          data: [{ id: 'synthetic-app-id', subscribed_fields: ['messages'] }],
        },
      });

    await expect(
      makeChecker().checkPage({
        metaPageId: 'synthetic-page-id',
        accessToken: 'synthetic-page-token',
      }),
    ).rejects.toThrow('to these Page webhook events: message_echoes.');
  });
});

function makeChecker() {
  const values: Record<string, string> = {
    META_APP_ID: 'synthetic-app-id',
    META_APP_SECRET: 'synthetic-app-secret',
    META_GRAPH_API_VERSION: 'v26.0',
  };
  const config = {
    get: (key: string) => values[key],
  } as unknown as ConfigService;
  return new MetaPageConnectionChecker(config);
}
