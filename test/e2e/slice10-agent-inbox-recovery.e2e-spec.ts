import type { INestApplication } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import {
  AssignmentType,
  ConversationStatus,
  MessageDirection,
  MessageSenderType,
  MessageType,
  PageConnectionStatus,
  UserRole,
} from '@prisma/client';
import type { Queue } from 'bullmq';
import * as argon2 from 'argon2';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { io, Socket } from 'socket.io-client';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/core/config/configure-app';
import { PrismaService } from '../../src/core/database/prisma.service';
import { ReplyAttemptService } from '../../src/features/messages/application/reply-attempt.service';
import {
  MESSENGER_CLIENT,
  type MessengerClient,
} from '../../src/features/messages/application/messenger-client.port';
import { MESSAGE_REPLY_QUEUE } from '../../src/features/messages/application/reply-attempt-queue';

const suffix = randomUUID().slice(0, 12);
const password = 'Synthetic-Slice10-Password-42!';
const originalTimeoutHours = process.env.CONVERSATION_AUTO_REASSIGN_AFTER_HOURS;
const userIds: string[] = [];
const sockets: Socket[] = [];
let messageIdCounter = 0;
const fakeMediaUpload = jest.fn(
  (
    input: Parameters<NonNullable<MessengerClient['uploadMediaAttachment']>>[0],
  ) =>
    Promise.resolve({
      attachmentId: `slice10-media-attachment-${suffix}-${input.type}`,
    }),
);
const fakeMediaSend = jest.fn(
  (input: Parameters<NonNullable<MessengerClient['sendMediaAttachment']>>[0]) =>
    Promise.resolve({
      recipientId: input.recipientPsid,
      messageId: `slice10-media-${suffix}-${++messageIdCounter}`,
    }),
);

const fakeMessenger: jest.Mocked<MessengerClient> = {
  sendTextMessage: jest.fn(({ recipientPsid }) =>
    Promise.resolve({
      recipientId: recipientPsid,
      messageId: `slice10-meta-${suffix}-${++messageIdCounter}`,
    }),
  ),
  uploadMediaAttachment: fakeMediaUpload,
  sendMediaAttachment: fakeMediaSend,
};

type Session = {
  id: string;
  username: string;
  accessToken: string;
};

type TestApp = {
  app: INestApplication;
  module: TestingModule;
  server: Server;
};

type AuthResponse = {
  accessToken: string;
  user: { id: string; username: string; role: string };
};

type ConversationListResponse = {
  items: Array<{
    id: string;
    status: string;
    assignedAgentId: string | null;
    contact: { displayName: string | null };
    needsReply: boolean;
    isUnread: boolean;
  }>;
  total: number;
  page: number;
  limit: number;
};

type MessagePage = {
  items: Array<{ id: string; content: string | null; direction: string }>;
  nextCursor: string | null;
};

type AttemptResponse = {
  attempt: {
    id: string;
    requestId: string;
    status: string;
    message: { id: string; content: string; senderType: string } | null;
  };
};

describe('Slice 10 assigned inbox lifecycle and recovery (E2E)', () => {
  let app: INestApplication;
  let testModule: TestingModule | undefined;
  let httpServer: Server;
  let prisma: PrismaService;
  let pageId: string;
  let pageMetaId: string;
  let conversationId: string;
  let secondConversationId: string;
  let supervisor: Session;
  let agentA: Session;
  let agentB: Session;
  let replyQueuePaused = false;

  beforeAll(async () => {
    assertIsolatedLocalServices();
    process.env.CONVERSATION_AUTO_REASSIGN_AFTER_HOURS = '24';

    const started = await createTestApp();
    app = started.app;
    testModule = started.module;
    httpServer = started.server;
    prisma = app.get(PrismaService);
    await appRequest().get('/api/health/ready').expect(200);

    supervisor = await createUser(
      'slice10-supervisor',
      'Sam',
      'Supervisor',
      UserRole.SUPER_ADMIN,
    );
    agentA = await createUser(
      'slice10-agent-a',
      'Alex',
      'Agent',
      UserRole.AGENT,
    );
    agentB = await createUser(
      'slice10-agent-b',
      'Blair',
      'Agent',
      UserRole.AGENT,
    );

    const page = await prisma.facebookPage.create({
      data: {
        metaPageId: `slice10-page-${suffix}`,
        name: `Slice 10 Acceptance Page ${suffix}`,
        category: 'Acceptance',
        isActive: true,
        connectionStatus: PageConnectionStatus.HEALTHY,
      },
      select: { id: true, metaPageId: true },
    });
    pageId = page.id;
    pageMetaId = page.metaPageId;
    await prisma.pageAgent.createMany({
      data: [agentA.id, agentB.id].map((agentId) => ({
        pageId,
        agentId,
        isEnabled: true,
        maxActiveConversations: 5,
      })),
    });

    const initialMessages = [
      'History message 1',
      'History message 2',
      'History message 3',
      'History message 4',
    ];
    const firstConversation = await seedConversation({
      contactName: `Slice 10 Customer A ${suffix}`,
      senderPsid: `slice10-customer-a-${suffix}`,
      messages: initialMessages,
      assignedAgentId: null,
      status: ConversationStatus.UNASSIGNED,
    });
    conversationId = firstConversation.id;

    const secondConversation = await seedConversation({
      contactName: `Slice 10 Customer B ${suffix}`,
      senderPsid: `slice10-customer-b-${suffix}`,
      messages: ['Second agent inbox item'],
      assignedAgentId: agentB.id,
      status: ConversationStatus.ASSIGNED,
    });
    secondConversationId = secondConversation.id;
  });

  afterAll(async () => {
    for (const socket of sockets) socket.disconnect();
    try {
      if (replyQueuePaused && app) {
        await app
          .get<Queue>(getQueueToken(MESSAGE_REPLY_QUEUE))
          .resume()
          .catch(() => undefined);
      }
      if (prisma && pageId) {
        await prisma.facebookPage.deleteMany({ where: { id: pageId } });
      }
      if (prisma && userIds.length) {
        await prisma.user.deleteMany({ where: { id: { in: userIds } } });
      }
    } finally {
      if (app) await app.close();
      else await testModule?.close();
      if (originalTimeoutHours === undefined) {
        delete process.env.CONVERSATION_AUTO_REASSIGN_AFTER_HOURS;
      } else {
        process.env.CONVERSATION_AUTO_REASSIGN_AFTER_HOURS =
          originalTimeoutHours;
      }
    }
  });

  it('assigns, filters, pages history, replies, transfers, reconnects, and recovers a pending worker job after restart', async () => {
    const agentASocket = await connectSocket(agentA.accessToken);
    const agentBSocket = await connectSocket(agentB.accessToken);
    const supervisorSocket = await connectSocket(supervisor.accessToken);

    const unassignedList = await getConversationList(supervisor.accessToken, {
      status: ConversationStatus.UNASSIGNED,
      pageIds: [pageId],
      search: 'Slice 10 Customer A',
    });
    expect(unassignedList).toMatchObject({ total: 1, page: 1 });
    expect(unassignedList.items[0]).toMatchObject({
      id: conversationId,
      status: ConversationStatus.UNASSIGNED,
      assignedAgentId: null,
      needsReply: true,
    });
    expect(unassignedList.items[0].isUnread).toBe(true);

    expect(
      (
        await getConversationList(agentA.accessToken, {
          pageIds: [pageId],
          search: 'Slice 10 Customer A',
        })
      ).total,
    ).toBe(0);
    expect(
      (
        await getConversationList(agentB.accessToken, {
          pageIds: [pageId],
          search: 'Slice 10 Customer B',
        })
      ).items.map((item) => item.id),
    ).toEqual([secondConversationId]);

    const assignmentEvent = nextSocketEvent(
      agentASocket,
      'conversation.assigned',
    );
    await appRequest()
      .post(`/api/v1/conversations/${conversationId}/assign`)
      .set(bearer(supervisor.accessToken))
      .send({ agentId: agentA.id, reason: 'Slice 10 synthetic assignment' })
      .expect(201);
    expect(await assignmentEvent).toMatchObject({
      conversationId,
      assignedAgentId: agentA.id,
    });

    const agentAQueue = await getConversationList(agentA.accessToken, {
      assignedAgentId: agentA.id,
      status: ConversationStatus.ASSIGNED,
      pageIds: [pageId],
      unreadOnly: true,
      needsReplyOnly: true,
      search: 'Slice 10 Customer A',
      page: 1,
      limit: 1,
    });
    expect(agentAQueue).toMatchObject({ total: 1, page: 1, limit: 1 });
    expect(agentAQueue.items.map((item) => item.id)).toEqual([conversationId]);

    const filteredAgentBQueue = await getConversationList(agentB.accessToken, {
      assignedAgentId: agentB.id,
      status: ConversationStatus.ASSIGNED,
      pageIds: [pageId],
      search: 'Slice 10 Customer B',
    });
    expect(filteredAgentBQueue.items.map((item) => item.id)).toEqual([
      secondConversationId,
    ]);
    const supervisorAgentFilter = await getConversationList(
      supervisor.accessToken,
      {
        assignedAgentId: agentA.id,
        status: ConversationStatus.ASSIGNED,
        pageIds: [pageId],
      },
    );
    expect(supervisorAgentFilter.items.map((item) => item.id)).toEqual([
      conversationId,
    ]);

    const supervisorDetail = body<{
      id: string;
      assignments: Array<{ assignmentType: string; toAgentId: string }>;
    }>(
      await appRequest()
        .get(`/api/v1/conversations/${conversationId}`)
        .set(bearer(supervisor.accessToken))
        .expect(200),
    );
    expect(supervisorDetail.assignments).toHaveLength(1);
    expect(supervisorDetail.assignments[0]).toMatchObject({
      assignmentType: AssignmentType.MANUAL,
      toAgentId: agentA.id,
    });

    const firstHistoryPage = body<MessagePage>(
      await appRequest()
        .get(`/api/v1/conversations/${conversationId}/messages`)
        .query({ limit: 2 })
        .set(bearer(agentA.accessToken))
        .expect(200),
    );
    expect(firstHistoryPage.items.map((message) => message.content)).toEqual([
      'History message 4',
      'History message 3',
    ]);
    expect(firstHistoryPage.nextCursor).toBeTruthy();
    const secondHistoryPage = body<MessagePage>(
      await appRequest()
        .get(`/api/v1/conversations/${conversationId}/messages`)
        .query({ before: firstHistoryPage.nextCursor, limit: 2 })
        .set(bearer(agentA.accessToken))
        .expect(200),
    );
    expect(secondHistoryPage.items.map((message) => message.content)).toEqual([
      'History message 2',
      'History message 1',
    ]);
    expect(secondHistoryPage.nextCursor).toBeNull();

    expect(
      (await emitAck(agentASocket, 'conversation.join', { conversationId }))
        .joined,
    ).toBe(true);
    expect(
      (await emitAck(agentBSocket, 'conversation.join', { conversationId }))
        .error,
    ).toMatchObject({ code: 'FORBIDDEN' });
    expect(
      (await emitAck(supervisorSocket, 'conversation.join', { conversationId }))
        .joined,
    ).toBe(true);

    const firstRequestId = randomUUID();
    const firstSentEvent = nextSocketEvent(agentASocket, 'message.sent');
    const firstSend = body<AttemptResponse>(
      await appRequest()
        .post(`/api/v1/conversations/${conversationId}/messages`)
        .set(bearer(agentA.accessToken))
        .send({ text: 'Reply from original owner', requestId: firstRequestId })
        .expect(202),
    ).attempt;
    expect(firstSend.requestId).toBe(firstRequestId);
    const firstSent = await waitForAttemptStatus(
      conversationId,
      firstRequestId,
      agentA.accessToken,
      'SENT',
    );
    expect(firstSent.message).toMatchObject({
      content: 'Reply from original owner',
      senderType: MessageSenderType.AGENT,
    });
    expect(await firstSentEvent).toMatchObject({
      conversationId,
      message: { content: 'Reply from original owner' },
    });
    expect(fakeMessenger.sendTextMessage.mock.calls).toHaveLength(1);
    expect(fakeMessenger.sendTextMessage.mock.calls[0]?.[0]).toMatchObject({
      metaPageId: pageMetaId,
      recipientPsid: `slice10-customer-a-${suffix}`,
      text: 'Reply from original owner',
    });

    const ownerEvent = nextSocketEvent(agentASocket, 'conversation.reassigned');
    const replacementEvent = nextSocketEvent(
      agentBSocket,
      'conversation.reassigned',
    );
    await appRequest()
      .post(`/api/v1/conversations/${conversationId}/assign`)
      .set(bearer(supervisor.accessToken))
      .send({ agentId: agentB.id, reason: 'Slice 10 synthetic transfer' })
      .expect(201);
    expect(await ownerEvent).toMatchObject({
      conversationId,
      assignedAgentId: agentB.id,
      previousAgentId: agentA.id,
    });
    expect(await replacementEvent).toMatchObject({
      conversationId,
      assignedAgentId: agentB.id,
      previousAgentId: agentA.id,
    });

    await appRequest()
      .get(`/api/v1/conversations/${conversationId}`)
      .set(bearer(agentA.accessToken))
      .expect(403);
    await appRequest()
      .get(`/api/v1/conversations/${conversationId}/messages`)
      .set(bearer(agentA.accessToken))
      .expect(403);
    expect(
      (await emitAck(agentASocket, 'conversation.join', { conversationId }))
        .error,
    ).toMatchObject({ code: 'FORBIDDEN' });
    expect(
      (await emitAck(agentBSocket, 'conversation.join', { conversationId }))
        .joined,
    ).toBe(true);

    const replacementDetail = body<{
      assignments: Array<{
        assignmentType: string;
        fromAgentId: string | null;
        toAgentId: string;
      }>;
    }>(
      await appRequest()
        .get(`/api/v1/conversations/${conversationId}`)
        .set(bearer(agentB.accessToken))
        .expect(200),
    );
    expect(replacementDetail.assignments).toHaveLength(2);
    expect(replacementDetail.assignments[0]).toMatchObject({
      assignmentType: AssignmentType.MANUAL,
      fromAgentId: agentA.id,
      toAgentId: agentB.id,
    });
    const transferredHistory = body<MessagePage>(
      await appRequest()
        .get(`/api/v1/conversations/${conversationId}/messages`)
        .query({ limit: 10 })
        .set(bearer(agentB.accessToken))
        .expect(200),
    );
    expect(
      transferredHistory.items.map((message) => message.content),
    ).toContain('Reply from original owner');

    const disconnected = waitForSocketDisconnect(agentBSocket);
    agentBSocket.disconnect();
    await disconnected;
    const waitingCustomer = body<{ status: string }>(
      await appRequest()
        .patch(`/api/v1/conversations/${conversationId}/status`)
        .set(bearer(supervisor.accessToken))
        .send({ status: ConversationStatus.WAITING_CUSTOMER })
        .expect(200),
    );
    expect(waitingCustomer.status).toBe(ConversationStatus.WAITING_CUSTOMER);

    const reconnecting = waitForSocketConnect(agentBSocket);
    agentBSocket.connect();
    await reconnecting;
    expect(
      (await emitAck(agentBSocket, 'conversation.join', { conversationId }))
        .joined,
    ).toBe(true);
    const recoveredQueueSnapshot = await getConversationList(
      agentB.accessToken,
      {
        status: ConversationStatus.WAITING_CUSTOMER,
        search: 'Slice 10 Customer A',
        pageIds: [pageId],
      },
    );
    expect(recoveredQueueSnapshot.items.map((item) => item.id)).toEqual([
      conversationId,
    ]);

    const replyQueue = app.get<Queue>(getQueueToken(MESSAGE_REPLY_QUEUE));
    await replyQueue.pause();
    replyQueuePaused = true;
    const replyAttempts = app.get(ReplyAttemptService);
    const enqueueSpy = jest
      .spyOn(replyAttempts, 'enqueue')
      .mockResolvedValue(undefined);
    const recoveredRequestId = randomUUID();
    const sendsBeforeRecovery = fakeMessenger.sendTextMessage.mock.calls.length;
    const pendingAttempt = body<AttemptResponse>(
      await appRequest()
        .post(`/api/v1/conversations/${conversationId}/messages`)
        .set(bearer(agentB.accessToken))
        .send({
          text: 'Reply recovered after process restart',
          requestId: recoveredRequestId,
        })
        .expect(202),
    ).attempt;
    expect(pendingAttempt).toMatchObject({
      requestId: recoveredRequestId,
      status: 'PENDING',
    });
    expect(fakeMessenger.sendTextMessage.mock.calls).toHaveLength(
      sendsBeforeRecovery,
    );
    expect(
      await replyQueue.getJob(`reply-${pendingAttempt.id}`),
    ).toBeUndefined();

    for (const socket of sockets) socket.disconnect();
    await app.close();
    enqueueSpy.mockRestore();
    const restarted = await createTestApp();
    app = restarted.app;
    testModule = restarted.module;
    httpServer = restarted.server;
    prisma = app.get(PrismaService);
    await app.get<Queue>(getQueueToken(MESSAGE_REPLY_QUEUE)).resume();
    replyQueuePaused = false;

    const recoveredAttempt = await waitForAttemptStatus(
      conversationId,
      recoveredRequestId,
      agentB.accessToken,
      'SENT',
    );
    expect(recoveredAttempt.message).toMatchObject({
      content: 'Reply recovered after process restart',
      senderType: MessageSenderType.AGENT,
    });
    expect(fakeMessenger.sendTextMessage.mock.calls).toHaveLength(
      sendsBeforeRecovery + 1,
    );

    const replacementAfterRestart = await connectSocket(agentB.accessToken);
    expect(
      (
        await emitAck(replacementAfterRestart, 'conversation.join', {
          conversationId,
        })
      ).joined,
    ).toBe(true);
    const recoveredAfterRestart = await getConversationList(
      agentB.accessToken,
      {
        status: ConversationStatus.IN_PROGRESS,
        search: 'Slice 10 Customer A',
        pageIds: [pageId],
      },
    );
    expect(recoveredAfterRestart.items.map((item) => item.id)).toEqual([
      conversationId,
    ]);

    const statusEvent = nextSocketEvent(
      replacementAfterRestart,
      'conversation.status_changed',
    );
    const resolved = body<{ status: string; resolvedAt: string | null }>(
      await appRequest()
        .patch(`/api/v1/conversations/${conversationId}/status`)
        .set(bearer(agentB.accessToken))
        .send({ status: ConversationStatus.RESOLVED, outcome: 'No response' })
        .expect(200),
    );
    expect(resolved.status).toBe(ConversationStatus.RESOLVED);
    expect(typeof resolved.resolvedAt).toBe('string');
    expect(await statusEvent).toMatchObject({
      conversationId,
      status: ConversationStatus.RESOLVED,
    });

    const supervisorResolvedQueue = await getConversationList(
      supervisor.accessToken,
      {
        status: ConversationStatus.RESOLVED,
        assignedAgentId: agentB.id,
        pageIds: [pageId],
      },
    );
    expect(supervisorResolvedQueue.items.map((item) => item.id)).toEqual([
      conversationId,
    ]);
    expect(
      (
        await getConversationList(agentA.accessToken, {
          search: 'Slice 10 Customer A',
          pageIds: [pageId],
        })
      ).items.map((item) => item.id),
    ).not.toContain(conversationId);
    await appRequest()
      .patch(`/api/v1/conversations/${conversationId}/status`)
      .set(bearer(agentB.accessToken))
      .send({ status: ConversationStatus.UNASSIGNED })
      .expect(409);
    await appRequest()
      .patch(`/api/v1/conversations/${conversationId}/status`)
      .set(bearer(supervisor.accessToken))
      .send({ status: ConversationStatus.CLOSED })
      .expect(200);
    const reopened = body<{ id: string; status: ConversationStatus }>(
      await appRequest()
        .patch(`/api/v1/conversations/${conversationId}/status`)
        .set(bearer(supervisor.accessToken))
        .send({ status: ConversationStatus.UNASSIGNED })
        .expect(200),
    );
    expect(reopened.id).toBe(conversationId);
    expect([
      ConversationStatus.ASSIGNED,
      ConversationStatus.UNASSIGNED,
    ]).toContain(reopened.status);
    expect(
      await prisma.auditLog.findFirst({
        where: { action: 'conversation.reopened', resourceId: conversationId },
      }),
    ).toMatchObject({
      actorUserId: supervisor.id,
      metadata: { previousStatus: ConversationStatus.CLOSED },
    });
  });

  it('sends a supported media attachment once and stores only safe message metadata', async () => {
    const requestId = randomUUID();
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
    const firstResponse = await appRequest()
      .post(`/api/v1/conversations/${secondConversationId}/media`)
      .set(bearer(agentB.accessToken))
      .field('requestId', requestId)
      .attach('file', png, {
        filename: 'support-image.png',
        contentType: 'image/png',
      })
      .expect(202);
    const firstAttempt = (firstResponse.body as AttemptResponse).attempt;
    const sent = await waitForAttemptStatus(
      secondConversationId,
      requestId,
      agentB.accessToken,
      'SENT',
    );
    expect(sent.message?.id).toBeTruthy();

    const duplicateResponse = await appRequest()
      .post(`/api/v1/conversations/${secondConversationId}/media`)
      .set(bearer(agentB.accessToken))
      .field('requestId', requestId)
      .attach('file', png, {
        filename: 'support-image.png',
        contentType: 'image/png',
      })
      .expect(202);
    expect((duplicateResponse.body as AttemptResponse).attempt.id).toBe(
      firstAttempt.id,
    );
    const uploadCalls = fakeMediaUpload.mock.calls;
    const mediaSendCalls = fakeMediaSend.mock.calls;
    expect(uploadCalls).toHaveLength(1);
    expect(mediaSendCalls).toHaveLength(1);
    expect(uploadCalls[0]?.[0]).toMatchObject({
      metaPageId: pageMetaId,
      fileName: 'support-image.png',
      mimeType: 'image/png',
      bytes: png,
    });
    expect(mediaSendCalls[0]?.[0]).toMatchObject({
      metaPageId: pageMetaId,
      recipientPsid: `slice10-customer-b-${suffix}`,
      type: 'image',
      attachmentId: `slice10-media-attachment-${suffix}-image`,
    });

    const [attemptRecord, message, audit] = await Promise.all([
      prisma.messageSendAttempt.findUniqueOrThrow({
        where: {
          conversationId_actorId_requestId: {
            conversationId: secondConversationId,
            actorId: agentB.id,
            requestId,
          },
        },
      }),
      prisma.message.findUniqueOrThrow({
        where: { id: sent.message!.id },
      }),
      prisma.auditLog.findFirstOrThrow({
        where: { action: 'message.sent', resourceId: sent.message!.id },
      }),
    ]);
    expect(attemptRecord).toMatchObject({
      id: firstAttempt.id,
      status: 'SENT',
      mediaBytes: null,
      mediaFileName: 'support-image.png',
      metaAttachmentId: `slice10-media-attachment-${suffix}-image`,
    });
    expect(message).toMatchObject({
      messageType: MessageType.IMAGE,
      content: null,
      metadata: {
        attachment: {
          fileName: 'support-image.png',
          mimeType: 'image/png',
          sizeBytes: png.length,
        },
      },
    });
    expect(audit).toMatchObject({
      actorUserId: agentB.id,
      resourceType: 'message',
      resourceId: sent.message?.id,
    });
    expect(JSON.stringify(audit.metadata)).not.toContain('support-image.png');
    expect(JSON.stringify(audit.metadata)).not.toContain(png.toString('hex'));
    const storedMessages = await prisma.message.count({
      where: {
        conversationId: secondConversationId,
        senderType: MessageSenderType.AGENT,
      },
    });
    expect(storedMessages).toBe(1);

    fakeMediaSend.mockRejectedValueOnce(
      new Error('Synthetic provider timeout'),
    );
    const uncertainRequestId = randomUUID();
    await appRequest()
      .post(`/api/v1/conversations/${secondConversationId}/media`)
      .set(bearer(agentB.accessToken))
      .field('requestId', uncertainRequestId)
      .attach('file', png, {
        filename: 'uncertain-image.png',
        contentType: 'image/png',
      })
      .expect(202);
    const uncertainAttempt = await waitForAttemptStatus(
      secondConversationId,
      uncertainRequestId,
      agentB.accessToken,
      'UNKNOWN',
    );
    const uncertainRecord = await prisma.messageSendAttempt.findUniqueOrThrow({
      where: {
        conversationId_actorId_requestId: {
          conversationId: secondConversationId,
          actorId: agentB.id,
          requestId: uncertainRequestId,
        },
      },
    });
    expect(uncertainRecord).toMatchObject({
      id: uncertainAttempt.id,
      status: 'UNKNOWN',
      mediaBytes: null,
      mediaFileName: 'uncertain-image.png',
    });
    await appRequest()
      .post(`/api/v1/conversations/${secondConversationId}/media`)
      .set(bearer(agentB.accessToken))
      .field('requestId', uncertainRequestId)
      .attach('file', png, {
        filename: 'uncertain-image.png',
        contentType: 'image/png',
      })
      .expect(202);
    expect(fakeMediaSend.mock.calls).toHaveLength(2);
    const unknownAudit = await prisma.auditLog.findFirstOrThrow({
      where: {
        action: 'message.send_unknown',
        resourceId: secondConversationId,
      },
    });
    expect(JSON.stringify(unknownAudit.metadata)).not.toContain(
      'uncertain-image.png',
    );

    const visibleAudit = await appRequest()
      .get('/api/v1/audit-logs')
      .query({ action: 'message.sent', resourceType: 'message' })
      .set(bearer(supervisor.accessToken))
      .expect(200);
    const visibleAuditBody = visibleAudit.body as {
      items: Array<{
        actorUserId: string;
        action: string;
        resourceType: string;
        resourceId: string;
        metadata: Record<string, unknown> | null;
      }>;
    };
    expect(visibleAuditBody.items[0]).toMatchObject({
      actorUserId: agentB.id,
      action: 'message.sent',
      resourceType: 'message',
      resourceId: sent.message?.id,
    });
    expect(JSON.stringify(visibleAuditBody.items[0]?.metadata)).not.toContain(
      'support-image.png',
    );
    await appRequest()
      .get('/api/v1/audit-logs')
      .set(bearer(agentB.accessToken))
      .expect(403);
  });

  async function createUser(
    label: string,
    firstName: string,
    lastName: string,
    role: UserRole,
  ): Promise<Session> {
    const username = `${label}-${suffix}`;
    const user = await prisma.user.create({
      data: {
        username,
        email: `${username}@example.test`,
        firstName,
        lastName,
        fullName: `${firstName} ${lastName}`,
        passwordHash: await argon2.hash(password),
        role,
        onboardingCompletedAt: new Date(),
        ...(role === UserRole.AGENT
          ? { agentProfile: { create: { maxActiveConversations: 5 } } }
          : {}),
      },
      select: { id: true, username: true },
    });
    userIds.push(user.id);
    const response = await appRequest()
      .post('/api/v1/auth/login')
      .send({ identifier: username, password })
      .expect(200);
    const session = response.body as AuthResponse;
    expect(session.user).toMatchObject({
      id: user.id,
      username,
      role,
    });
    return { id: user.id, username, accessToken: session.accessToken };
  }

  async function seedConversation(input: {
    contactName: string;
    senderPsid: string;
    messages: string[];
    assignedAgentId: string | null;
    status: ConversationStatus;
  }): Promise<{ id: string; lastInboundAt: Date }> {
    const startAt = new Date(Date.now() - input.messages.length * 1_000);
    const messageRows = input.messages.map((content, index) => ({
      metaMessageId: `slice10-${suffix}-${input.senderPsid}-${index}`,
      direction: MessageDirection.INBOUND,
      senderType: MessageSenderType.CUSTOMER,
      messageType: MessageType.TEXT,
      content,
      sentAt: new Date(startAt.getTime() + index * 1_000),
    }));
    const lastInboundAt = messageRows[messageRows.length - 1].sentAt;
    const contact = await prisma.contact.create({
      data: {
        pageId,
        metaPsid: input.senderPsid,
        displayName: input.contactName,
      },
      select: { id: true },
    });
    const conversation = await prisma.conversation.create({
      data: {
        pageId,
        contactId: contact.id,
        assignedAgentId: input.assignedAgentId,
        assignedAt: input.assignedAgentId ? new Date() : null,
        assignmentVersion: input.assignedAgentId ? 1 : 0,
        status: input.status,
        openedAt: startAt,
        lastInboundAt,
        lastMessageAt: lastInboundAt,
        messages: { create: messageRows },
        ...(input.assignedAgentId
          ? {
              assignments: {
                create: {
                  fromAgentId: null,
                  toAgentId: input.assignedAgentId,
                  assignmentType: AssignmentType.ROUND_ROBIN,
                  assignmentVersion: 1,
                },
              },
            }
          : {}),
      },
      select: { id: true },
    });
    return { id: conversation.id, lastInboundAt };
  }

  async function getConversationList(
    token: string,
    query: Record<string, string | number | boolean | string[]>,
  ): Promise<ConversationListResponse> {
    const response = await appRequest()
      .get('/api/v1/conversations')
      .query(query)
      .set(bearer(token))
      .expect(200);
    return response.body as ConversationListResponse;
  }

  async function waitForAttemptStatus(
    id: string,
    requestId: string,
    token: string,
    expectedStatus: string,
  ): Promise<AttemptResponse['attempt']> {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const response = await appRequest()
        .get(`/api/v1/conversations/${id}/message-attempts/${requestId}`)
        .set(bearer(token))
        .expect(200);
      const value = (response.body as AttemptResponse).attempt;
      if (value.status === expectedStatus) return value;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Reply attempt did not reach ${expectedStatus}.`);
  }

  async function connectSocket(token: string): Promise<Socket> {
    const address = httpServer.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected an HTTP TCP listener.');
    }
    const socket = io(`http://127.0.0.1:${address.port}/realtime`, {
      auth: { token },
      transports: ['websocket'],
      reconnection: false,
      timeout: 3000,
    });
    sockets.push(socket);
    await waitForSocketConnect(socket);
    return socket;
  }

  function appRequest() {
    return request(httpServer);
  }
});

async function createTestApp(): Promise<TestApp> {
  const module = await Test.createTestingModule({ imports: [AppModule] })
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
  return { app, module, server };
}

function assertIsolatedLocalServices(): void {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('This E2E suite only runs in NODE_ENV=test.');
  }
  const localHosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('Set DATABASE_URL to an isolated Slice 10 test database.');
  }
  const database = new URL(databaseUrl);
  const databaseName = decodeURIComponent(database.pathname.slice(1));
  if (
    !localHosts.has(database.hostname) ||
    Number(database.port || '5432') === 5432 ||
    !/(test|e2e|slice10)/i.test(databaseName)
  ) {
    throw new Error(
      'Slice 10 E2E requires an isolated local PostgreSQL database.',
    );
  }

  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) {
    throw new Error(
      'Set REDIS_URL to an isolated Slice 10 test Redis database.',
    );
  }
  const redis = new URL(redisUrl);
  const redisDatabase = Number(redis.pathname.slice(1) || '0');
  if (
    !localHosts.has(redis.hostname) ||
    Number(redis.port || '6379') === 6379 ||
    !Number.isInteger(redisDatabase) ||
    redisDatabase < 1
  ) {
    throw new Error('Slice 10 E2E requires an isolated local Redis database.');
  }
}

async function emitAck(
  socket: Socket,
  event: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const result: unknown = await socket.timeout(3000).emitWithAck(event, body);
  return asRecord(result);
}

function nextSocketEvent(
  socket: Socket,
  eventName: string,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.off(eventName, listener);
      reject(new Error(`Timed out waiting for ${eventName}.`));
    }, 5000);
    const listener = (value: unknown) => {
      clearTimeout(timeout);
      resolve(asRecord(value));
    };
    socket.once(eventName, listener);
  });
}

function waitForSocketConnect(socket: Socket): Promise<void> {
  if (socket.connected) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off('connect', connected);
      socket.off('connect_error', failed);
      reject(new Error('Socket did not connect.'));
    }, 5000);
    const connected = () => {
      clearTimeout(timer);
      socket.off('connect_error', failed);
      resolve();
    };
    const failed = (error: Error) => {
      clearTimeout(timer);
      socket.off('connect', connected);
      reject(error);
    };
    socket.once('connect', connected);
    socket.once('connect_error', failed);
  });
}

function waitForSocketDisconnect(socket: Socket): Promise<void> {
  if (!socket.connected) return Promise.resolve();
  return new Promise((resolve) => socket.once('disconnect', () => resolve()));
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
