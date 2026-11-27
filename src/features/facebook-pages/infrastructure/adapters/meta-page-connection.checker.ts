import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { ApplicationException } from '../../../../core/common/application.exception';
import type {
  FacebookPageConnectionChecker,
  PageConnectionCheckInput,
  PageConnectionCheckResult,
} from '../../application/facebook-page-credentials.port';

const REQUIRED_PERMISSIONS = [
  'pages_manage_metadata',
  'pages_show_list',
  'pages_messaging',
  'pages_read_engagement',
];
const REQUIRED_WEBHOOK_FIELDS = ['messages', 'message_echoes'];

type DebugTokenResponse = {
  data?: {
    app_id?: string;
    is_valid?: boolean;
    expires_at?: number;
    scopes?: string[];
  };
};

type PageResponse = { id?: string; name?: string; category?: string | null };
type SubscribedAppsResponse = {
  data?: Array<{ id?: string; subscribed_fields?: string[] }>;
};

@Injectable()
export class MetaPageConnectionChecker implements FacebookPageConnectionChecker {
  constructor(private readonly config: ConfigService) {}

  async checkPage(
    input: PageConnectionCheckInput,
  ): Promise<PageConnectionCheckResult> {
    const appId = this.config.get<string>('META_APP_ID')?.trim();
    const appSecret = this.config.get<string>('META_APP_SECRET')?.trim();
    if (!appId || !appSecret) this.checkFailed();

    const version =
      this.config.get<string>('META_GRAPH_API_VERSION') ?? 'v26.0';
    const graph = `https://graph.facebook.com/${version}`;
    try {
      const debug = await axios.get<DebugTokenResponse>(
        `${graph}/debug_token`,
        {
          params: {
            input_token: input.accessToken,
            access_token: `${appId}|${appSecret}`,
          },
          timeout: 10_000,
        },
      );
      const details = debug.data.data;
      const hasRequiredPermissions = REQUIRED_PERMISSIONS.every((permission) =>
        details?.scopes?.includes(permission),
      );
      const isExpired =
        details?.expires_at !== undefined &&
        details.expires_at !== 0 &&
        details.expires_at * 1000 <= Date.now();
      if (
        details?.is_valid !== true ||
        details.app_id !== appId ||
        isExpired ||
        !hasRequiredPermissions
      ) {
        this.checkFailed();
      }

      const page = await axios.get<PageResponse>(
        `${graph}/${encodeURIComponent(input.metaPageId)}`,
        {
          params: {
            fields: 'id,name,category',
            access_token: input.accessToken,
          },
          timeout: 10_000,
        },
      );
      if (
        page.data.id !== input.metaPageId ||
        typeof page.data.name !== 'string' ||
        !page.data.name.trim()
      ) {
        this.checkFailed();
      }

      const subscriptions = await axios.get<SubscribedAppsResponse>(
        `${graph}/${encodeURIComponent(input.metaPageId)}/subscribed_apps`,
        { params: { access_token: input.accessToken }, timeout: 10_000 },
      );
      const appSubscription = subscriptions.data.data?.find(
        (subscription) => subscription.id === appId,
      );
      if (
        !appSubscription ||
        !REQUIRED_WEBHOOK_FIELDS.every((field) =>
          appSubscription.subscribed_fields?.includes(field),
        )
      ) {
        this.checkFailed();
      }

      return {
        name: page.data.name.trim().slice(0, 200),
        category:
          typeof page.data.category === 'string'
            ? page.data.category.trim().slice(0, 160) || null
            : null,
      };
    } catch {
      this.checkFailed();
    }
  }

  private checkFailed(): never {
    throw new ApplicationException(
      'FACEBOOK_PAGE_CONNECTION_CHECK_FAILED',
      'The Page could not be verified. Check its access token, permissions, and webhook subscription.',
      HttpStatus.BAD_GATEWAY,
    );
  }
}
