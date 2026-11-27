import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { MetaFacebookOAuthProvider } from './meta-facebook-oauth.provider';

describe('MetaFacebookOAuthProvider', () => {
  afterEach(() => jest.restoreAllMocks());

  it('builds an authorization URL using the Business Login configuration ID', () => {
    const provider = makeProvider({
      META_FACEBOOK_LOGIN_CONFIG_ID: 'synthetic-config-id',
    });

    const authorizationUrl = new URL(
      provider.createAuthorizationUrl('synthetic-state'),
    );

    expect(authorizationUrl.origin).toBe('https://www.facebook.com');
    expect(authorizationUrl.pathname).toBe('/v26.0/dialog/oauth');
    expect(authorizationUrl.searchParams.get('client_id')).toBe(
      'synthetic-app-id',
    );
    expect(authorizationUrl.searchParams.get('redirect_uri')).toBe(
      'https://api.example.test/api/v1/auth/facebook/callback',
    );
    expect(authorizationUrl.searchParams.get('config_id')).toBe(
      'synthetic-config-id',
    );
    expect(authorizationUrl.searchParams.get('scope')).toBeNull();
  });

  it('uses only public_profile when a Business Login config is absent', () => {
    const authorizationUrl = new URL(
      makeProvider().createAuthorizationUrl('synthetic-state'),
    );
    expect(authorizationUrl.searchParams.get('scope')).toBe('public_profile');
  });

  it('verifies the app and app-scoped user id without requesting email', async () => {
    const get = jest.spyOn(axios, 'get');
    get
      .mockResolvedValueOnce({
        data: { access_token: 'synthetic-provider-token' },
      })
      .mockResolvedValueOnce({
        data: {
          data: {
            app_id: 'synthetic-app-id',
            user_id: 'synthetic-provider-user-id',
            is_valid: true,
            expires_at: Math.floor(Date.now() / 1000) + 600,
          },
        },
      })
      .mockResolvedValueOnce({
        data: { id: 'synthetic-provider-user-id' },
      });

    const result =
      await makeProvider().verifyAuthorizationCode('synthetic-code');

    expect(result).toEqual({
      appId: 'synthetic-app-id',
      providerUserId: 'synthetic-provider-user-id',
    });
    expect(get).toHaveBeenCalledTimes(3);
    expect(get.mock.calls[2][0]).toContain('/me');
    expect(get.mock.calls[2][1]?.params).toMatchObject({ fields: 'id' });
    expect(get.mock.calls[2][1]?.params).not.toHaveProperty('email');
  });

  it('rejects a valid token from another app', async () => {
    jest
      .spyOn(axios, 'get')
      .mockResolvedValueOnce({
        data: { access_token: 'synthetic-provider-token' },
      })
      .mockResolvedValueOnce({
        data: {
          data: {
            app_id: 'different-app-id',
            user_id: 'synthetic-provider-user-id',
            is_valid: true,
          },
        },
      });

    await expect(
      makeProvider().verifyAuthorizationCode('synthetic-code'),
    ).rejects.toThrow('Facebook authorization could not be verified.');
  });

  it.each([
    ['invalid', { is_valid: false }],
    [
      'expired',
      { is_valid: true, expires_at: Math.floor(Date.now() / 1000) - 1 },
    ],
  ])('rejects an %s provider token', async (_label, validation) => {
    const get = jest.spyOn(axios, 'get');
    get
      .mockResolvedValueOnce({
        data: { access_token: 'synthetic-provider-token' },
      })
      .mockResolvedValueOnce({
        data: {
          data: {
            app_id: 'synthetic-app-id',
            user_id: 'synthetic-provider-user-id',
            ...validation,
          },
        },
      });

    await expect(
      makeProvider().verifyAuthorizationCode('synthetic-code'),
    ).rejects.toThrow('Facebook authorization could not be verified.');
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('rejects a /me identity that differs from the debug-token user id', async () => {
    jest
      .spyOn(axios, 'get')
      .mockResolvedValueOnce({
        data: { access_token: 'synthetic-provider-token' },
      })
      .mockResolvedValueOnce({
        data: {
          data: {
            app_id: 'synthetic-app-id',
            user_id: 'synthetic-provider-user-id',
            is_valid: true,
          },
        },
      })
      .mockResolvedValueOnce({
        data: { id: 'different-provider-user-id' },
      });

    await expect(
      makeProvider().verifyAuthorizationCode('synthetic-code'),
    ).rejects.toThrow('Facebook authorization could not be verified.');
  });
});

function makeProvider(overrides: Record<string, string> = {}) {
  const values: Record<string, string> = {
    META_APP_ID: 'synthetic-app-id',
    META_APP_SECRET: 'synthetic-app-secret',
    META_FACEBOOK_LOGIN_REDIRECT_URI:
      'https://api.example.test/api/v1/auth/facebook/callback',
    META_GRAPH_API_VERSION: 'v26.0',
    ...overrides,
  };
  const config = {
    get: (key: string) => values[key],
  } as unknown as ConfigService;
  return new MetaFacebookOAuthProvider(config);
}
