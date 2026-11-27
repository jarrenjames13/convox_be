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
    ).rejects.toThrow('The Page could not be verified.');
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
    ).rejects.toThrow('The Page could not be verified.');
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
    ).rejects.toThrow('The Page could not be verified.');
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
    ).rejects.toThrow('The Page could not be verified.');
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
          data: [{ id: 'synthetic-app-id', subscribed_fields: ['feed'] }],
        },
      });

    await expect(
      makeChecker().checkPage({
        metaPageId: 'synthetic-page-id',
        accessToken: 'synthetic-page-token',
      }),
    ).rejects.toThrow('The Page could not be verified.');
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
