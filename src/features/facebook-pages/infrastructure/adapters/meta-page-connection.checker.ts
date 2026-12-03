import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { ApplicationException } from '../../../../core/common/application.exception';
import { ApiErrorCode } from '../../../../core/common/api-response.dto';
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
const TOKEN_APP_MISMATCH =
  'The saved Page token belongs to a different Meta app. Generate a Page token using the Meta app configured in Convox.';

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
    if (!appId || !appSecret) {
      this.checkFailed(
        'Set META_APP_ID and META_APP_SECRET in the backend environment, then restart Convox.',
      );
    }

    const version =
      this.config.get<string>('META_GRAPH_API_VERSION') ?? 'v26.0';
    const graph = `https://graph.facebook.com/${version}`;
    const debug = await this.getGraph<DebugTokenResponse>(
      `${graph}/debug_token`,
      {
        input_token: input.accessToken,
        access_token: `${appId}|${appSecret}`,
      },
      'Meta rejected the token inspection request. Verify the backend App ID and App Secret and use a Page token issued by that app.',
    );
    const details = debug.data;
    if (details?.app_id && details.app_id !== appId) {
      this.checkFailed(TOKEN_APP_MISMATCH);
    }
    const isExpired =
      details?.expires_at !== undefined &&
      details.expires_at !== 0 &&
      details.expires_at * 1000 <= Date.now();
    if (details?.is_valid !== true || !details.app_id || isExpired) {
      this.checkFailed(
        'Meta reported an invalid or expired Page token. Generate and save a new Page token.',
      );
    }
    const missingPermissions = REQUIRED_PERMISSIONS.filter(
      (permission) => !details.scopes?.includes(permission),
    );
    if (missingPermissions.length) {
      this.checkFailed(
        `The saved Page token is missing these permissions: ${missingPermissions.join(', ')}. Grant them in Meta and save a new Page token.`,
      );
    }

    const pageUrl = `${graph}/${encodeURIComponent(input.metaPageId)}`;
    const page = await this.getGraph<PageResponse>(
      pageUrl,
      { fields: 'id,name,category', access_token: input.accessToken },
      'Meta could not read the Page. Verify that the Page ID and saved token refer to the same Page.',
    );
    if (
      page.id !== input.metaPageId ||
      typeof page.name !== 'string' ||
      !page.name.trim()
    ) {
      this.checkFailed(
        'Meta returned different or incomplete Page details. Verify the Page ID and generate its Page token again.',
      );
    }

    const subscriptions = await this.getGraph<SubscribedAppsResponse>(
      `${pageUrl}/subscribed_apps`,
      { access_token: input.accessToken },
      'Meta could not read the Page’s webhook subscriptions. Verify the saved token permissions and the Page access of the person who generated it.',
    );
    const appSubscription = subscriptions.data?.find(
      (subscription) => subscription.id === appId,
    );
    const missingFields = REQUIRED_WEBHOOK_FIELDS.filter(
      (field) => !appSubscription?.subscribed_fields?.includes(field),
    );
    if (missingFields.length) {
      this.checkFailed(
        `Subscribe the Meta app configured in Convox to these Page webhook events: ${missingFields.join(', ')}.`,
      );
    }

    return {
      name: page.name.trim().slice(0, 200),
      category:
        typeof page.category === 'string'
          ? page.category.trim().slice(0, 160) || null
          : null,
    };
  }

  private async getGraph<T>(
    url: string,
    params: Record<string, string>,
    failureMessage: string,
  ): Promise<T> {
    try {
      const { data } = await axios.get<T>(url, { params, timeout: 10_000 });
      return data;
    } catch (error) {
      if (axios.isAxiosError<{ error?: { message?: unknown } }>(error)) {
        if (!error.response) {
          this.checkFailed(
            'Convox could not reach Meta’s Graph API. Check the backend network connection and try again.',
          );
        }
        const message = error.response.data?.error?.message;
        if (
          typeof message === 'string' &&
          /input_token.*viewing app|tokens must be from the same app/i.test(
            message,
          )
        ) {
          this.checkFailed(TOKEN_APP_MISMATCH);
        }
      }
      this.checkFailed(failureMessage);
    }
  }

  private checkFailed(message: string): never {
    throw new ApplicationException(
      ApiErrorCode.FacebookPageConnectionCheckFailed,
      message,
      HttpStatus.BAD_GATEWAY,
    );
  }
}
