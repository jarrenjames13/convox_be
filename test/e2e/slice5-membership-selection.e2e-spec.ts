import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import * as argon2 from 'argon2';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/core/config/configure-app';
import { PrismaService } from '../../src/core/database/prisma.service';
import {
  MESSENGER_CLIENT,
  type MessengerClient,
} from '../../src/features/messages/application/messenger-client.port';

const suffix = randomUUID().slice(0, 12);
const adminUsername = `slice5-super-${suffix}`;
const adminEmail = `${adminUsername}@example.test`;
const adminPassword = 'e2e-slice5-super-admin-password-42!';
const userIds: string[] = [];
const pageMetaIds: string[] = [];

type AuthResponse = {
  accessToken: string;
  user: { id: string; username: string; role: string };
};

describe('Slice 5 agent Page selection (E2E)', () => {
  let app: INestApplication | undefined;
  let testModule: TestingModule | undefined;
  let httpServer: Server;
  let prisma: PrismaService | undefined;
  let adminToken: string;

  const fakeMessenger: jest.Mocked<MessengerClient> = {
    sendTextMessage: jest.fn(({ recipientPsid }) =>
      Promise.resolve({
        recipientId: recipientPsid,
        messageId: `slice5-unused-send-${suffix}`,
      }),
    ),
  };

  beforeAll(async () => {
    assertIsolatedLocalServices();
    testModule = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MESSENGER_CLIENT)
      .useValue(fakeMessenger)
      .overrideProvider(ThrottlerStorage)
      .useValue({
        increment: jest.fn().mockResolvedValue({
          totalHits: 1,
          timeToExpire: 0,
          isBlocked: false,
          timeToBlockExpire: 0,
        }),
      })
      .compile();
    const nestApp = testModule.createNestApplication({
      rawBody: true,
      logger: false,
      abortOnError: false,
    });
    app = nestApp;
    configureApp(nestApp);
    await nestApp.init();
    await nestApp.listen(0, '127.0.0.1');
    httpServer = nestApp.getHttpServer() as Server;
    const prismaClient = nestApp.get(PrismaService);
    prisma = prismaClient;

    await appRequest().get('/api/health/ready').expect(200);
    const admin = await prismaClient.user.create({
      data: {
        username: adminUsername,
        email: adminEmail,
        firstName: 'Synthetic',
        lastName: 'Supervisor',
        fullName: 'Synthetic Supervisor',
        passwordHash: await argon2.hash(adminPassword),
        role: 'SUPER_ADMIN',
        onboardingCompletedAt: new Date(),
      },
      select: { id: true },
    });
    userIds.push(admin.id);

    const login = await appRequest()
      .post('/api/v1/auth/login')
      .send({ identifier: adminEmail, password: adminPassword })
      .expect(200);
    adminToken = body<AuthResponse>(login).accessToken;
  });

  afterAll(async () => {
    try {
      if (prisma) {
        await prisma.facebookPage.deleteMany({
          where: { metaPageId: { in: pageMetaIds } },
        });
        await prisma.user.deleteMany({ where: { id: { in: userIds } } });
      }
    } finally {
      if (app) await app.close();
      else await testModule?.close();
    }
  });

  it('persists multiple assigned Pages and treats an empty selection as all assigned Pages', async () => {
    const agent = await createAgent();
    const pages = await Promise.all([
      createPage('Slice 5 Alpha'),
      createPage('Slice 5 Beta'),
      createPage('Slice 5 Gamma'),
    ]);
    await prisma!.pageAgent.createMany({
      data: pages.map((page) => ({
        pageId: page.id,
        agentId: agent.id,
        isEnabled: true,
        maxActiveConversations: 5,
      })),
    });

    const initial = body<InboxPagesResponse>(
      await appRequest()
        .get('/api/v1/agents/me/inbox-pages')
        .set(bearer(agent.accessToken))
        .expect(200),
    );
    expect(initial.items.map((page) => page.id)).toEqual(
      pages.map((page) => page.id),
    );
    expect(initial.items.map((page) => page.name)).toEqual([
      'Slice 5 Alpha',
      'Slice 5 Beta',
      'Slice 5 Gamma',
    ]);
    expect(initial.selectedPageIds).toEqual([]);

    const multipleSelection = [pages[0].id, pages[2].id];
    const savedMultiple = body<InboxPagesResponse>(
      await appRequest()
        .put('/api/v1/agents/me/inbox-pages')
        .set(bearer(agent.accessToken))
        .send({ selectedPageIds: multipleSelection })
        .expect(200),
    );
    expect(savedMultiple.selectedPageIds).toEqual(multipleSelection);

    const reloadedMultiple = body<InboxPagesResponse>(
      await appRequest()
        .get('/api/v1/agents/me/inbox-pages')
        .set(bearer(agent.accessToken))
        .expect(200),
    );
    expect(reloadedMultiple.selectedPageIds).toEqual(multipleSelection);

    const clearedSelection = body<InboxPagesResponse>(
      await appRequest()
        .put('/api/v1/agents/me/inbox-pages')
        .set(bearer(agent.accessToken))
        .send({ selectedPageIds: [] })
        .expect(200),
    );
    expect(clearedSelection.items).toHaveLength(3);
    expect(clearedSelection.selectedPageIds).toEqual([]);

    const reloadedAllPages = body<InboxPagesResponse>(
      await appRequest()
        .get('/api/v1/agents/me/inbox-pages')
        .set(bearer(agent.accessToken))
        .expect(200),
    );
    expect(reloadedAllPages.items).toHaveLength(3);
    expect(reloadedAllPages.selectedPageIds).toEqual([]);
  });

  it('rejects Super Admin access to the assigned-agent Page selection endpoints', async () => {
    await appRequest()
      .get('/api/v1/agents/me/inbox-pages')
      .set(bearer(adminToken))
      .expect(403);

    await appRequest()
      .put('/api/v1/agents/me/inbox-pages')
      .set(bearer(adminToken))
      .send({ selectedPageIds: [] })
      .expect(403);
  });

  async function createAgent() {
    const username = `slice5-agent-${suffix}`;
    const email = `${username}@example.test`;
    const created = body<{
      agent: { userId: string };
      credentials: { temporaryPassword: string };
    }>(
      await appRequest()
        .post('/api/v1/agents')
        .set(bearer(adminToken))
        .send({ username, maxActiveConversations: 5 })
        .expect(201),
    );
    userIds.push(created.agent.userId);

    const login = body<AuthResponse>(
      await appRequest()
        .post('/api/v1/auth/login')
        .send({
          identifier: username,
          password: created.credentials.temporaryPassword,
        })
        .expect(200),
    );
    const password = `Convox-Slice5-Agent-${suffix}-42!`;
    const completed = body<AuthResponse>(
      await appRequest()
        .patch('/api/v1/auth/onboarding')
        .set(bearer(login.accessToken))
        .send({
          firstName: 'Slice',
          lastName: 'Five',
          email,
          currentPassword: created.credentials.temporaryPassword,
          newPassword: password,
          confirmPassword: password,
        })
        .expect(200),
    );
    expect(completed.user).toMatchObject({
      id: created.agent.userId,
      username,
      role: 'AGENT',
    });
    return { id: created.agent.userId, accessToken: completed.accessToken };
  }

  async function createPage(name: string) {
    const metaPageId = `slice5-${suffix}-${randomUUID().slice(0, 8)}`;
    pageMetaIds.push(metaPageId);
    return prisma!.facebookPage.create({
      data: {
        metaPageId,
        name,
        isActive: true,
        conversationStartDate: new Date(Date.UTC(2020, 0, 1)),
        timeZone: 'UTC',
        cutoffAt: new Date(Date.UTC(2020, 0, 1)),
        connectionStatus: 'HEALTHY',
      },
      select: { id: true, name: true },
    });
  }

  function appRequest() {
    return request(httpServer);
  }
});

type InboxPagesResponse = {
  items: Array<{ id: string; name: string; unreadCount: number }>;
  selectedPageIds: string[];
};

function assertIsolatedLocalServices(): void {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('This E2E suite only runs in NODE_ENV=test.');
  }

  const localHosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('Set DATABASE_URL to an isolated local test database.');
  }
  const parsedDatabaseUrl = new URL(databaseUrl);
  const databaseName = decodeURIComponent(parsedDatabaseUrl.pathname.slice(1));
  if (
    !localHosts.has(parsedDatabaseUrl.hostname) ||
    !/(test|e2e|slice5)/i.test(databaseName)
  ) {
    throw new Error('This E2E suite requires an isolated local test database.');
  }

  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) {
    throw new Error('Set REDIS_URL to an isolated local test Redis database.');
  }
  const parsedRedisUrl = new URL(redisUrl);
  const redisDatabase = Number(parsedRedisUrl.pathname.slice(1) || '0');
  if (
    !localHosts.has(parsedRedisUrl.hostname) ||
    Number(parsedRedisUrl.port || '6379') === 6379 ||
    !Number.isInteger(redisDatabase) ||
    redisDatabase < 1
  ) {
    throw new Error(
      'This E2E suite requires an isolated local Redis database.',
    );
  }
}

function bearer(token: string) {
  return { Authorization: `Bearer ${token}` };
}

function body<T>(response: { body: unknown }): T {
  return response.body as T;
}
