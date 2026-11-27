import type { INestApplication } from '@nestjs/common';
import type { Server } from 'node:http';
import request from 'supertest';
import axios from 'axios';
import * as argon2 from 'argon2';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { ThrottlerStorage } from '@nestjs/throttler';
import type { PrismaService } from '../../src/core/database/prisma.service';

const appId = 'synthetic-facebook-app-id';
const appSecret = 'synthetic-facebook-app-secret';
const frontendOrigin = 'http://localhost:5173';
const redirectUri = 'http://localhost:4000/api/v1/auth/facebook/callback';
const password = 'Synthetic-Test-Password-42!';

type TestContext = {
  app: INestApplication;
  prisma: PrismaService;
  server: Server;
};

type AuthEnvelope = {
  accessToken: string;
  refreshToken: string;
  user: {
    id: string;
    username: string;
    mustChangePassword: boolean;
    role: 'SUPER_ADMIN' | 'ADMIN' | 'AGENT';
  };
};

type FacebookStartResponse = {
  authorizationUrl: string;
  callbackOrigin: string;
};

type CallbackMessage =
  | { type: 'convox-facebook-link'; success: true }
  | { type: 'convox-facebook-login'; ticket: string }
  | {
      type: 'convox-facebook-error';
      intent: 'login' | 'link';
      code: string;
    };

type CreatedUser = {
  id: string;
  username: string;
  email: string;
  pending: boolean;
  role: 'SUPER_ADMIN' | 'ADMIN' | 'AGENT';
};

let context: TestContext;
const createdUserIds: string[] = [];
const touchedRedisKeys: string[] = [];
const originalEnv = new Map<string, string | undefined>();

describe('Facebook account linking and sign-in (E2E)', () => {
  beforeAll(async () => {
    setTestEnv('META_APP_ID', appId);
    setTestEnv('META_APP_SECRET', appSecret);
    setTestEnv('META_FACEBOOK_LOGIN_REDIRECT_URI', redirectUri);
    setTestEnv('META_FACEBOOK_LOGIN_CONFIG_ID', 'synthetic-login-config');
    setTestEnv('CORS_ORIGINS', frontendOrigin);

    const { NestFactory } =
      jest.requireActual<typeof import('@nestjs/core')>('@nestjs/core');
    const { AppModule } = jest.requireActual<
      typeof import('../../src/app.module.js')
    >('../../src/app.module');
    const { configureApp } = jest.requireActual<
      typeof import('../../src/core/config/configure-app.js')
    >('../../src/core/config/configure-app');
    const { PrismaService } = jest.requireActual<
      typeof import('../../src/core/database/prisma.service.js')
    >('../../src/core/database/prisma.service');

    const app = await NestFactory.create(AppModule, {
      logger: false,
      abortOnError: false,
    });
    configureApp(app);
    await app.init();
    await app.listen(0, '127.0.0.1');
    context = {
      app,
      prisma: app.get(PrismaService),
      server: app.getHttpServer() as Server,
    };
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    if (context) {
      try {
        await context.prisma.facebookIdentity.deleteMany({
          where: { userId: { in: createdUserIds } },
        });
        await context.prisma.user.deleteMany({
          where: { id: { in: createdUserIds } },
        });
        const redis = context.app.get(
          jest.requireActual<
            typeof import('../../src/core/redis/redis.service.js')
          >('../../src/core/redis/redis.service').RedisService,
        );
        if (touchedRedisKeys.length > 0)
          await redis.client.del(...touchedRedisKeys);
      } finally {
        await context.app.close();
      }
    }
    for (const [key, value] of originalEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  afterEach(() => jest.restoreAllMocks());

  beforeEach(() => {
    if (!context) return;
    resetThrottleStorage(context.app);
  });

  it('binds pending onboarding links to a single-use, expiring state and exact allowed origin', async () => {
    const pending = await createUser({ pending: true });
    const pendingSession = await login(pending);
    const statusBefore = await appRequest()
      .get('/api/v1/auth/facebook/status')
      .set(bearer(pendingSession.accessToken))
      .expect(200);
    expect(statusBefore.body).toEqual({ linked: false });

    await appRequest()
      .post('/api/v1/auth/facebook/login')
      .set('Origin', 'https://attacker.example')
      .expect(403);

    const start = await appRequest()
      .post('/api/v1/auth/facebook/link')
      .set(bearer(pendingSession.accessToken))
      .set('Origin', frontendOrigin)
      .expect(201);
    const startBody = start.body as FacebookStartResponse;
    expect(startBody.callbackOrigin).toBe(new URL(redirectUri).origin);
    const state = stateFrom(startBody.authorizationUrl);
    rememberState(state);
    mockProviderIdentity('pending-provider-user');

    const linked = await completeCallback(state);
    expect(messageFrom(linked.text)).toEqual({
      type: 'convox-facebook-link',
      success: true,
    });
    expect(linked.headers['cache-control']).toMatch(/no-store/i);
    expect(linked.headers['cross-origin-opener-policy']).toBe('unsafe-none');
    expect(linked.headers['content-security-policy']).toMatch(
      /script-src 'nonce-/,
    );
    expect(linked.text).toContain(`const targetOrigin="${frontendOrigin}"`);
    expect(linked.text).not.toContain('https://attacker.example');

    const linkedIdentity =
      await context.prisma.facebookIdentity.findFirstOrThrow({
        where: { userId: pending.id },
      });
    expect(linkedIdentity.providerUserId).toBe('pending-provider-user');
    const linkAudit = await context.prisma.auditLog.findFirstOrThrow({
      where: {
        actorUserId: pending.id,
        action: 'facebook.identity.linked',
        resourceType: 'user',
        resourceId: pending.id,
      },
    });
    expect(linkAudit.metadata).toBeNull();

    const replay = await completeCallback(state);
    expect(messageFrom(replay.text)).toEqual({
      type: 'convox-facebook-error',
      intent: 'link',
      code: 'invalid_state',
    });

    const staleStart = await appRequest()
      .post('/api/v1/auth/facebook/login')
      .set('Origin', frontendOrigin)
      .expect(200);
    const staleState = stateFrom(
      (staleStart.body as FacebookStartResponse).authorizationUrl,
    );
    rememberState(staleState);
    const expiredState = signExpiredState(staleState);
    const expired = await completeCallback(expiredState);
    expect(messageFrom(expired.text)).toEqual({
      type: 'convox-facebook-error',
      intent: 'login',
      code: 'invalid_state',
    });

    const malformed = await completeCallback(`invalid.${randomUUID()}`);
    expect(malformed.text).toContain('Facebook sign-in could not be completed');
    expect(malformed.text).not.toContain('postMessage');
  });

  it('rejects a stale link session and prevents an identity collision across accounts', async () => {
    const first = await createUser();
    const firstSession = await login(first);
    const firstStart = await startLink(firstSession.accessToken);
    const firstState = stateFrom(
      (firstStart.body as FacebookStartResponse).authorizationUrl,
    );
    rememberState(firstState);
    mockProviderIdentity('collision-provider-user');
    const firstLinked = await completeCallback(firstState);
    expect(messageFrom(firstLinked.text)).toEqual({
      type: 'convox-facebook-link',
      success: true,
    });

    const second = await createUser();
    const secondSession = await login(second);
    const secondStart = await startLink(secondSession.accessToken);
    const secondState = stateFrom(
      (secondStart.body as FacebookStartResponse).authorizationUrl,
    );
    rememberState(secondState);
    mockProviderIdentity('collision-provider-user');
    const collision = await completeCallback(secondState);
    expect(messageFrom(collision.text)).toEqual({
      type: 'convox-facebook-error',
      intent: 'link',
      code: 'link_conflict',
    });

    const staleUser = await createUser();
    const staleSession = await login(staleUser);
    const staleStart = await startLink(staleSession.accessToken);
    const staleState = stateFrom(
      (staleStart.body as FacebookStartResponse).authorizationUrl,
    );
    rememberState(staleState);
    await context.prisma.user.update({
      where: { id: staleUser.id },
      data: { sessionVersion: { increment: 1 } },
    });
    mockProviderIdentity('stale-session-provider-user');
    const stale = await completeCallback(staleState);
    expect(messageFrom(stale.text)).toEqual({
      type: 'convox-facebook-error',
      intent: 'link',
      code: 'account_unavailable',
    });
    expect(
      await context.prisma.facebookIdentity.findFirst({
        where: { userId: staleUser.id },
      }),
    ).toBeNull();
  });

  it('allows onboarding links and completed-user sign-in for every Convox role', async () => {
    const roles = ['SUPER_ADMIN', 'ADMIN', 'AGENT'] as const;
    for (const role of roles) {
      const pending = await createUser({ role, pending: true });
      const pendingSession = await login(pending);
      const pendingStart = await startLink(pendingSession.accessToken);
      const pendingState = stateFrom(
        (pendingStart.body as FacebookStartResponse).authorizationUrl,
      );
      rememberState(pendingState);
      mockProviderIdentity(`pending-${role.toLowerCase()}`);
      const pendingLinked = await completeCallback(pendingState);
      expect(messageFrom(pendingLinked.text)).toEqual({
        type: 'convox-facebook-link',
        success: true,
      });

      const completed = await createUser({ role });
      const completedSession = await login(completed);
      const completedStart = await startLink(completedSession.accessToken);
      const completedState = stateFrom(
        (completedStart.body as FacebookStartResponse).authorizationUrl,
      );
      rememberState(completedState);
      const providerUserId = `completed-${role.toLowerCase()}`;
      mockProviderIdentity(providerUserId);
      const completedLinked = await completeCallback(completedState);
      expect(messageFrom(completedLinked.text)).toEqual({
        type: 'convox-facebook-link',
        success: true,
      });

      const signIn = await facebookLogin(providerUserId);
      if (signIn.type !== 'convox-facebook-login')
        throw new Error(`Expected a Facebook ticket for ${role}.`);
      const redeemed = await appRequest()
        .post('/api/v1/auth/facebook/session')
        .send({ ticket: signIn.ticket })
        .expect(200);
      expect((redeemed.body as AuthEnvelope).user).toMatchObject({
        id: completed.id,
        role,
        mustChangePassword: false,
      });
    }
  });

  it('never matches email or provisions accounts, creates one-time sessions for linked users, and unlinks cleanly', async () => {
    const emailOnly = await createUser({ email: 'same@example.test' });
    const usersBefore = await context.prisma.user.count();

    const notLinked = await facebookLogin('unlinked-provider-user');
    expect(notLinked).toEqual({
      type: 'convox-facebook-error',
      intent: 'login',
      code: 'account_unavailable',
    });
    expect(await context.prisma.user.count()).toBe(usersBefore);
    expect(
      await context.prisma.facebookIdentity.findFirst({
        where: { userId: emailOnly.id },
      }),
    ).toBeNull();

    const linkedUser = await createUser();
    const linkedSession = await login(linkedUser);
    const linkStart = await startLink(linkedSession.accessToken);
    const linkState = stateFrom(
      (linkStart.body as FacebookStartResponse).authorizationUrl,
    );
    rememberState(linkState);
    mockProviderIdentity('linked-provider-user');
    await completeCallback(linkState);

    const signIn = await facebookLogin('linked-provider-user');
    expect(signIn.type).toBe('convox-facebook-login');
    if (signIn.type !== 'convox-facebook-login')
      throw new Error('Expected a login ticket.');
    const redeemed = await appRequest()
      .post('/api/v1/auth/facebook/session')
      .send({ ticket: signIn.ticket })
      .expect(200);
    expect(redeemed.headers['cache-control']).toMatch(/no-store/i);
    const authResponse = redeemed.body as AuthEnvelope;
    expect(authResponse.user).toMatchObject({
      id: linkedUser.id,
      username: linkedUser.username,
      mustChangePassword: false,
    });
    await appRequest()
      .post('/api/v1/auth/facebook/session')
      .send({ ticket: signIn.ticket })
      .expect(401);

    await appRequest()
      .delete('/api/v1/auth/facebook/link')
      .set(bearer(linkedSession.accessToken))
      .expect(204);
    const unlinkAudit = await context.prisma.auditLog.findFirstOrThrow({
      where: {
        actorUserId: linkedUser.id,
        action: 'facebook.identity.unlinked',
        resourceType: 'user',
        resourceId: linkedUser.id,
      },
    });
    expect(unlinkAudit.metadata).toBeNull();
    const statusAfter = await appRequest()
      .get('/api/v1/auth/facebook/status')
      .set(bearer(linkedSession.accessToken))
      .expect(200);
    expect(statusAfter.body).toEqual({ linked: false });
    expect(await facebookLogin('linked-provider-user')).toEqual({
      type: 'convox-facebook-error',
      intent: 'login',
      code: 'account_unavailable',
    });
  });

  it('returns the same login failure for unlinked, disabled, and onboarding-pending identities', async () => {
    const pending = await createUser({ pending: true });
    await context.prisma.facebookIdentity.create({
      data: {
        userId: pending.id,
        appId,
        providerUserId: 'pending-login-provider-user',
      },
    });
    const disabled = await createUser();
    await context.prisma.user.update({
      where: { id: disabled.id },
      data: { isActive: false },
    });
    await context.prisma.facebookIdentity.create({
      data: {
        userId: disabled.id,
        appId,
        providerUserId: 'disabled-login-provider-user',
      },
    });

    const unlinkedError = await facebookLogin('unknown-login-provider-user');
    const pendingError = await facebookLogin('pending-login-provider-user');
    const disabledError = await facebookLogin('disabled-login-provider-user');
    expect(pendingError).toEqual(unlinkedError);
    expect(disabledError).toEqual(unlinkedError);
  });

  it('uses the same generic error for mismatched app and provider user ids', async () => {
    const appMismatch = await beginLogin();
    mockMetaResponses({ appId: 'different-synthetic-app-id' });
    const invalidApp = await completeCallback(appMismatch.state);
    expect(messageFrom(invalidApp.text)).toEqual({
      type: 'convox-facebook-error',
      intent: 'login',
      code: 'oauth_failed',
    });

    const userMismatch = await beginLogin();
    mockMetaResponses({ meId: 'different-synthetic-user-id' });
    const invalidUser = await completeCallback(userMismatch.state);
    expect(messageFrom(invalidUser.text)).toEqual({
      type: 'convox-facebook-error',
      intent: 'login',
      code: 'oauth_failed',
    });
  });
});

async function createUser(
  input: {
    pending?: boolean;
    email?: string;
    role?: 'SUPER_ADMIN' | 'ADMIN' | 'AGENT';
  } = {},
): Promise<CreatedUser> {
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
  const user = await context.prisma.user.create({
    data: {
      username: `fb-${suffix}`,
      email: input.email ?? `fb-${suffix}@example.test`,
      fullName: input.pending ? null : 'Synthetic Facebook User',
      passwordHash: await argon2.hash(password),
      role: input.role ?? 'AGENT',
      mustChangePassword: input.pending ?? false,
    },
    select: { id: true, username: true, email: true, mustChangePassword: true },
  });
  createdUserIds.push(user.id);
  return {
    id: user.id,
    username: user.username,
    email: user.email!,
    pending: user.mustChangePassword,
    role: input.role ?? 'AGENT',
  };
}

async function login(user: CreatedUser): Promise<AuthEnvelope> {
  const response = await appRequest()
    .post('/api/v1/auth/login')
    .send({ identifier: user.username, password })
    .expect(200);
  return response.body as AuthEnvelope;
}

async function startLink(accessToken: string) {
  return appRequest()
    .post('/api/v1/auth/facebook/link')
    .set(bearer(accessToken))
    .set('Origin', frontendOrigin)
    .expect(201);
}

async function beginLogin(): Promise<{
  state: string;
  authorizationUrl: string;
}> {
  const start = await appRequest()
    .post('/api/v1/auth/facebook/login')
    .set('Origin', frontendOrigin)
    .expect(200);
  const startBody = start.body as FacebookStartResponse;
  const state = stateFrom(startBody.authorizationUrl);
  rememberState(state);
  return { state, authorizationUrl: startBody.authorizationUrl };
}

async function facebookLogin(providerUserId: string): Promise<CallbackMessage> {
  const start = await beginLogin();
  mockProviderIdentity(providerUserId);
  const callback = await completeCallback(start.state);
  return messageFrom(callback.text);
}

async function completeCallback(state: string) {
  return appRequest()
    .get('/api/v1/auth/facebook/callback')
    .query({ code: 'synthetic-oauth-code', state })
    .expect(200);
}

function stateFrom(authorizationUrl: string): string {
  const state = new URL(authorizationUrl).searchParams.get('state');
  if (!state) throw new Error('OAuth start response did not contain state.');
  return state;
}

function messageFrom(html: string): CallbackMessage {
  const match = html.match(/const message=(\{.*?\});if\(/);
  if (!match)
    throw new Error('Callback page did not contain a postMessage payload.');
  return JSON.parse(match[1]) as CallbackMessage;
}

function signExpiredState(state: string): string {
  const [encodedPayload] = state.split('.');
  const claims = JSON.parse(
    Buffer.from(encodedPayload, 'base64url').toString('utf8'),
  ) as {
    nonce: string;
    intent: 'login' | 'link';
    origin: string;
    issuedAt: number;
  };
  claims.issuedAt = Date.now() - 11 * 60 * 1000;
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signature = createHmac('sha256', process.env.JWT_ACCESS_SECRET!)
    .update(payload)
    .digest('base64url');
  return `${payload}.${signature}`;
}

function mockProviderIdentity(
  providerUserId: string,
  overrides: { appId?: string; meId?: string } = {},
) {
  mockMetaResponses({ providerUserId, ...overrides });
}

function mockMetaResponses(input: {
  providerUserId?: string;
  appId?: string;
  meId?: string;
}) {
  const providerUserId = input.providerUserId ?? 'synthetic-provider-user';
  jest
    .spyOn(axios, 'get')
    .mockResolvedValueOnce({
      data: { access_token: 'synthetic-provider-token' },
    })
    .mockResolvedValueOnce({
      data: {
        data: {
          app_id: input.appId ?? appId,
          user_id: providerUserId,
          is_valid: true,
          expires_at: Math.floor(Date.now() / 1000) + 600,
        },
      },
    })
    .mockResolvedValueOnce({
      data: { id: input.meId ?? providerUserId },
    });
}

function rememberState(state: string) {
  const hash = createHashForTest(state);
  touchedRedisKeys.push(`convox:facebook:oauth:${hash}`);
}

function createHashForTest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function setTestEnv(key: string, value: string) {
  if (!originalEnv.has(key)) originalEnv.set(key, process.env[key]);
  process.env[key] = value;
}

function appRequest() {
  return request(context.server);
}

function resetThrottleStorage(app: INestApplication): void {
  const storage: unknown = app.get(ThrottlerStorage);
  if (!isResettableThrottleStorage(storage))
    throw new Error('In-memory throttler storage is unavailable.');
  storage.onApplicationShutdown();
}

function isResettableThrottleStorage(
  value: unknown,
): value is { onApplicationShutdown: () => void } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'onApplicationShutdown' in value &&
    typeof value.onApplicationShutdown === 'function'
  );
}

function bearer(token: string) {
  return { Authorization: `Bearer ${token}` };
}
