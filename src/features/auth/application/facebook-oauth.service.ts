import {
  ForbiddenException,
  Inject,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { RedisService } from '../../../core/redis/redis.service';
import { AuthService } from './auth.service';
import {
  FACEBOOK_AUTH_REPOSITORY,
  type FacebookAuthRepository,
} from './facebook-auth-repository.port';
import {
  FACEBOOK_OAUTH_PROVIDER,
  type FacebookOAuthProvider,
  type VerifiedFacebookIdentity,
} from './facebook-oauth-provider.port';

type FacebookOAuthIntent = 'login' | 'link';

type OAuthStateClaims = {
  nonce: string;
  intent: FacebookOAuthIntent;
  origin: string;
  issuedAt: number;
};

type OAuthStateRecord = OAuthStateClaims & {
  userId?: string;
  sessionVersion?: number;
};

export type FacebookCallbackMessage =
  | { type: 'convox-facebook-link'; success: true }
  | { type: 'convox-facebook-login'; ticket: string }
  | {
      type: 'convox-facebook-error';
      intent: FacebookOAuthIntent;
      code:
        | 'oauth_failed'
        | 'invalid_state'
        | 'account_unavailable'
        | 'link_conflict';
    };

export interface FacebookCallbackPage {
  origin?: string;
  message?: FacebookCallbackMessage;
  intent?: FacebookOAuthIntent;
}

export interface FacebookLoginStart {
  authorizationUrl: string;
  callbackOrigin: string;
}

const OAUTH_STATE_TTL_SECONDS = 10 * 60;
const LOGIN_TICKET_TTL_SECONDS = 60;
const OAUTH_STATE_PREFIX = 'convox:facebook:oauth:';
const LOGIN_TICKET_PREFIX = 'convox:facebook:ticket:';
const REDIS_GET_AND_DELETE = `
  local value = redis.call('GET', KEYS[1])
  if value then redis.call('DEL', KEYS[1]) end
  return value
`;

@Injectable()
export class FacebookOAuthService {
  private readonly stateSigningKey: string;
  private readonly allowedOrigins: Set<string>;
  private readonly callbackOrigin: string | null;

  constructor(
    @Inject(FACEBOOK_AUTH_REPOSITORY)
    private readonly repository: FacebookAuthRepository,
    @Inject(FACEBOOK_OAUTH_PROVIDER)
    private readonly provider: FacebookOAuthProvider,
    private readonly auth: AuthService,
    private readonly redis: RedisService,
    config: ConfigService,
  ) {
    this.stateSigningKey = config.getOrThrow<string>('JWT_ACCESS_SECRET');
    this.callbackOrigin = getConfiguredCallbackOrigin(
      config.get<string>('META_FACEBOOK_LOGIN_REDIRECT_URI'),
    );
    this.allowedOrigins = new Set(
      (config.get<string>('CORS_ORIGINS') ?? '')
        .split(',')
        .map((value) => normalizeConfiguredOrigin(value))
        .filter((value): value is string => value !== null),
    );
  }

  async startLogin(originHeader?: string): Promise<FacebookLoginStart> {
    return this.startFlow('login', originHeader);
  }

  async startLink(
    userId: string,
    originHeader?: string,
  ): Promise<FacebookLoginStart> {
    const session = await this.auth.getFacebookLinkSessionState(userId);
    if (!session?.isActive) throw new UnauthorizedException();
    return this.startFlow('link', originHeader, {
      userId,
      sessionVersion: session.sessionVersion,
    });
  }

  async linkedStatus(userId: string): Promise<{ linked: boolean }> {
    const appId = this.provider.getAppId();
    if (!appId) return { linked: false };
    return {
      linked: await this.repository.hasIdentityForUser(userId, appId),
    };
  }

  async unlink(userId: string): Promise<void> {
    const appId = this.provider.getAppId();
    if (appId) await this.repository.unlinkIdentity(userId, appId);
  }

  async callback(input: {
    state?: string;
    code?: string;
    providerError?: string;
    userAgent?: string;
    ipAddress?: string;
  }): Promise<FacebookCallbackPage> {
    const claims = this.readSignedState(input.state);
    if (!claims) return {};

    if (!claims.isFresh) {
      return errorPage(
        claims.state.origin,
        claims.state.intent,
        'invalid_state',
      );
    }

    let record: OAuthStateRecord | null;
    try {
      record = await this.consumeState(input.state!);
    } catch {
      return errorPage(
        claims.state.origin,
        claims.state.intent,
        'oauth_failed',
      );
    }
    if (!record || !sameStateClaims(record, claims.state))
      return errorPage(
        claims.state.origin,
        claims.state.intent,
        'invalid_state',
      );

    if (input.providerError || !input.code)
      return errorPage(record.origin, record.intent, 'oauth_failed');

    let identity: VerifiedFacebookIdentity;
    try {
      identity = await this.provider.verifyAuthorizationCode(input.code);
    } catch {
      return errorPage(record.origin, record.intent, 'oauth_failed');
    }
    const configuredAppId = this.provider.getAppId();
    if (!configuredAppId || identity.appId !== configuredAppId)
      return errorPage(record.origin, record.intent, 'oauth_failed');

    if (record.intent === 'link') return this.finishLink(record, identity);
    return this.finishLogin(record, identity, {
      userAgent: input.userAgent,
      ipAddress: input.ipAddress,
    });
  }

  async redeemLoginTicket(
    ticket: string,
  ): Promise<Awaited<ReturnType<AuthService['createFacebookSession']>>> {
    try {
      await this.ensureRedisConnection();
      const value = await this.redis.client.eval(
        REDIS_GET_AND_DELETE,
        1,
        `${LOGIN_TICKET_PREFIX}${hashOpaqueValue(ticket)}`,
      );
      if (typeof value !== 'string') throw new Error('Missing ticket.');
      return JSON.parse(value) as Awaited<
        ReturnType<AuthService['createFacebookSession']>
      >;
    } catch {
      throw new UnauthorizedException('Facebook sign-in failed.');
    }
  }

  private async startFlow(
    intent: FacebookOAuthIntent,
    originHeader?: string,
    link?: { userId: string; sessionVersion: number },
  ): Promise<FacebookLoginStart> {
    const origin = this.requireAllowedOrigin(originHeader);
    if (!this.provider.getAppId() || !this.callbackOrigin)
      throw new ServiceUnavailableException('Facebook sign-in is unavailable.');

    const state = this.createSignedState({
      nonce: randomBytes(32).toString('base64url'),
      intent,
      origin,
      issuedAt: Date.now(),
    });
    const key = `${OAUTH_STATE_PREFIX}${hashOpaqueValue(state)}`;
    const record: OAuthStateRecord = {
      ...this.parseStateClaims(state)!,
      ...link,
    };
    let authorizationUrl: string;
    try {
      authorizationUrl = this.provider.createAuthorizationUrl(state);
    } catch {
      throw new ServiceUnavailableException('Facebook sign-in is unavailable.');
    }

    try {
      await this.ensureRedisConnection();
      const result = await this.redis.client.set(
        key,
        JSON.stringify(record),
        'EX',
        OAUTH_STATE_TTL_SECONDS,
        'NX',
      );
      if (result !== 'OK') throw new Error('OAuth state collision.');
    } catch {
      throw new ServiceUnavailableException('Facebook sign-in is unavailable.');
    }

    return { authorizationUrl, callbackOrigin: this.callbackOrigin };
  }

  private async finishLink(
    record: OAuthStateRecord,
    identity: VerifiedFacebookIdentity,
  ): Promise<FacebookCallbackPage> {
    if (
      !record.userId ||
      !Number.isSafeInteger(record.sessionVersion) ||
      record.sessionVersion === undefined
    )
      return errorPage(record.origin, 'link', 'invalid_state');

    let result: 'linked' | 'stale' | 'conflict';
    try {
      result = await this.repository.linkIdentity({
        userId: record.userId,
        appId: identity.appId,
        providerUserId: identity.providerUserId,
        expectedSessionVersion: record.sessionVersion,
      });
    } catch {
      return errorPage(record.origin, 'link', 'oauth_failed');
    }
    if (result === 'stale')
      return errorPage(record.origin, 'link', 'account_unavailable');
    if (result === 'conflict')
      return errorPage(record.origin, 'link', 'link_conflict');
    return {
      origin: record.origin,
      intent: 'link',
      message: { type: 'convox-facebook-link', success: true },
    };
  }

  private async finishLogin(
    record: OAuthStateRecord,
    identity: VerifiedFacebookIdentity,
    metadata: { userAgent?: string; ipAddress?: string },
  ): Promise<FacebookCallbackPage> {
    let userId: string | null;
    try {
      userId = await this.repository.findUserIdByProviderIdentity(
        identity.appId,
        identity.providerUserId,
      );
    } catch {
      return errorPage(record.origin, 'login', 'oauth_failed');
    }
    if (!userId)
      return errorPage(record.origin, 'login', 'account_unavailable');

    let session: Awaited<ReturnType<AuthService['createFacebookSession']>>;
    try {
      session = await this.auth.createFacebookSession(userId, metadata);
    } catch {
      return errorPage(record.origin, 'login', 'account_unavailable');
    }

    try {
      const ticket = await this.createLoginTicket(session);
      return {
        origin: record.origin,
        intent: 'login',
        message: { type: 'convox-facebook-login', ticket },
      };
    } catch {
      await this.auth.logout(session.refreshToken).catch(() => undefined);
      return errorPage(record.origin, 'login', 'oauth_failed');
    }
  }

  private async createLoginTicket(
    session: Awaited<ReturnType<AuthService['createFacebookSession']>>,
  ): Promise<string> {
    await this.ensureRedisConnection();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const ticket = randomBytes(32).toString('base64url');
      const result = await this.redis.client.set(
        `${LOGIN_TICKET_PREFIX}${hashOpaqueValue(ticket)}`,
        JSON.stringify(session),
        'EX',
        LOGIN_TICKET_TTL_SECONDS,
        'NX',
      );
      if (result === 'OK') return ticket;
    }
    throw new Error('Could not issue a Facebook login ticket.');
  }

  private async consumeState(state: string): Promise<OAuthStateRecord | null> {
    await this.ensureRedisConnection();
    const value = await this.redis.client.eval(
      REDIS_GET_AND_DELETE,
      1,
      `${OAUTH_STATE_PREFIX}${hashOpaqueValue(state)}`,
    );
    if (typeof value !== 'string') return null;
    const parsed: unknown = JSON.parse(value);
    return isOAuthStateRecord(parsed) ? parsed : null;
  }

  private async ensureRedisConnection(): Promise<void> {
    if (!(await this.redis.ping())) throw new Error('Redis is unavailable.');
  }

  private createSignedState(claims: OAuthStateClaims): string {
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const signature = createHmac('sha256', this.stateSigningKey)
      .update(payload)
      .digest('base64url');
    return `${payload}.${signature}`;
  }

  private readSignedState(
    state: string | undefined,
  ): { state: OAuthStateClaims; isFresh: boolean } | null {
    if (!state || state.length > 2048) return null;
    const parsed = this.parseStateClaims(state);
    if (!parsed) return null;
    const ageMs = Date.now() - parsed.issuedAt;
    if (ageMs < -30_000 || !this.allowedOrigins.has(parsed.origin)) return null;
    return {
      state: parsed,
      isFresh: ageMs <= OAUTH_STATE_TTL_SECONDS * 1000,
    };
  }

  private parseStateClaims(state: string): OAuthStateClaims | null {
    const parts = state.split('.');
    if (parts.length !== 2) return null;
    const [payload, suppliedSignature] = parts;
    const expectedSignature = createHmac('sha256', this.stateSigningKey)
      .update(payload)
      .digest();
    let decodedSignature: Buffer;
    try {
      decodedSignature = Buffer.from(suppliedSignature, 'base64url');
    } catch {
      return null;
    }
    if (
      decodedSignature.length !== expectedSignature.length ||
      !timingSafeEqual(decodedSignature, expectedSignature)
    )
      return null;

    try {
      const decoded: unknown = JSON.parse(
        Buffer.from(payload, 'base64url').toString('utf8'),
      );
      if (!isOAuthStateClaims(decoded)) return null;
      if (!this.allowedOrigins.has(decoded.origin)) return null;
      return decoded;
    } catch {
      return null;
    }
  }

  private requireAllowedOrigin(originHeader?: string): string {
    const origin = normalizeRequestOrigin(originHeader);
    if (!origin || !this.allowedOrigins.has(origin))
      throw new ForbiddenException('Origin is not allowed.');
    return origin;
  }
}

function errorPage(
  origin: string,
  intent: FacebookOAuthIntent,
  code:
    'oauth_failed' | 'invalid_state' | 'account_unavailable' | 'link_conflict',
): FacebookCallbackPage {
  return {
    origin,
    intent,
    message: { type: 'convox-facebook-error', intent, code },
  };
}

function hashOpaqueValue(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function isOAuthStateClaims(value: unknown): value is OAuthStateClaims {
  if (!isRecord(value)) return false;
  return (
    typeof value.nonce === 'string' &&
    value.nonce.length >= 32 &&
    (value.intent === 'login' || value.intent === 'link') &&
    typeof value.origin === 'string' &&
    Number.isSafeInteger(value.issuedAt)
  );
}

function isOAuthStateRecord(value: unknown): value is OAuthStateRecord {
  if (!isOAuthStateClaims(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.intent === 'login')
    return (
      candidate.userId === undefined && candidate.sessionVersion === undefined
    );
  return (
    typeof candidate.userId === 'string' &&
    Number.isSafeInteger(candidate.sessionVersion)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function normalizeConfiguredOrigin(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    return url.origin === value.trim() ? url.origin : null;
  } catch {
    return null;
  }
}

function getConfiguredCallbackOrigin(value?: string): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    const localHttp =
      url.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !localHttp) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function normalizeRequestOrigin(value?: string): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    return url.origin === value ? url.origin : null;
  } catch {
    return null;
  }
}

function sameStateClaims(
  stored: OAuthStateRecord,
  signed: OAuthStateClaims,
): boolean {
  return (
    stored.nonce === signed.nonce &&
    stored.intent === signed.intent &&
    stored.origin === signed.origin &&
    stored.issuedAt === signed.issuedAt
  );
}
