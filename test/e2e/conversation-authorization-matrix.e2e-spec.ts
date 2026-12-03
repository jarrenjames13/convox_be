import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import type { UserRole } from '@prisma/client';
import * as argon2 from 'argon2';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { io, Socket } from 'socket.io-client';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/core/config/configure-app';
import { PrismaService } from '../../src/core/database/prisma.service';
import {
  MESSENGER_CLIENT,
  type MessengerClient,
} from '../../src/features/messages/application/messenger-client.port';

const suffix = randomUUID().slice(0, 12);
const password = 'e2e-conversation-auth-matrix-password-42!';
const testMetaPageId = `auth-matrix-${suffix}`;

type Session = {
  id: string;
  role: UserRole;
  accessToken: string;
};

type ConversationList = {
  items: Array<{ id: string; contact: { displayName: string | null } }>;
  total: number;
};

describe('conversation authorization matrix (E2E)', () => {
  let app: INestApplication;
  let testModule: TestingModule | undefined;
  let prisma: PrismaService;
  let baseUrl: string;
  let pageId: string;
  let admin: Session;
  let superAdmin: Session;
  let agentA: Session;
  let agentB: Session;
  let nonMemberAgent: Session;
  let conversationAId: string;
  let conversationBId: string;
  const userIds: string[] = [];
  const sockets: Socket[] = [];
  let nextFakeMessageId = 0;

  const fakeMessenger: jest.Mocked<MessengerClient> = {
    sendTextMessage: jest.fn(({ recipientPsid }) =>
      Promise.resolve({
        recipientId: recipientPsid,
        messageId: `fake-auth-matrix-send-${suffix}-${++nextFakeMessageId}`,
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
    app = testModule.createNestApplication({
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
    baseUrl = `http://127.0.0.1:${address.port}`;
    prisma = app.get(PrismaService);
    await appRequest().get('/api/health/ready').expect(200);

    superAdmin = await createSession('SUPER_ADMIN', 'Super');
    admin = await createSession('ADMIN', 'Admin');
    agentA = await createSession('AGENT', 'Agent A');
    agentB = await createSession('AGENT', 'Agent B');
    nonMemberAgent = await createSession('AGENT', 'Non Member');

    const page = await prisma.facebookPage.create({
      data: { metaPageId: testMetaPageId, name: 'Authorization Matrix Page' },
      select: { id: true },
    });
    pageId = page.id;
    await prisma.pageAgent.createMany({
      data: [agentA, agentB].map(({ id }) => ({ pageId, agentId: id })),
    });
    conversationAId = await createConversation(
      agentA.id,
      'Ari Private Customer',
      'message private to Agent A',
      'customer-a',
    );
    conversationBId = await createConversation(
      agentB.id,
      'Bo Private Customer',
      'message private to Agent B',
      'customer-b',
    );
  });

  afterAll(async () => {
    for (const socket of sockets) socket.disconnect();
    try {
      if (pageId && prisma) {
        await prisma.conversation.deleteMany({ where: { pageId } });
        await prisma.contact.deleteMany({ where: { pageId } });
        await prisma.facebookPage.deleteMany({ where: { id: pageId } });
      }
      if (userIds.length && prisma) {
        await prisma.user.deleteMany({ where: { id: { in: userIds } } });
      }
    } finally {
      if (app) await app.close();
      else await testModule?.close();
    }
  });

  it('scopes search and counts across roles, Page membership, and assignee', async () => {
    for (const supervisor of [superAdmin, admin]) {
      const all = await list(supervisor);
      expect(all.total).toBe(2);
      expect(all.items.map(({ id }) => id).sort()).toEqual(
        [conversationAId, conversationBId].sort(),
      );
      const searched = await list(supervisor, 'Bo Private Customer');
      expect(searched.total).toBe(1);
      expect(searched.items.map(({ id }) => id)).toEqual([conversationBId]);
    }

    const ownedLists = await Promise.all([list(agentA), list(agentB)]);
    expect(ownedLists[0]).toMatchObject({
      total: 1,
      items: [{ id: conversationAId }],
    });
    expect(ownedLists[1]).toMatchObject({
      total: 1,
      items: [{ id: conversationBId }],
    });
    expect(await list(agentA, 'Bo Private Customer')).toMatchObject({
      items: [],
      total: 0,
    });
    expect(await list(agentB, 'Ari Private Customer')).toMatchObject({
      items: [],
      total: 0,
    });
    expect(await list(nonMemberAgent)).toMatchObject({ items: [], total: 0 });

    const forgedPageFilter = await appRequest()
      .get('/api/v1/conversations')
      .query({ pageId, search: 'Bo Private Customer' })
      .set(bearer(agentA.accessToken))
      .expect(200);
    expect(body<ConversationList>(forgedPageFilter)).toMatchObject({
      items: [],
      total: 0,
    });
  });

  it('classifies stored attachment previews without exposing their metadata', async () => {
    const examples = [
      {
        metadata: {
          attachments: [{ type: 'image', payload: { sticker_id: 123 } }],
        },
        messageType: 'STICKER',
      },
      {
        metadata: {
          attachments: {
            data: [{ image_data: { url: 'https://example.test/photo.png' } }],
          },
        },
        messageType: 'IMAGE',
      },
      {
        metadata: {
          attachments: {
            data: [{ file_url: 'https://example.test/guide.pdf' }],
          },
        },
        messageType: 'FILE',
      },
      ...[false, true].map((renderAsSticker) => ({
        metadata: {
          attachments: {
            data: [
              {
                mime_type: 'image/gif',
                image_data: { render_as_sticker: renderAsSticker },
              },
            ],
          },
        },
        messageType: renderAsSticker ? 'STICKER' : 'IMAGE',
        ...(!renderAsSticker && { isGif: true }),
      })),
    ];
    const message = await prisma.message.findFirstOrThrow({
      where: { conversationId: conversationAId },
      select: { id: true, content: true, messageType: true },
    });
    try {
      for (const example of examples) {
        await prisma.message.update({
          where: { id: message.id },
          data: {
            messageType: 'OTHER',
            content: null,
            metadata: example.metadata,
          },
        });
        const response = await list(agentA);
        expect(response.items).toMatchObject([
          {
            id: conversationAId,
            messages: [
              {
                messageType: example.messageType,
                content: null,
                ...('isGif' in example && example.isGif && { isGif: true }),
              },
            ],
          },
        ]);
        expect(JSON.stringify(response)).not.toContain('"metadata"');
      }
    } finally {
      await prisma.message.update({
        where: { id: message.id },
        data: {
          messageType: message.messageType,
          content: message.content,
          metadata: {},
        },
      });
    }
  });

  it('confirms only an eligible external reply to the latest customer turn', async () => {
    const id = await createConversation(
      agentA.id,
      'External Reply Customer',
      'A customer question',
      'external-reply',
    );
    const unknownId = await createConversation(
      agentA.id,
      'Unknown Reply Customer',
      'A customer question',
      'unknown-reply',
    );
    const unknownConversation = await prisma.conversation.findUniqueOrThrow({
      where: { id: unknownId },
    });
    await prisma.message.create({
      data: {
        conversationId: unknownId,
        direction: 'OUTBOUND',
        senderType: 'PAGE',
        content: 'Here are our contact details.',
        sentAt: new Date(unknownConversation.lastInboundAt!.getTime() + 10_000),
      },
    });
    const automatedId = await createConversation(
      agentA.id,
      'Automated Greeting Customer',
      'A customer question',
      'automated-reply',
    );
    const automatedConversation = await prisma.conversation.findUniqueOrThrow({
      where: { id: automatedId },
    });
    await prisma.message.create({
      data: {
        conversationId: automatedId,
        direction: 'OUTBOUND',
        senderType: 'PAGE',
        content: 'Hi! Which degree would you like to pursue?',
        sentAt: new Date(
          automatedConversation.lastInboundAt!.getTime() + 1_000,
        ),
      },
    });
    const conversation = await prisma.conversation.findUniqueOrThrow({
      where: { id },
    });
    const inboundAt = conversation.lastInboundAt!;
    const timeAfterInbound = (seconds: number) =>
      new Date(inboundAt.getTime() + seconds * 1_000);
    const addPageReply = (content: string, sentAt: Date) =>
      prisma.message.create({
        data: {
          conversationId: id,
          direction: 'OUTBOUND',
          senderType: 'PAGE',
          content,
          sentAt,
          metadata: { tags: { data: [{ name: 'source:web' }] } },
        },
      });
    try {
      const ad = await addPageReply(
        'Sample Customer replied to an ad.',
        timeAfterInbound(-2),
      );
      const greeting = await addPageReply(
        'Which degree would you like to pursue?',
        timeAfterInbound(-1),
      );
      const automated = await addPageReply(
        'Please let us know how we can help you.',
        timeAfterInbound(1),
      );
      const human = await addPageReply(
        'I checked the course schedule for you.',
        timeAfterInbound(22),
      );
      await prisma.conversationReplyDeadline.create({
        data: {
          conversationId: id,
          pageId,
          currentOwnerAgentId: agentA.id,
          assignmentVersion: 1,
          replyWaitStartedAt: inboundAt,
          replyDeadlineAt: timeAfterInbound(86_400),
          replyTimeoutHours: 24,
        },
      });
      const history = await appRequest()
        .get(`/api/v1/conversations/${id}/messages`)
        .set(bearer(agentA.accessToken))
        .expect(200);
      expect(body<{ items: unknown[] }>(history).items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: ad.id, replyOrigin: 'system' }),
          expect.objectContaining({
            id: greeting.id,
            replyOrigin: 'automated',
          }),
          expect.objectContaining({
            id: automated.id,
            replyOrigin: 'automated',
          }),
          expect.objectContaining({
            id: human.id,
            replyOrigin: 'likely_human',
          }),
        ]),
      );
      const pendingReview = await appRequest()
        .get('/api/v1/conversations')
        .query({ unverifiedPageRepliesOnly: true, needsReplyOnly: true })
        .set(bearer(agentA.accessToken))
        .expect(200);
      expect(
        body<{ items: Array<{ id: string; replyReviewMessageId?: string }> }>(
          pendingReview,
        ).items,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id, replyReviewMessageId: human.id }),
        ]),
      );
      const orderedReview = body<{
        items: Array<{ id: string; replyReviewVerdict?: string }>;
      }>(pendingReview).items;
      expect(orderedReview.slice(0, 2)).toMatchObject([
        { id, replyReviewVerdict: 'likely_human' },
        { id: unknownId, replyReviewVerdict: 'unknown' },
      ]);
      const firstPage = await appRequest()
        .get('/api/v1/conversations')
        .query({ unverifiedPageRepliesOnly: true, page: 1, limit: 1 })
        .set(bearer(agentA.accessToken))
        .expect(200);
      expect(body(firstPage)).toMatchObject({
        total: 2,
        unverifiedReplyTotal: 2,
        items: [{ id }],
      });
      const ordinaryInbox = await appRequest()
        .get('/api/v1/conversations')
        .query({ needsReplyOnly: true, limit: 1 })
        .set(bearer(agentA.accessToken))
        .expect(200);
      expect(body(ordinaryInbox)).toMatchObject({ unverifiedReplyTotal: 2 });
      const preview = await appRequest()
        .get('/api/v1/conversations')
        .query({ search: 'Automated Greeting Customer' })
        .set(bearer(agentA.accessToken))
        .expect(200);
      expect(body(preview)).toMatchObject({
        unverifiedReplyTotal: 0,
        tabCounts: { needsReply: 1 },
        items: [
          {
            id: automatedId,
            needsReply: true,
            messages: [{ replyOrigin: 'automated' }],
          },
        ],
      });

      const confirm = (token: string, messageId: string) =>
        appRequest()
          .post(
            `/api/v1/conversations/${id}/messages/${messageId}/confirm-human-reply`,
          )
          .set(bearer(token));
      await confirm(agentB.accessToken, human.id).expect(403);
      await confirm(agentA.accessToken, ad.id).expect(409);
      await confirm(agentA.accessToken, greeting.id).expect(409);
      await confirm(agentA.accessToken, automated.id).expect(409);
      await confirm(agentA.accessToken, automated.id)
        .send({ decision: 'human', bulk: true })
        .expect(409);
      const result = await confirm(agentA.accessToken, human.id).expect(200);
      expect(body(result)).toMatchObject({
        needsReply: false,
        lastHumanReplyAt: human.sentAt.toISOString(),
      });
      await confirm(agentA.accessToken, human.id).expect(200);
      expect(
        await prisma.auditLog.count({
          where: {
            resourceId: human.id,
            action: 'message.external_reply_classified',
            actorUserId: agentA.id,
          },
        }),
      ).toBe(1);
      expect(
        await prisma.conversationReplyDeadline.findFirst({
          where: { conversationId: id },
        }),
      ).toMatchObject({ state: 'COMPLETED', completedAt: human.sentAt });
      await appRequest()
        .get('/api/v1/audit-logs/reply-classification')
        .set(bearer(agentA.accessToken))
        .expect(403);
      const report = await appRequest()
        .get('/api/v1/audit-logs/reply-classification')
        .set(bearer(admin.accessToken))
        .expect(200);
      expect(body(report)).toMatchObject({
        items: [{ code: 'LATENCY_OVER_20S', reviewed: 1 }],
      });
      const bulk = await appRequest()
        .post('/api/v1/conversations/reply-review/bulk')
        .set(bearer(agentA.accessToken))
        .send({
          decision: 'automated',
          targets: [
            { conversationId: id, messageId: human.id },
            { conversationId: conversationBId, messageId: human.id },
          ],
        })
        .expect(200);
      expect(body(bulk)).toEqual({
        succeeded: [{ conversationId: id, messageId: human.id }],
      });
      const asAutomated = await appRequest()
        .get(`/api/v1/conversations/${id}`)
        .set(bearer(agentA.accessToken))
        .expect(200);
      expect(body(asAutomated)).toMatchObject({
        needsReply: true,
        lastHumanReplyAt: null,
      });
      const undone = await confirm(agentA.accessToken, human.id)
        .send({ decision: 'undo' })
        .expect(200);
      expect(body(undone)).toMatchObject({
        needsReply: false,
        lastHumanReplyAt: human.sentAt.toISOString(),
      });
      await prisma.conversation.update({
        where: { id },
        data: { lastInboundAt: timeAfterInbound(23) },
      });
      const newerTurn = await confirm(agentA.accessToken, human.id).expect(200);
      expect(body(newerTurn)).toMatchObject({ needsReply: true });
    } finally {
      await prisma.conversation.deleteMany({
        where: { id: { in: [id, unknownId, automatedId] } },
      });
    }
  });

  it('applies the same visibility rules to detail, history, sends, and status', async () => {
    for (const supervisor of [superAdmin, admin]) {
      await appRequest()
        .get(`/api/v1/conversations/${conversationBId}`)
        .set(bearer(supervisor.accessToken))
        .expect(200);
      await appRequest()
        .get(`/api/v1/conversations/${conversationBId}/messages`)
        .set(bearer(supervisor.accessToken))
        .expect(200);
    }

    await appRequest()
      .get(`/api/v1/conversations/${conversationAId}`)
      .set(bearer(agentA.accessToken))
      .expect(200);
    await appRequest()
      .get(`/api/v1/conversations/${conversationAId}/messages`)
      .set(bearer(agentA.accessToken))
      .expect(200);
    await appRequest()
      .get(`/api/v1/conversations/${conversationBId}`)
      .set(bearer(agentB.accessToken))
      .expect(200);
    await appRequest()
      .get(`/api/v1/conversations/${conversationBId}/messages`)
      .set(bearer(agentB.accessToken))
      .expect(200);
    await appRequest()
      .post(`/api/v1/conversations/${conversationAId}/messages`)
      .set(bearer(agentA.accessToken))
      .send({ text: 'Authorized synthetic reply', requestId: randomUUID() })
      .expect(202);
    await appRequest()
      .post(`/api/v1/conversations/${conversationBId}/messages`)
      .set(bearer(agentB.accessToken))
      .send({ text: 'Authorized synthetic reply', requestId: randomUUID() })
      .expect(202);
    for (const supervisor of [admin, superAdmin]) {
      await appRequest()
        .post(`/api/v1/conversations/${conversationAId}/messages`)
        .set(bearer(supervisor.accessToken))
        .send({
          text: 'Authorized synthetic supervisor reply',
          requestId: randomUUID(),
        })
        .expect(202);
    }
    await waitFor(() => {
      expect(fakeMessenger.sendTextMessage.mock.calls).toHaveLength(4);
    });
    await appRequest()
      .patch(`/api/v1/conversations/${conversationAId}/status`)
      .set(bearer(agentA.accessToken))
      .send({ status: 'IN_PROGRESS' })
      .expect(200);
    await appRequest()
      .patch(`/api/v1/conversations/${conversationAId}/status`)
      .set(bearer(admin.accessToken))
      .send({ status: 'WAITING_CUSTOMER' })
      .expect(200);
    await appRequest()
      .patch(`/api/v1/conversations/${conversationBId}/status`)
      .set(bearer(superAdmin.accessToken))
      .send({ status: 'IN_PROGRESS' })
      .expect(200);

    for (const outsider of [agentB, nonMemberAgent]) {
      await appRequest()
        .get(`/api/v1/conversations/${conversationAId}`)
        .set(bearer(outsider.accessToken))
        .expect(outsider.id === nonMemberAgent.id ? 404 : 403);
      await appRequest()
        .get(`/api/v1/conversations/${conversationAId}/messages`)
        .set(bearer(outsider.accessToken))
        .expect(outsider.id === nonMemberAgent.id ? 404 : 403);
      await appRequest()
        .post(`/api/v1/conversations/${conversationAId}/messages`)
        .set(bearer(outsider.accessToken))
        .send({ text: 'Unauthorized synthetic reply', requestId: randomUUID() })
        .expect(403);
      await appRequest()
        .patch(`/api/v1/conversations/${conversationAId}/status`)
        .set(bearer(outsider.accessToken))
        .send({ status: 'RESOLVED', outcome: 'No response' })
        .expect(403);
    }
  });

  it('authorizes realtime room joins using the same Page and assignment rules', async () => {
    const ownerSocket = await connectSocket(agentA.accessToken);
    const otherMemberSocket = await connectSocket(agentB.accessToken);
    const nonMemberSocket = await connectSocket(nonMemberAgent.accessToken);
    const adminSocket = await connectSocket(admin.accessToken);
    const superAdminSocket = await connectSocket(superAdmin.accessToken);

    await expectJoin(ownerSocket, conversationAId, true);
    await expectJoin(ownerSocket, conversationBId, false);
    await expectJoin(otherMemberSocket, conversationAId, false);
    await expectJoin(nonMemberSocket, conversationAId, false);
    await expectJoin(adminSocket, conversationAId, true);
    await expectJoin(superAdminSocket, conversationBId, true);
  });

  async function createSession(
    role: UserRole,
    label: string,
  ): Promise<Session> {
    const username = `${role.toLowerCase()}-${label.replace(/[^a-z]/gi, '').toLowerCase()}-${suffix}`;
    const user = await prisma.user.create({
      data: {
        username,
        email: `${username}@example.test`,
        firstName: label,
        lastName: 'Authorization',
        fullName: `${label} Authorization`,
        passwordHash: await argon2.hash(password),
        role,
        onboardingCompletedAt: new Date(),
        ...(role === 'AGENT' ? { agentProfile: { create: {} } } : {}),
      },
      select: { id: true },
    });
    userIds.push(user.id);
    const login = await appRequest()
      .post('/api/v1/auth/login')
      .send({ identifier: username, password })
      .expect(200);
    return {
      id: user.id,
      role,
      accessToken: body<{ accessToken: string }>(login).accessToken,
    };
  }

  async function createConversation(
    assignedAgentId: string,
    displayName: string,
    content: string,
    contactKey: string,
  ): Promise<string> {
    const now = new Date();
    const contact = await prisma.contact.create({
      data: {
        pageId,
        metaPsid: `${contactKey}-${suffix}`,
        displayName,
      },
      select: { id: true },
    });
    const conversation = await prisma.conversation.create({
      data: {
        pageId,
        contactId: contact.id,
        assignedAgentId,
        status: 'ASSIGNED',
        assignedAt: now,
        assignmentVersion: 1,
        openedAt: now,
        lastInboundAt: now,
        lastMessageAt: now,
        messages: {
          create: {
            metaMessageId: `matrix-${contactKey}-${suffix}`,
            direction: 'INBOUND',
            senderType: 'CUSTOMER',
            content,
            sentAt: now,
          },
        },
        assignments: {
          create: {
            toAgentId: assignedAgentId,
            assignmentType: 'MANUAL',
            assignedByUserId: superAdmin.id,
            assignmentVersion: 1,
          },
        },
      },
      select: { id: true },
    });
    return conversation.id;
  }

  async function list(
    session: Session,
    search?: string,
  ): Promise<ConversationList> {
    const response = await appRequest()
      .get('/api/v1/conversations')
      .query(search ? { search } : {})
      .set(bearer(session.accessToken))
      .expect(200);
    return body<ConversationList>(response);
  }

  async function connectSocket(token: string): Promise<Socket> {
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

  async function expectJoin(
    socket: Socket,
    conversationId: string,
    allowed: boolean,
  ) {
    const result = bodyRecord(
      await socket
        .timeout(3000)
        .emitWithAck('conversation.join', { conversationId }),
    );
    if (allowed) {
      expect(result).toMatchObject({ conversationId, joined: true });
    } else {
      expect(bodyRecord(result.error)).toMatchObject({ code: 'FORBIDDEN' });
    }
  }

  async function waitFor(assertion: () => void) {
    const timeoutAt = Date.now() + 5000;
    let lastError: unknown;
    while (Date.now() < timeoutAt) {
      try {
        assertion();
        return;
      } catch (error) {
        lastError = error;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw lastError;
  }

  function appRequest() {
    return request(baseUrl);
  }
});

function assertIsolatedLocalServices(): void {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('This E2E suite only runs in NODE_ENV=test.');
  }
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl)
    throw new Error('Set DATABASE_URL to an isolated local test database.');
  const parsedDatabaseUrl = new URL(databaseUrl);
  const databaseName = decodeURIComponent(parsedDatabaseUrl.pathname.slice(1));
  if (
    !['localhost', '127.0.0.1', '::1', '[::1]'].includes(
      parsedDatabaseUrl.hostname,
    ) ||
    !/(test|e2e|roundrobin|slice7|slice8)/i.test(databaseName)
  ) {
    throw new Error('This E2E suite requires an isolated local test database.');
  }
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl)
    throw new Error('Set REDIS_URL to an isolated local test Redis database.');
  const parsedRedisUrl = new URL(redisUrl);
  const redisDatabase = Number(parsedRedisUrl.pathname.slice(1) || '0');
  if (
    !['localhost', '127.0.0.1', '::1', '[::1]'].includes(
      parsedRedisUrl.hostname,
    ) ||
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

function bodyRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : {};
}
