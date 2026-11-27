import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import type {
  FacebookOAuthProvider,
  VerifiedFacebookIdentity,
} from '../../application/facebook-oauth-provider.port';

interface TokenExchangeResponse {
  access_token?: string;
}

interface DebugTokenResponse {
  data?: {
    app_id?: string;
    user_id?: string;
    is_valid?: boolean;
    expires_at?: number;
  };
}

interface FacebookMeResponse {
  id?: string;
}

const REQUEST_TIMEOUT_MS = 10_000;

@Injectable()
export class MetaFacebookOAuthProvider implements FacebookOAuthProvider {
  constructor(private readonly config: ConfigService) {}

  getAppId(): string | null {
    return this.config.get<string>('META_APP_ID') ?? null;
  }

  createAuthorizationUrl(state: string): string {
    const appId = this.config.get<string>('META_APP_ID');
    const appSecret = this.config.get<string>('META_APP_SECRET');
    const redirectUri = this.config.get<string>(
      'META_FACEBOOK_LOGIN_REDIRECT_URI',
    );
    if (!appId || !appSecret || !redirectUri)
      throw new ServiceUnavailableException('Facebook sign-in is unavailable.');

    const version =
      this.config.get<string>('META_GRAPH_API_VERSION') ?? 'v26.0';
    const configId = this.config.get<string>('META_FACEBOOK_LOGIN_CONFIG_ID');
    const authorizationUrl = new URL(
      `https://www.facebook.com/${version}/dialog/oauth`,
    );
    authorizationUrl.searchParams.set('client_id', appId);
    authorizationUrl.searchParams.set('redirect_uri', redirectUri);
    authorizationUrl.searchParams.set('response_type', 'code');
    authorizationUrl.searchParams.set('state', state);
    if (configId) {
      authorizationUrl.searchParams.set('config_id', configId);
    } else {
      authorizationUrl.searchParams.set('scope', 'public_profile');
    }
    return authorizationUrl.toString();
  }

  async verifyAuthorizationCode(
    code: string,
  ): Promise<VerifiedFacebookIdentity> {
    const appId = this.config.get<string>('META_APP_ID');
    const appSecret = this.config.get<string>('META_APP_SECRET');
    const redirectUri = this.config.get<string>(
      'META_FACEBOOK_LOGIN_REDIRECT_URI',
    );
    if (!appId || !appSecret || !redirectUri)
      throw new ServiceUnavailableException('Facebook sign-in is unavailable.');

    const version =
      this.config.get<string>('META_GRAPH_API_VERSION') ?? 'v26.0';
    try {
      const tokenResponse = await axios.get<TokenExchangeResponse>(
        `https://graph.facebook.com/${version}/oauth/access_token`,
        {
          params: {
            client_id: appId,
            client_secret: appSecret,
            redirect_uri: redirectUri,
            code,
          },
          timeout: REQUEST_TIMEOUT_MS,
        },
      );
      const accessToken = tokenResponse.data.access_token;
      if (!accessToken) throw new Error('Missing provider access token.');

      const debugResponse = await axios.get<DebugTokenResponse>(
        `https://graph.facebook.com/${version}/debug_token`,
        {
          params: {
            input_token: accessToken,
            access_token: `${appId}|${appSecret}`,
          },
          timeout: REQUEST_TIMEOUT_MS,
        },
      );
      const token = debugResponse.data.data;
      if (
        token?.is_valid !== true ||
        token.app_id !== appId ||
        !token.user_id ||
        (token.expires_at !== undefined &&
          token.expires_at !== 0 &&
          token.expires_at <= Math.floor(Date.now() / 1000))
      )
        throw new Error('Provider token validation failed.');

      const meResponse = await axios.get<FacebookMeResponse>(
        `https://graph.facebook.com/${version}/me`,
        {
          params: { fields: 'id', access_token: accessToken },
          timeout: REQUEST_TIMEOUT_MS,
        },
      );
      if (!meResponse.data.id || meResponse.data.id !== token.user_id)
        throw new Error('Provider identity did not match the access token.');

      return { appId, providerUserId: token.user_id };
    } catch {
      throw new Error('Facebook authorization could not be verified.');
    }
  }
}
