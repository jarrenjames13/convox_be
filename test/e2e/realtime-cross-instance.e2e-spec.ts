import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
import {
  AssignmentType,
  MessageDirection,
  MessageSenderType,
  MessageType,
  UserRole,
} from '@prisma/client';
import * as argon2 from 'argon2';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { io, Socket } from 'socket.io-client';
import request from 'supertest';
import { configureApp } from '../../src/core/config/configure-app';
import { PrismaService } from '../../src/core/database/prisma.service';
import { AppModule } from '../../src/app.module';
import { MESSENGER_CLIENT } from '../../src/features/messages/application/messenger-client.port';
import { RealtimeGateway } from '../../src/features/realtime/realtime.gateway';

const suffix = randomUUID().slice(0, 12);
const password = 'CrossInstance-E2E-Password-42!';
const conversationId = randomUUID();
const userIds: string[] = [];
const sockets: Socket[] = [];

type TestApp = {
  app: INestApplication;
  module: TestingModule;
  server: Server;
  baseUrl: string;
};

type AuthResponse = {
  accessToken: string;
  refreshToken: string;
  user: { id: string; role: string };
};

describe('Realtime outbox across API instances (E2E)', () => {
  let appA: TestApp;
  let appB: TestApp;
  let prisma: PrismaService;
  let pageId: string;
  let pageMetaId: string;

  beforeAll(async () => {
    assertIsolatedLocalServices();
    appA = await createTestApp();
    appB = await createTestApp();
    prisma = appA.app.get(PrismaService);

    // Keep each gateway's cursor focused on rows created by this test, while
    // preserving the isolated database's normal durable outbox behavior.
    await prisma.realtimeEventOutbox.deleteMany();
  });

  afterAll(async () => {
    for (const socket of sockets) socket.disconnect();
    if (pageId && prisma) {
      await prisma.facebookPage.deleteMany({ where: { id: pageId } });
    }
    if (userIds.length && prisma) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await appB?.app.close();
    await appA?.app.close();
  });

  it('relays events to another instance and rechecks access after transfer', async () => {
    const admin = await createUser(
      'Cross Instance Admin',
      UserRole.SUPER_ADMIN,
    );
    const formerOwner = await createUser('Former Owner', UserRole.AGENT);
    const replacement = await createUser('Replacement Owner', UserRole.AGENT);
    const adminToken = await login(appA, admin);
    const formerOwnerToken = await login(appA, formerOwner);

    pageMetaId = `cross-instance-${suffix}`;
    const page = await prisma.facebookPage.create({
      data: {
        metaPageId: pageMetaId,
        name: 'Cross Instance Test Page',
        isActive: true,
        conversationStartDate: new Date(Date.UTC(2020, 0, 1)),
        timeZone: 'UTC',
        cutoffAt: null,
        connectionStatus: 'HEALTHY',
      },
      select: { id: true },
    });
    pageId = page.id;
    await prisma.pageAgent.createMany({
      data: [formerOwner.id, replacement.id].map((agentId) => ({
        pageId,
        agentId,
        isEnabled: true,
        maxActiveConversations: 5,
      })),
    });

    const contact = await prisma.contact.create({
      data: { pageId, metaPsid: `customer-${suffix}` },
      select: { id: true },
    });
    const now = new Date();
    await prisma.conversation.create({
      data: {
        id: conversationId,
        pageId,
        contactId: contact.id,
        assignedAgentId: formerOwner.id,
        status: 'ASSIGNED',
        assignedAt: now,
        assignmentVersion: 1,
        lastInboundAt: now,
        lastMessageAt: now,
        messages: {
          create: {
            direction: MessageDirection.INBOUND,
            senderType: MessageSenderType.CUSTOMER,
            messageType: MessageType.TEXT,
            content: 'private cross-instance message',
            metaMessageId: `cross-instance-inbound-${suffix}`,
            sentAt: now,
          },
        },
        assignments: {
          create: {
            toAgentId: formerOwner.id,
            assignmentType: AssignmentType.MANUAL,
            assignedByUserId: admin.id,
            assignmentVersion: 1,
          },
        },
      },
    });

    const inbound = await prisma.message.findFirstOrThrow({
      where: { conversationId, direction: MessageDirection.INBOUND },
      select: {
        id: true,
        direction: true,
        senderType: true,
        content: true,
        messageType: true,
        sentAt: true,
      },
    });

    const socket = await connectSocket(appB.baseUrl, formerOwnerToken);
    const joined: unknown = await socket
      .timeout(3000)
      .emitWithAck('conversation.join', { conversationId });
    expect(asRecord(joined)).toMatchObject({ conversationId, joined: true });

    const receivedInbound = nextSocketEvent(socket, 'message.received');
    await appA.app.get(RealtimeGateway).publishMessageReceived({
      conversationId,
      pageId,
      assignedAgentId: formerOwner.id,
      message: inbound,
    });
    expect(await receivedInbound).toMatchObject({
      conversationId,
      message: { id: inbound.id, content: 'private cross-instance message' },
    });

    const outboxRow = await prisma.realtimeEventOutbox.findFirstOrThrow({
      where: { conversationId, eventName: 'message.received' },
      orderBy: { id: 'desc' },
      select: { payload: true },
    });
    expect(JSON.stringify(outboxRow.payload)).not.toContain(
      'private cross-instance message',
    );
    expect(outboxRow.payload).toMatchObject({ messageId: inbound.id });

    const reassigned = nextSocketEvent(socket, 'conversation.reassigned');
    await request(appA.server)
      .post(`/api/v1/conversations/${conversationId}/assign`)
      .set(bearer(adminToken))
      .send({ agentId: replacement.id, reason: 'Cross-instance test transfer' })
      .expect(201);
    expect(await reassigned).toMatchObject({
      conversationId,
      assignedAgentId: replacement.id,
      previousAgentId: formerOwner.id,
    });

    const nextInbound = await prisma.message.create({
      data: {
        conversationId,
        direction: MessageDirection.INBOUND,
        senderType: MessageSenderType.CUSTOMER,
        messageType: MessageType.TEXT,
        content: 'do not disclose after transfer',
        metaMessageId: `cross-instance-after-transfer-${suffix}`,
        sentAt: new Date(Date.now() + 1),
      },
      select: {
        id: true,
        direction: true,
        senderType: true,
        content: true,
        messageType: true,
        sentAt: true,
      },
    });
    const leakedMessage = socketEventOrNull(socket, 'message.received');
    await appA.app.get(RealtimeGateway).publishMessageReceived({
      conversationId,
      pageId,
      assignedAgentId: replacement.id,
      previousAgentId: formerOwner.id,
      message: nextInbound,
    });
    expect(await leakedMessage).toBeNull();

    await request(appA.server)
      .get(`/api/v1/conversations/${conversationId}`)
      .set(bearer(formerOwnerToken))
      .expect(403);
    const rejoin: unknown = await socket
      .timeout(3000)
      .emitWithAck('conversation.join', { conversationId });
    expect(asRecord(asRecord(rejoin).error).code).toBe('FORBIDDEN');
  });

  async function createUser(name: string, role: UserRole) {
    const slug = `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${suffix}`;
    const user = await prisma.user.create({
      data: {
        username: slug,
        email: `${slug}@example.test`,
        firstName: name.split(' ')[0],
        lastName: name.split(' ').slice(1).join(' '),
        fullName: name,
        passwordHash: await argon2.hash(password),
        role,
        onboardingCompletedAt: new Date(),
        ...(role === UserRole.AGENT
          ? { agentProfile: { create: { maxActiveConversations: 5 } } }
          : {}),
      },
      select: { id: true, username: true, email: true },
    });
    userIds.push(user.id);
    return user;
  }
});

async function createTestApp(): Promise<TestApp> {
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(MESSENGER_CLIENT)
    .useValue({
      sendTextMessage: jest.fn().mockResolvedValue({
        recipientId: 'synthetic-recipient',
        messageId: 'synthetic-meta-message',
      }),
    })
    .compile();
  const app = module.createNestApplication({
    rawBody: true,
    logger: false,
    abortOnError: false,
  });
  configureApp(app);
  await app.init();
  await app.listen(0, '127.0.0.1');
  const server = app.getHttpServer() as Server;
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected an HTTP TCP listener.');
  }
  return { app, module, server, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function login(app: TestApp, user: { email: string | null }) {
  const response = await request(app.server)
    .post('/api/v1/auth/login')
    .send({ identifier: user.email, password })
    .expect(200);
  const session = body<AuthResponse>(response);
  expect(session.user.id).toBeTruthy();
  expect(session.refreshToken).toBeTruthy();
  return session.accessToken;
}

async function connectSocket(baseUrl: string, token: string): Promise<Socket> {
  const socket = io(`${baseUrl}/realtime`, {
    auth: { token },
    transports: ['websocket'],
    reconnection: false,
    timeout: 3000,
  });
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
  });
  return socket;
}

function nextSocketEvent(
  socket: Socket,
  eventName: string,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(eventName, listener);
      reject(new Error(`Timed out waiting for ${eventName}.`));
    }, 5000);
    const listener = (value: unknown) => {
      clearTimeout(timer);
      resolve(asRecord(value));
    };
    socket.once(eventName, listener);
  });
}

function socketEventOrNull(
  socket: Socket,
  eventName: string,
): Promise<unknown> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      socket.off(eventName, listener);
      resolve(null);
    }, 900);
    const listener = (value: unknown) => {
      clearTimeout(timer);
      resolve(value);
    };
    socket.once(eventName, listener);
  });
}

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
    !/(test|e2e|roundrobin|slice7|slice8)/i.test(databaseName)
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

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : {};
}
