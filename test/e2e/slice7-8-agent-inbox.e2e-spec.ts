import type { INestApplication } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import { PresenceStatus, ReplyDeadlineState } from '@prisma/client';
import type { Queue } from 'bullmq';
import type { Server } from 'node:http';
import { createHmac, randomUUID } from 'node:crypto';
import * as argon2 from 'argon2';
import { io, Socket } from 'socket.io-client';
import request from 'supertest';
import { PrismaService } from '../../src/core/database/prisma.service';
import { configureApp } from '../../src/core/config/configure-app';
import { validateEnvironment } from '../../src/core/config/configuration';
import { AppModule } from '../../src/app.module';
import { TimeoutHandoffService } from '../../src/features/conversations/application/timeout-handoff.service';
import {
  TIMEOUT_HANDOFF_QUEUE,
  TIMEOUT_HANDOFF_SCHEDULE_JOB,
} from '../../src/features/conversations/application/timeout-handoff.constants';
import {
  MESSENGER_CLIENT,
  type MessengerClient,
} from '../../src/features/messages/application/messenger-client.port';
import { MESSAGE_REPLY_QUEUE } from '../../src/features/messages/application/reply-attempt-queue';

const suffix = randomUUID().slice(0, 12);
const appSecret = 'e2e-app-secret-test-only';
const adminUsername = `s7-8-super-${suffix}`;
const adminEmail = `${adminUsername}@example.test`;
const adminPassword = 'e2e-round-robin-admin-password-42!';
const originalTimeoutHours = process.env.CONVERSATION_AUTO_REASSIGN_AFTER_HOURS;
const userIds: string[] = [];
const pageMetaIds: string[] = [];

type AgentSession = {
  id: string;
  username: string;
  email: string;
  accessToken: string;
};

type ConversationRecord = {
  id: string;
  pageId: string;
  assignedAgentId: string | null;
  assignedAt: Date | null;
  status: string;
};

type InboundEvent = {
  pageMetaId: string;
  senderPsid: string;
  metaMessageId: string;
  timestamp: Date;
  text: string;
};

type AuthResponse = {
  accessToken: string;
  refreshToken: string;
  user: {
    id: string;
    username: string;
    role: string;
    email?: string;
    firstName?: string;
    lastName?: string;
    mustChangePassword?: boolean;
  };
};

describe('Slice 7/8 Agent inbox acceptance (E2E)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let httpServer: Server;
  let baseUrl: string;
  let adminToken: string;
  let testModule: TestingModule | undefined;
  let fakeMessageId = 0;
  let sharedExpiredWindowAgent: AgentSession | null = null;
  const sockets: Socket[] = [];
  const fakeMessenger: jest.Mocked<MessengerClient> = {
    sendTextMessage: jest.fn(({ recipientPsid }) =>
      Promise.resolve({
        recipientId: recipientPsid,
        messageId: `fake-meta-send-${suffix}-${++fakeMessageId}`,
      }),
    ),
  };

  beforeAll(async () => {
    assertIsolatedLocalServices();
    process.env.CONVERSATION_AUTO_REASSIGN_AFTER_HOURS = '24';
    const running = await startTestApp();
    app = running.app;
    testModule = running.module;
    httpServer = running.httpServer;
    baseUrl = running.baseUrl;
    prisma = running.prisma;

    await appRequest().get('/api/health/ready').expect(200);
    const admin = await prisma.user.create({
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
    const session = body<AuthResponse>(login);
    adminToken = session.accessToken;
    expect(session.user).toMatchObject({
      id: admin.id,
      username: adminUsername,
      role: 'SUPER_ADMIN',
    });
    expect(
      await prisma.refreshToken.findFirst({
        where: { userId: admin.id, revokedAt: null },
        select: { id: true },
      }),
    ).not.toBeNull();
  });

  afterAll(async () => {
    for (const socket of sockets) socket.disconnect();
    try {
      if (prisma) {
        await prisma.webhookEventReceipt.deleteMany({
          where: { pageMetaId: { in: pageMetaIds } },
        });
        await prisma.facebookPage.deleteMany({
          where: { metaPageId: { in: pageMetaIds } },
        });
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

  it('uses authenticated Page membership and sends one Page-bound reply per request ID', async () => {
    const page = await createActivePage('Idempotency Page');
    const [agentA, agentB] = await Promise.all([
      createAgent('Inbox Owner A', 5),
      createAgent('Inbox Owner B', 5),
    ]);
    await Promise.all([
      addPageMember(page.id, agentA, 5),
      addPageMember(page.id, agentB, 5),
      setPresence(agentA, 'ONLINE', true),
      setPresence(agentB, 'ONLINE', true),
    ]);

    const inbound = makeInbound(page.metaPageId, `customer-${suffix}-reply`);
    await sendInbound(inbound);
    const conversation = await waitForConversation(page.id, inbound.senderPsid);
    expect([agentA.id, agentB.id]).toContain(conversation.assignedAgentId);
    const owner = conversation.assignedAgentId === agentA.id ? agentA : agentB;
    const other = owner.id === agentA.id ? agentB : agentA;

    const detailResponse = await appRequest()
      .get(`/api/v1/conversations/${conversation.id}`)
      .set(bearer(owner.accessToken))
      .expect(200);
    const detail = body<{
      id: string;
      pageId: string;
      page: { id: string; name: string };
    }>(detailResponse);
    expect(detail).toMatchObject({
      id: conversation.id,
      pageId: page.id,
      page: { id: page.id, name: 'Idempotency Page' },
    });

    const eligibility = body<{
      allowed: boolean;
      reason: string | null;
      expiresAt: string | null;
    }>(
      await appRequest()
        .get(`/api/v1/conversations/${conversation.id}/reply-eligibility`)
        .set(bearer(owner.accessToken))
        .expect(200),
    );
    expect(eligibility.allowed).toBe(true);
    expect(eligibility.reason).toBeNull();
    expect(typeof eligibility.expiresAt).toBe('string');

    const listResponse = await appRequest()
      .get('/api/v1/conversations')
      .query({ pageIds: [page.id] })
      .set(bearer(owner.accessToken))
      .expect(200);
    const visible = body<{
      items: Array<{
        id: string;
        pageId: string;
        page: { id: string; name: string };
      }>;
    }>(listResponse).items.find(({ id }) => id === conversation.id);
    expect(visible).toMatchObject({
      id: conversation.id,
      pageId: page.id,
      page: { id: page.id, name: 'Idempotency Page' },
    });
    await appRequest()
      .get(`/api/v1/conversations/${conversation.id}`)
      .set(bearer(other.accessToken))
      .expect(403);

    fakeMessenger.sendTextMessage.mockClear();
    const requestId = randomUUID();
    const payload = {
      text: 'Synthetic reply from the assigned agent',
      requestId,
    };
    const firstResponse = await appRequest()
      .post(`/api/v1/conversations/${conversation.id}/messages`)
      .set(bearer(owner.accessToken))
      .send(payload)
      .expect(202);
    const firstAttempt = body<{
      attempt: { id: string; requestId: string; status: string };
    }>(firstResponse).attempt;
    expect(typeof firstAttempt.id).toBe('string');
    expect(firstAttempt.requestId).toBe(requestId);
    expect(['PENDING', 'SENT', 'FAILED', 'UNKNOWN']).toContain(
      firstAttempt.status,
    );
    const sentAttempt = await waitForAttemptStatus(
      conversation.id,
      owner.accessToken,
      requestId,
      'SENT',
    );
    expect(sentAttempt.message).toMatchObject({
      content: payload.text,
      direction: 'OUTBOUND',
      senderType: 'AGENT',
    });
    expect(fakeMessenger.sendTextMessage.mock.calls).toHaveLength(1);
    expect(fakeMessenger.sendTextMessage.mock.calls[0]).toEqual([
      {
        metaPageId: page.metaPageId,
        recipientPsid: inbound.senderPsid,
        text: payload.text,
      },
    ]);

    const duplicateResponse = await appRequest()
      .post(`/api/v1/conversations/${conversation.id}/messages`)
      .set(bearer(owner.accessToken))
      .send(payload)
      .expect(202);
    expect(
      body<{
        attempt: { id: string; requestId: string; status: string };
      }>(duplicateResponse).attempt,
    ).toMatchObject({
      id: firstAttempt.id,
      requestId,
      status: 'SENT',
    });
    expect(fakeMessenger.sendTextMessage.mock.calls).toHaveLength(1);

    await appRequest()
      .post(`/api/v1/conversations/${conversation.id}/messages`)
      .set(bearer(owner.accessToken))
      .send({ ...payload, text: 'Changed content for the same request ID' })
      .expect(409);
    const attemptResponse = await appRequest()
      .get(
        `/api/v1/conversations/${conversation.id}/message-attempts/${requestId}`,
      )
      .set(bearer(owner.accessToken))
      .expect(200);
    expect(
      body<{
        attempt: { id: string; requestId: string; status: string };
      }>(attemptResponse).attempt,
    ).toMatchObject({
      id: firstAttempt.id,
      requestId,
      status: 'SENT',
    });
    expect(
      await prisma.message.count({
        where: { conversationId: conversation.id, direction: 'OUTBOUND' },
      }),
    ).toBe(1);

    const deadline = await waitForDeadline(conversation.id);
    expect(deadline.state).toBe('COMPLETED');

    const ownerSocket = await connectSocket(owner.accessToken);
    const joined: unknown = await ownerSocket
      .timeout(3000)
      .emitWithAck('conversation.join', { conversationId: conversation.id });
    expect(asRecord(joined).joined).toBe(true);

    await appRequest()
      .post(`/api/v1/conversations/${conversation.id}/assign`)
      .set(bearer(adminToken))
      .send({ agentId: other.id, reason: 'Synthetic coverage transfer' })
      .expect(201);

    await expectDeniedGet(
      `/api/v1/conversations/${conversation.id}`,
      owner.accessToken,
      inbound.text,
    );
    await expectDeniedGet(
      `/api/v1/conversations/${conversation.id}/messages`,
      owner.accessToken,
      inbound.text,
    );
    const revokedAttempt = await expectDeniedGet(
      `/api/v1/conversations/${conversation.id}/message-attempts/${requestId}`,
      owner.accessToken,
      inbound.text,
    );
    expect(asRecord(revokedAttempt.body)).not.toHaveProperty('attempt');
    const deniedRejoin: unknown = await ownerSocket
      .timeout(3000)
      .emitWithAck('conversation.join', { conversationId: conversation.id });
    expect(asRecord(asRecord(deniedRejoin).error).code).toBe('FORBIDDEN');
    await appRequest()
      .get(`/api/v1/conversations/${conversation.id}`)
      .set(bearer(other.accessToken))
      .expect(200);
  });

  it('persists the assigned-Page checklist, rejects stale Pages, and clears unread counts when read', async () => {
    const page = await createActivePage('Checklist Assigned Page');
    const unassignedPage = await createActivePage('Checklist Unassigned Page');
    const agent = await createAgent('Checklist Agent', 5);
    const noMembershipAgent = await createAgent('Checklist Empty Agent', 5);
    await Promise.all([
      addPageMember(page.id, agent, 5),
      setPresence(agent, 'ONLINE', true),
    ]);

    const inbound = makeInbound(page.metaPageId, `checklist-${suffix}`);
    await sendInbound(inbound);
    const conversation = await waitForConversation(page.id, inbound.senderPsid);
    expect(conversation.assignedAgentId).toBe(agent.id);

    const initial = body<{
      items: Array<{ id: string; name: string; unreadCount: number }>;
      selectedPageIds: string[];
    }>(
      await appRequest()
        .get('/api/v1/agents/me/inbox-pages')
        .set(bearer(agent.accessToken))
        .expect(200),
    );
    expect(initial).toEqual({
      items: [
        {
          id: page.id,
          name: 'Checklist Assigned Page',
          unreadCount: 1,
        },
      ],
      selectedPageIds: [],
    });

    const saved = body<{
      items: Array<{ id: string; unreadCount: number }>;
      selectedPageIds: string[];
    }>(
      await appRequest()
        .put('/api/v1/agents/me/inbox-pages')
        .set(bearer(agent.accessToken))
        .send({ selectedPageIds: [page.id] })
        .expect(200),
    );
    expect(saved.selectedPageIds).toEqual([page.id]);

    const reloaded = body<{
      items: Array<{ id: string; unreadCount: number }>;
      selectedPageIds: string[];
    }>(
      await appRequest()
        .get('/api/v1/agents/me/inbox-pages')
        .set(bearer(agent.accessToken))
        .expect(200),
    );
    expect(reloaded.selectedPageIds).toEqual([page.id]);
    expect(reloaded.items).toEqual([
      { id: page.id, name: 'Checklist Assigned Page', unreadCount: 1 },
    ]);

    await appRequest()
      .put('/api/v1/agents/me/inbox-pages')
      .set(bearer(agent.accessToken))
      .send({ selectedPageIds: [page.id, unassignedPage.id] })
      .expect(400);
    const stalePageId = randomUUID();
    await appRequest()
      .put('/api/v1/agents/me/inbox-pages')
      .set(bearer(agent.accessToken))
      .send({ selectedPageIds: [page.id, stalePageId] })
      .expect(400);

    const selectionAfterRejectedUpdates = body<{
      selectedPageIds: string[];
    }>(
      await appRequest()
        .get('/api/v1/agents/me/inbox-pages')
        .set(bearer(agent.accessToken))
        .expect(200),
    );
    expect(selectionAfterRejectedUpdates.selectedPageIds).toEqual([page.id]);

    await prisma.agentInboxPreference.update({
      where: { agentId: agent.id },
      data: { selectedPageIds: [page.id, stalePageId] },
    });
    const filteredStaleSelection = body<{
      items: Array<{ id: string; unreadCount: number }>;
      selectedPageIds: string[];
    }>(
      await appRequest()
        .get('/api/v1/agents/me/inbox-pages')
        .set(bearer(agent.accessToken))
        .expect(200),
    );
    expect(filteredStaleSelection.selectedPageIds).toEqual([page.id]);

    const newestInbound = await waitForMessage(
      conversation.id,
      inbound.metaMessageId,
    );
    const readMarker = body<{
      conversationId: string;
      lastReadMessageId: string | null;
      lastReadMessageAt: string | null;
    }>(
      await appRequest()
        .post(`/api/v1/conversations/${conversation.id}/read`)
        .set(bearer(agent.accessToken))
        .expect(200),
    );
    expect(readMarker).toMatchObject({
      conversationId: conversation.id,
      lastReadMessageId: newestInbound.id,
    });
    expect(readMarker.lastReadMessageAt).toEqual(expect.any(String));

    const readPages = body<{
      items: Array<{ id: string; unreadCount: number }>;
      selectedPageIds: string[];
    }>(
      await appRequest()
        .get('/api/v1/agents/me/inbox-pages')
        .set(bearer(agent.accessToken))
        .expect(200),
    );
    expect(readPages.items).toEqual([
      { id: page.id, name: 'Checklist Assigned Page', unreadCount: 0 },
    ]);
    expect(readPages.selectedPageIds).toEqual([page.id]);

    const emptyMembership = body<{
      items: Array<{ id: string; unreadCount: number }>;
      selectedPageIds: string[];
    }>(
      await appRequest()
        .get('/api/v1/agents/me/inbox-pages')
        .set(bearer(noMembershipAgent.accessToken))
        .expect(200),
    );
    expect(emptyMembership).toEqual({ items: [], selectedPageIds: [] });

    await prisma.pageAgent.update({
      where: { pageId_agentId: { pageId: page.id, agentId: agent.id } },
      data: { isEnabled: false },
    });
    const removedMembership = body<{
      items: Array<{ id: string; unreadCount: number }>;
      selectedPageIds: string[];
    }>(
      await appRequest()
        .get('/api/v1/agents/me/inbox-pages')
        .set(bearer(agent.accessToken))
        .expect(200),
    );
    expect(removedMembership).toEqual({ items: [], selectedPageIds: [] });
  });

  it('uses fresh presence and both capacity ceilings, then requeues on Page membership removal', async () => {
    const page = await createActivePage('Capacity Page');
    const owner = await createAgent('Capacity Owner', 1);
    const replacement = await createAgent('Capacity Replacement', 5);
    await Promise.all([
      addPageMember(page.id, owner, 5),
      addPageMember(page.id, replacement, 5),
      setPresence(owner, 'ONLINE', true),
      setPresence(replacement, 'OFFLINE', false),
    ]);

    const firstInbound = makeInbound(page.metaPageId, `capacity-one-${suffix}`);
    await sendInbound(firstInbound);
    const first = await waitForConversation(page.id, firstInbound.senderPsid);
    expect(first.assignedAgentId).toBe(owner.id);

    const secondInbound = makeInbound(
      page.metaPageId,
      `capacity-two-${suffix}`,
    );
    await sendInbound(secondInbound);
    const second = await waitForConversationCreated(
      page.id,
      secondInbound.senderPsid,
    );
    expect(second.assignedAgentId).toBeNull();
    expect(second.status).toBe('UNASSIGNED');

    await setPresence(replacement, 'ONLINE', true);
    await waitForAssignedAgent(
      page.id,
      secondInbound.senderPsid,
      replacement.id,
    );

    const ownerSocket = await connectSocket(owner.accessToken);
    const joined: unknown = await ownerSocket
      .timeout(3000)
      .emitWithAck('conversation.join', { conversationId: first.id });
    expect(asRecord(joined).joined).toBe(true);

    await appRequest()
      .delete(`/api/v1/pages/${page.id}/agents/${owner.id}`)
      .set(bearer(adminToken))
      .expect(200);
    await waitForAssignedAgent(
      page.id,
      firstInbound.senderPsid,
      replacement.id,
    );
    await expectDeniedGet(
      `/api/v1/conversations/${first.id}`,
      owner.accessToken,
      firstInbound.text,
    );
    await expectDeniedGet(
      `/api/v1/conversations/${first.id}/messages`,
      owner.accessToken,
      firstInbound.text,
    );
    const deniedRejoin: unknown = await ownerSocket
      .timeout(3000)
      .emitWithAck('conversation.join', { conversationId: first.id });
    expect(asRecord(asRecord(deniedRejoin).error).code).toBe('FORBIDDEN');
    await appRequest()
      .get(`/api/v1/conversations/${first.id}`)
      .set(bearer(replacement.accessToken))
      .expect(200);
  });

  it('persists the original reply deadline and permits only one automatic handoff per unanswered period', async () => {
    const page = await createActivePage('Timeout Page');
    const [agentA, agentB] = await Promise.all([
      createAgent('Timeout Agent A', 5),
      createAgent('Timeout Agent B', 5),
    ]);
    await Promise.all([
      addPageMember(page.id, agentA, 5),
      addPageMember(page.id, agentB, 5),
      setPresence(agentA, 'ONLINE', true),
      setPresence(agentB, 'ONLINE', true),
    ]);

    const inbound = makeInbound(page.metaPageId, `timeout-${suffix}`);
    await sendInbound(inbound);
    const conversation = await waitForConversation(page.id, inbound.senderPsid);
    const originalOwnerId = conversation.assignedAgentId;
    expect([agentA.id, agentB.id]).toContain(originalOwnerId);

    const activeDeadline = await waitForDeadline(conversation.id);
    expect(activeDeadline).toMatchObject({
      pageId: page.id,
      currentOwnerAgentId: originalOwnerId,
      replyTimeoutHours: 24,
      state: 'ACTIVE',
    });
    expect(Number.isInteger(activeDeadline.assignmentVersion)).toBe(true);
    const waitStartedAt = activeDeadline.replyWaitStartedAt.getTime();
    const assignedAt = conversation.assignedAt?.getTime() ?? 0;
    expect(waitStartedAt).toBeGreaterThanOrEqual(
      Math.max(inbound.timestamp.getTime(), assignedAt),
    );
    expect(activeDeadline.replyDeadlineAt.getTime() - waitStartedAt).toBe(
      24 * 60 * 60 * 1000,
    );
    const savedDeadline = activeDeadline.replyDeadlineAt.toISOString();
    const conversationBeforeFollowUp =
      await prisma.conversation.findUniqueOrThrow({
        where: { id: conversation.id },
        select: {
          status: true,
          assignedAgentId: true,
          assignmentVersion: true,
          lastInboundAt: true,
          lastHumanReplyAt: true,
        },
      });
    const deadlineRowsBefore = await readDeadlineRows(conversation.id);

    const followUpInbound = makeInbound(
      page.metaPageId,
      inbound.senderPsid,
      Date.now() + 1,
      `timeout-follow-up-${suffix}`,
    );
    await sendInbound(followUpInbound);
    await waitForMessage(conversation.id, followUpInbound.metaMessageId);
    const conversationAfterFollowUp =
      await prisma.conversation.findUniqueOrThrow({
        where: { id: conversation.id },
        select: {
          status: true,
          assignedAgentId: true,
          assignmentVersion: true,
          lastInboundAt: true,
          lastHumanReplyAt: true,
        },
      });
    const deadlineRowsAfter = await readDeadlineRows(conversation.id);
    expect({
      before: {
        conversation: serializeConversationTiming(conversationBeforeFollowUp),
        deadlines: deadlineRowsBefore,
      },
      after: {
        conversation: serializeConversationTiming(conversationAfterFollowUp),
        deadlines: deadlineRowsAfter,
      },
    }).toMatchObject({
      after: { deadlines: deadlineRowsBefore },
    });
    expect(deadlineRowsBefore).toHaveLength(1);
    expect(deadlineRowsBefore[0]).toMatchObject({
      id: activeDeadline.id,
      state: 'ACTIVE',
      currentOwnerAgentId: originalOwnerId,
      assignmentVersion: activeDeadline.assignmentVersion,
      replyDeadlineAt: savedDeadline,
      replyTimeoutHours: 24,
    });

    const dueUpdate = await prisma.conversationReplyDeadline.updateMany({
      where: { conversationId: conversation.id, state: 'ACTIVE' },
      data: { replyDeadlineAt: new Date(Date.now() - 1000) },
    });
    expect(dueUpdate.count).toBe(1);
    await app.get(TimeoutHandoffService).processDueDeadlines();

    const handedOffConversation = await prisma.conversation.findUniqueOrThrow({
      where: { id: conversation.id },
      select: { assignedAgentId: true },
    });
    expect(handedOffConversation.assignedAgentId).not.toBe(originalOwnerId);
    const handedOffDeadline = await waitForDeadline(conversation.id);
    expect(handedOffDeadline).toMatchObject({
      state: 'HANDED_OFF',
      replyTimeoutHours: 24,
    });
    expect(handedOffDeadline.actualHandoffAt).toBeInstanceOf(Date);
    const timeoutAssignments = await prisma.conversationAssignment.findMany({
      where: {
        conversationId: conversation.id,
        assignmentType: 'AUTO_REASSIGN',
      },
      orderBy: { createdAt: 'asc' },
    });
    expect(timeoutAssignments).toHaveLength(1);
    expect(timeoutAssignments[0]).toMatchObject({
      fromAgentId: originalOwnerId,
      toAgentId: handedOffConversation.assignedAgentId,
      reason: 'REPLY_TIMEOUT',
    });
    expect(timeoutAssignments[0].createdAt).toBeInstanceOf(Date);

    const detail = body<{
      replyDeadlineState: string;
      replyDeadlineAt: string;
      replyTimeoutHours: number;
      isReplyOverdue: boolean;
    }>(
      await appRequest()
        .get(`/api/v1/conversations/${conversation.id}`)
        .set(bearer(adminToken))
        .expect(200),
    );
    expect(detail).toMatchObject({
      replyDeadlineState: 'HANDED_OFF',
      replyTimeoutHours: 24,
      isReplyOverdue: true,
    });
    expect(typeof detail.replyDeadlineAt).toBe('string');

    await app.get(TimeoutHandoffService).processDueDeadlines();
    expect(
      await prisma.conversationAssignment.count({
        where: {
          conversationId: conversation.id,
          assignmentType: 'AUTO_REASSIGN',
        },
      }),
    ).toBe(1);
  });

  it('keeps an overdue owner when no replacement qualifies, exposes it to supervisors, and retries later', async () => {
    const page = await createActivePage('Overdue Page');
    const owner = await createAgent('Overdue Owner', 5);
    await addPageMember(page.id, owner, 5);
    await setPresence(owner, 'ONLINE', true);

    const inbound = makeInbound(page.metaPageId, `overdue-${suffix}`);
    await sendInbound(inbound);
    const conversation = await waitForConversation(page.id, inbound.senderPsid);
    expect(conversation.assignedAgentId).toBe(owner.id);
    await waitForDeadline(conversation.id);

    const dueUpdate = await prisma.conversationReplyDeadline.updateMany({
      where: { conversationId: conversation.id, state: 'ACTIVE' },
      data: { replyDeadlineAt: new Date(Date.now() - 1000) },
    });
    expect(dueUpdate.count).toBe(1);
    await app.get(TimeoutHandoffService).processDueDeadlines();

    const overdueDeadline = await waitForDeadline(conversation.id);
    expect(overdueDeadline.state).toBe('OVERDUE');
    expect(overdueDeadline.currentOwnerAgentId).toBe(owner.id);
    expect(overdueDeadline.actualHandoffAt).toBeNull();
    expect(
      await prisma.conversation.findUniqueOrThrow({
        where: { id: conversation.id },
        select: { assignedAgentId: true },
      }),
    ).toEqual({ assignedAgentId: owner.id });

    const overdueList = body<{
      items: Array<{
        id: string;
        replyWaitStartedAt: string;
        replyDeadlineAt: string;
        replyDeadlineState: string;
        replyTimeoutHours: number;
        isReplyOverdue: boolean;
      }>;
    }>(
      await appRequest()
        .get('/api/v1/conversations')
        .query({ overdueOnly: true })
        .set(bearer(adminToken))
        .expect(200),
    );
    const overdueRow = overdueList.items.find(
      ({ id }) => id === conversation.id,
    );
    expect(overdueRow).toMatchObject({
      id: conversation.id,
      replyDeadlineState: 'OVERDUE',
      replyTimeoutHours: 24,
      isReplyOverdue: true,
    });
    expect(typeof overdueRow?.replyWaitStartedAt).toBe('string');
    expect(typeof overdueRow?.replyDeadlineAt).toBe('string');
    await appRequest()
      .get('/api/v1/conversations')
      .query({ overdueOnly: true })
      .set(bearer(owner.accessToken))
      .expect(403);

    const replacement = await createAgent('Overdue Replacement', 5);
    await addPageMember(page.id, replacement, 5);
    await setPresence(replacement, 'ONLINE', true);
    await app.get(TimeoutHandoffService).processDueDeadlines();

    const reassigned = await prisma.conversation.findUniqueOrThrow({
      where: { id: conversation.id },
      select: { assignedAgentId: true },
    });
    expect(reassigned.assignedAgentId).toBe(replacement.id);
    const completedDeadline = await waitForDeadline(conversation.id);
    expect(completedDeadline.state).toBe('HANDED_OFF');
    expect(completedDeadline.actualHandoffAt).toBeInstanceOf(Date);
    expect(
      await prisma.conversationAssignment.count({
        where: {
          conversationId: conversation.id,
          assignmentType: 'AUTO_REASSIGN',
        },
      }),
    ).toBe(1);
    await app.get(TimeoutHandoffService).processDueDeadlines();
    expect(
      await prisma.conversationAssignment.count({
        where: {
          conversationId: conversation.id,
          assignmentType: 'AUTO_REASSIGN',
        },
      }),
    ).toBe(1);
  });

  it('returns a server-derived disabled reason after the standard reply window expires', async () => {
    const page = await createActivePage('Expired Window Page');
    const agent = await createAgent('Expired Window Owner', 5);
    sharedExpiredWindowAgent = agent;
    await addPageMember(page.id, agent, 5);
    await setPresence(agent, 'ONLINE', true);

    const expiredInbound = makeInbound(
      page.metaPageId,
      `expired-window-${suffix}`,
      Date.now() - 26 * 60 * 60 * 1000,
    );
    await sendInbound(expiredInbound);
    const conversation = await waitForConversation(
      page.id,
      expiredInbound.senderPsid,
    );
    expect(conversation.assignedAgentId).toBe(agent.id);

    const eligibility = body<{
      allowed: boolean;
      reason: string | null;
      expiresAt: string | null;
    }>(
      await appRequest()
        .get(`/api/v1/conversations/${conversation.id}/reply-eligibility`)
        .set(bearer(agent.accessToken))
        .expect(200),
    );
    expect(eligibility.allowed).toBe(false);
    expect(typeof eligibility.reason).toBe('string');
    expect(typeof eligibility.expiresAt).toBe('string');

    fakeMessenger.sendTextMessage.mockClear();
    const requestId = randomUUID();
    await appRequest()
      .post(`/api/v1/conversations/${conversation.id}/messages`)
      .set(bearer(agent.accessToken))
      .send({ text: 'This should not reach Meta', requestId })
      .expect(409);
    expect(fakeMessenger.sendTextMessage.mock.calls).toHaveLength(0);
    await appRequest()
      .get(
        `/api/v1/conversations/${conversation.id}/message-attempts/${requestId}`,
      )
      .set(bearer(agent.accessToken))
      .expect(404);
  });

  it('requires Human Agent confirmation after 24 hours and blocks replies after seven days', async () => {
    const page = await createActivePage('Human Agent Reply Page', true);
    const agent = await createAgent('Human Agent Reply Owner', 5);
    await addPageMember(page.id, agent, 5);
    await setPresence(agent, 'ONLINE', true);

    const inbound = makeInbound(
      page.metaPageId,
      `human-agent-${suffix}`,
      Date.now() - 26 * 60 * 60 * 1000,
    );
    await sendInbound(inbound);
    const conversation = await waitForConversation(page.id, inbound.senderPsid);
    expect(conversation.assignedAgentId).toBe(agent.id);

    const config = app.get(ConfigService);
    const permissionWasVerified =
      config.get<boolean>('META_HUMAN_AGENT_PERMISSION_VERIFIED') ?? false;
    config.set('META_HUMAN_AGENT_PERMISSION_VERIFIED', false);
    try {
      const permissionNotVerified = body<{
        allowed: boolean;
        reason: string | null;
        humanAgentConfirmationRequired: boolean;
      }>(
        await appRequest()
          .get(`/api/v1/conversations/${conversation.id}/reply-eligibility`)
          .set(bearer(agent.accessToken))
          .expect(200),
      );
      expect(permissionNotVerified.allowed).toBe(false);
      expect(permissionNotVerified.reason).toContain('24-hour Messenger');
      expect(permissionNotVerified.humanAgentConfirmationRequired).toBe(false);
    } finally {
      config.set('META_HUMAN_AGENT_PERMISSION_VERIFIED', permissionWasVerified);
    }

    const eligibility = body<{
      allowed: boolean;
      reason: string | null;
      expiresAt: string | null;
      humanAgentConfirmationRequired: boolean;
    }>(
      await appRequest()
        .get(`/api/v1/conversations/${conversation.id}/reply-eligibility`)
        .set(bearer(agent.accessToken))
        .expect(200),
    );
    expect(eligibility).toMatchObject({
      allowed: true,
      reason: null,
      humanAgentConfirmationRequired: true,
    });
    expect(Date.parse(eligibility.expiresAt ?? '')).toBeGreaterThan(Date.now());
    expect(Date.parse(eligibility.expiresAt ?? '')).toBeLessThan(
      Date.now() + 6 * 24 * 60 * 60 * 1000,
    );

    fakeMessenger.sendTextMessage.mockClear();
    const rejectedRequestId = randomUUID();
    const missingConfirmation = await appRequest()
      .post(`/api/v1/conversations/${conversation.id}/messages`)
      .set(bearer(agent.accessToken))
      .send({
        text: 'Manual support reply without confirmation',
        requestId: rejectedRequestId,
      })
      .expect(409);
    expect(
      body<{ error: { code: string } }>(missingConfirmation).error.code,
    ).toBe('HUMAN_AGENT_CONFIRMATION_REQUIRED');
    expect(fakeMessenger.sendTextMessage.mock.calls).toHaveLength(0);
    await appRequest()
      .get(
        `/api/v1/conversations/${conversation.id}/message-attempts/${rejectedRequestId}`,
      )
      .set(bearer(agent.accessToken))
      .expect(404);

    const requestId = randomUUID();
    await appRequest()
      .post(`/api/v1/conversations/${conversation.id}/messages`)
      .set(bearer(agent.accessToken))
      .send({
        text: 'Confirmed manual, non-promotional support reply',
        requestId,
        humanAgentConfirmed: true,
      })
      .expect(202);
    const sent = await waitForAttemptStatus(
      conversation.id,
      agent.accessToken,
      requestId,
      'SENT',
    );
    expect(sent.message).toMatchObject({
      content: 'Confirmed manual, non-promotional support reply',
      direction: 'OUTBOUND',
      senderType: 'AGENT',
    });
    expect(fakeMessenger.sendTextMessage.mock.calls).toHaveLength(1);
    expect(fakeMessenger.sendTextMessage.mock.calls[0]?.[0]).toEqual({
      metaPageId: page.metaPageId,
      recipientPsid: inbound.senderPsid,
      text: 'Confirmed manual, non-promotional support reply',
      messageTag: 'HUMAN_AGENT',
    });
    expect(
      await prisma.message.count({
        where: { conversationId: conversation.id, direction: 'OUTBOUND' },
      }),
    ).toBe(1);
    const storedAttempt = await prisma.messageSendAttempt.findUniqueOrThrow({
      where: {
        conversationId_actorId_requestId: {
          conversationId: conversation.id,
          actorId: agent.id,
          requestId,
        },
      },
      select: { humanAgentConfirmed: true },
    });
    expect(storedAttempt.humanAgentConfirmed).toBe(true);

    const expiredInbound = makeInbound(
      page.metaPageId,
      `human-agent-expired-${suffix}`,
      Date.now() - 8 * 24 * 60 * 60 * 1000,
    );
    await sendInbound(expiredInbound);
    const expiredConversation = await waitForConversation(
      page.id,
      expiredInbound.senderPsid,
    );
    expect(expiredConversation.assignedAgentId).toBe(agent.id);
    const expiredEligibility = body<{
      allowed: boolean;
      reason: string | null;
      humanAgentConfirmationRequired: boolean;
    }>(
      await appRequest()
        .get(
          `/api/v1/conversations/${expiredConversation.id}/reply-eligibility`,
        )
        .set(bearer(agent.accessToken))
        .expect(200),
    );
    expect(expiredEligibility.allowed).toBe(false);
    expect(expiredEligibility.reason).toContain(
      '7-day Human Agent reply window',
    );
    expect(expiredEligibility.humanAgentConfirmationRequired).toBe(false);

    const expiredRequestId = randomUUID();
    const expiredSend = await appRequest()
      .post(`/api/v1/conversations/${expiredConversation.id}/messages`)
      .set(bearer(agent.accessToken))
      .send({
        text: 'This reply is outside the Human Agent window',
        requestId: expiredRequestId,
        humanAgentConfirmed: true,
      })
      .expect(409);
    expect(body<{ error: { code: string } }>(expiredSend).error.code).toBe(
      'MESSAGING_WINDOW_EXPIRED',
    );
    expect(fakeMessenger.sendTextMessage.mock.calls).toHaveLength(1);
  });

  it('fails an accepted pending reply if the Messenger window expires before dispatch', async () => {
    const page = await createActivePage('Reply Race Page');
    const agent = sharedExpiredWindowAgent;
    if (!agent)
      throw new Error('The expired-window agent was not initialized.');
    await addPageMember(page.id, agent, 5);
    await setPresence(agent, 'ONLINE', true);

    const inbound = makeInbound(page.metaPageId, `reply-race-${suffix}`);
    await sendInbound(inbound);
    const conversation = await waitForConversation(page.id, inbound.senderPsid);
    expect(conversation.assignedAgentId).toBe(agent.id);

    const queue = app.get<Queue>(getQueueToken(MESSAGE_REPLY_QUEUE));
    await queue.pause();
    const requestId = randomUUID();
    try {
      fakeMessenger.sendTextMessage.mockClear();
      const accepted = body<{
        attempt: { id: string; requestId: string; status: string };
      }>(
        await appRequest()
          .post(`/api/v1/conversations/${conversation.id}/messages`)
          .set(bearer(agent.accessToken))
          .send({ text: 'Accepted before the window expires', requestId })
          .expect(202),
      ).attempt;
      expect(accepted).toMatchObject({
        requestId,
        status: 'PENDING',
      });
      expect(typeof accepted.id).toBe('string');

      await prisma.message.updateMany({
        where: {
          conversationId: conversation.id,
          metaMessageId: inbound.metaMessageId,
        },
        data: { sentAt: new Date(Date.now() - 26 * 60 * 60 * 1000) },
      });
    } finally {
      await queue.resume();
    }

    const failed = await waitForAttemptStatus(
      conversation.id,
      agent.accessToken,
      requestId,
      'FAILED',
    );
    expect(failed.status).toBe('FAILED');
    expect(failed.errorCode).toBe('MESSAGING_WINDOW_EXPIRED');
    expect(failed.message).toBeNull();
    expect(fakeMessenger.sendTextMessage.mock.calls).toHaveLength(0);
  });

  it('keeps an uncertain provider outcome unknown and never resends it automatically', async () => {
    const page = await createActivePage('Uncertain Reply Page');
    const agent = await createAgent('Uncertain Reply Agent', 5);
    await addPageMember(page.id, agent, 5);
    await setPresence(agent, 'ONLINE', true);

    const inbound = makeInbound(page.metaPageId, `uncertain-${suffix}`);
    await sendInbound(inbound);
    const conversation = await waitForConversation(page.id, inbound.senderPsid);
    expect(conversation.assignedAgentId).toBe(agent.id);

    fakeMessenger.sendTextMessage.mockClear();
    fakeMessenger.sendTextMessage.mockRejectedValueOnce(
      new Error('Synthetic transport timeout'),
    );
    const requestId = randomUUID();
    const payload = { text: 'Reply with an uncertain test outcome', requestId };
    const created = body<{
      attempt: { requestId: string; status: string };
    }>(
      await appRequest()
        .post(`/api/v1/conversations/${conversation.id}/messages`)
        .set(bearer(agent.accessToken))
        .send(payload)
        .expect(202),
    );
    expect(created.attempt.requestId).toBe(requestId);

    const uncertain = await waitForAttemptStatus(
      conversation.id,
      agent.accessToken,
      requestId,
      'UNKNOWN',
    );
    expect(uncertain.message).toBeNull();
    expect(uncertain.errorCode).toBe('SEND_OUTCOME_UNKNOWN');
    expect(fakeMessenger.sendTextMessage.mock.calls).toHaveLength(1);

    const duplicate = body<{
      attempt: { requestId: string; status: string };
    }>(
      await appRequest()
        .post(`/api/v1/conversations/${conversation.id}/messages`)
        .set(bearer(agent.accessToken))
        .send(payload)
        .expect(202),
    );
    expect(duplicate.attempt).toMatchObject({
      requestId,
      status: 'UNKNOWN',
    });
    expect(fakeMessenger.sendTextMessage.mock.calls).toHaveLength(1);
    expect(
      await prisma.message.count({
        where: { conversationId: conversation.id, direction: 'OUTBOUND' },
      }),
    ).toBe(0);
  });

  it('recovers a due timeout handoff after worker restart with a changed timeout setting', async () => {
    const page = await createActivePage('Restart Timeout Page');
    const [agentA, agentB] = await Promise.all([
      createAgent('Restart Timeout Agent A', 5),
      createAgent('Restart Timeout Agent B', 5),
    ]);
    await Promise.all([
      addPageMember(page.id, agentA, 5),
      addPageMember(page.id, agentB, 5),
      setPresence(agentA, 'ONLINE', true),
      setPresence(agentB, 'ONLINE', true),
    ]);

    const inbound = makeInbound(page.metaPageId, `restart-timeout-${suffix}`);
    await sendInbound(inbound);
    const conversation = await waitForConversation(page.id, inbound.senderPsid);
    const originalOwnerId = conversation.assignedAgentId;
    expect([agentA.id, agentB.id]).toContain(originalOwnerId);
    const deadline = await waitForDeadline(conversation.id);
    expect(deadline).toMatchObject({
      replyTimeoutHours: 24,
      state: 'ACTIVE',
    });

    const timeoutQueue = app.get<Queue>(getQueueToken(TIMEOUT_HANDOFF_QUEUE));
    await timeoutQueue.pause();
    const dueAt = new Date(Date.now() - 1000);
    const dueUpdate = await prisma.conversationReplyDeadline.updateMany({
      where: { conversationId: conversation.id, state: 'ACTIVE' },
      data: { replyDeadlineAt: dueAt },
    });
    expect(dueUpdate.count).toBe(1);
    await timeoutQueue.add(TIMEOUT_HANDOFF_SCHEDULE_JOB, {});

    for (const socket of sockets) socket.disconnect();
    await app.close();
    process.env.CONVERSATION_AUTO_REASSIGN_AFTER_HOURS = '168';
    const restarted = await startTestApp(168);
    app = restarted.app;
    testModule = restarted.module;
    httpServer = restarted.httpServer;
    baseUrl = restarted.baseUrl;
    prisma = restarted.prisma;
    await appRequest().get('/api/health/ready').expect(200);

    const resumedTimeoutQueue = app.get<Queue>(
      getQueueToken(TIMEOUT_HANDOFF_QUEUE),
    );
    await resumedTimeoutQueue.resume();
    const handedOffDeadline = await waitForDeadlineState(
      conversation.id,
      'HANDED_OFF',
    );
    expect(handedOffDeadline).toMatchObject({
      replyTimeoutHours: 24,
      state: 'HANDED_OFF',
      replyDeadlineAt: dueAt,
    });

    const reassigned = await prisma.conversation.findUniqueOrThrow({
      where: { id: conversation.id },
      select: { assignedAgentId: true },
    });
    expect(reassigned.assignedAgentId).not.toBe(originalOwnerId);
    expect(
      await prisma.conversationAssignment.count({
        where: {
          conversationId: conversation.id,
          assignmentType: 'AUTO_REASSIGN',
          reason: 'REPLY_TIMEOUT',
        },
      }),
    ).toBe(1);

    const reconfiguredInbound = makeInbound(
      page.metaPageId,
      `reconfigured-timeout-${suffix}`,
    );
    await sendInbound(reconfiguredInbound);
    const reconfiguredConversation = await waitForConversation(
      page.id,
      reconfiguredInbound.senderPsid,
    );
    const reconfiguredDeadline = await waitForDeadline(
      reconfiguredConversation.id,
    );
    expect(reconfiguredDeadline.replyTimeoutHours).toBe(168);
    expect(
      reconfiguredDeadline.replyDeadlineAt.getTime() -
        reconfiguredDeadline.replyWaitStartedAt.getTime(),
    ).toBe(168 * 60 * 60 * 1000);

    await app.get(TimeoutHandoffService).processDueDeadlines();
    expect(
      await prisma.conversationAssignment.count({
        where: {
          conversationId: conversation.id,
          assignmentType: 'AUTO_REASSIGN',
          reason: 'REPLY_TIMEOUT',
        },
      }),
    ).toBe(1);
  }, 90_000);

  async function createAgent(
    name: string,
    maxActiveConversations: number,
  ): Promise<AgentSession> {
    const slug = `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${suffix}`;
    const username = slug.slice(0, 62);
    const email = `${username}@example.test`;
    const created = await appRequest()
      .post('/api/v1/agents')
      .set(bearer(adminToken))
      .send({ username, maxActiveConversations })
      .expect(201);
    const account = body<{
      agent: { userId: string };
      credentials: { temporaryPassword: string };
    }>(created);
    const id = account.agent.userId;
    userIds.push(id);

    const login = body<AuthResponse>(
      await appRequest()
        .post('/api/v1/auth/login')
        .send({
          identifier: username,
          password: account.credentials.temporaryPassword,
        })
        .expect(200),
    );
    const newPassword = `Convox-${slug}-Agent-Password-42!`;
    const completed = body<AuthResponse>(
      await appRequest()
        .patch('/api/v1/auth/onboarding')
        .set(bearer(login.accessToken))
        .send({
          firstName: name.split(' ')[0],
          lastName: name.split(' ').slice(1).join(' ') || 'Agent',
          email,
          currentPassword: account.credentials.temporaryPassword,
          newPassword,
          confirmPassword: newPassword,
        })
        .expect(200),
    );
    expect(completed.user).toMatchObject({
      id,
      username,
      email,
      role: 'AGENT',
      mustChangePassword: false,
    });
    expect(
      await prisma.refreshToken.findFirst({
        where: { userId: id, revokedAt: null },
        select: { id: true },
      }),
    ).not.toBeNull();
    return { id, username, email, accessToken: completed.accessToken };
  }

  async function startTestApp(timeoutHours?: number) {
    const moduleBuilder = Test.createTestingModule({ imports: [AppModule] });
    if (timeoutHours !== undefined) {
      moduleBuilder.overrideProvider(ConfigService).useValue(
        new ConfigService({
          ...validateEnvironment(process.env),
          CONVERSATION_AUTO_REASSIGN_AFTER_HOURS: timeoutHours,
        }),
      );
    }
    const module = await moduleBuilder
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
    const testApp = module.createNestApplication({
      rawBody: true,
      logger: false,
      abortOnError: false,
    });
    configureApp(testApp);
    await testApp.init();
    await testApp.listen(0, '127.0.0.1');
    const server = testApp.getHttpServer() as Server;
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected an HTTP TCP listener.');
    }
    return {
      app: testApp,
      module,
      httpServer: server,
      baseUrl: `http://127.0.0.1:${address.port}`,
      prisma: testApp.get(PrismaService),
    };
  }

  async function createActivePage(name: string, humanAgentEnabled = false) {
    const metaPageId = `s7-8-${suffix}-${randomUUID().slice(0, 8)}`;
    pageMetaIds.push(metaPageId);
    return prisma.facebookPage.create({
      data: {
        metaPageId,
        name,
        isActive: true,
        humanAgentEnabled,
        conversationStartDate: new Date(Date.UTC(2020, 0, 1)),
        timeZone: 'UTC',
        cutoffAt: new Date(Date.UTC(2020, 0, 1)),
        connectionStatus: 'HEALTHY',
        liveCutoverAt: null,
      },
      select: { id: true, metaPageId: true, name: true },
    });
  }

  async function addPageMember(
    pageId: string,
    agent: AgentSession,
    maxActiveConversations: number,
  ) {
    await appRequest()
      .post(`/api/v1/pages/${pageId}/agents`)
      .set(bearer(adminToken))
      .send({ agentId: agent.id, maxActiveConversations })
      .expect(201);
  }

  async function setPresence(
    agent: AgentSession,
    presenceStatus: PresenceStatus,
    acceptingConversations: boolean,
  ) {
    await appRequest()
      .patch('/api/v1/agents/me/presence')
      .set(bearer(agent.accessToken))
      .send({ presenceStatus, acceptingConversations })
      .expect(200);
  }

  function makeInbound(
    pageMetaId: string,
    senderPsid: string,
    timestamp = Date.now(),
    metaMessageId = `s7-8-message-${randomUUID()}`,
  ): InboundEvent {
    return {
      pageMetaId,
      senderPsid,
      metaMessageId,
      timestamp: new Date(timestamp),
      text: 'Synthetic customer question',
    };
  }

  async function sendInbound(event: InboundEvent) {
    const payload = {
      object: 'page',
      entry: [
        {
          id: event.pageMetaId,
          messaging: [
            {
              sender: { id: event.senderPsid },
              recipient: { id: event.pageMetaId },
              timestamp: event.timestamp.getTime(),
              message: { mid: event.metaMessageId, text: event.text },
            },
          ],
        },
      ],
    };
    const serialized = JSON.stringify(payload);
    const signature = `sha256=${createHmac('sha256', appSecret)
      .update(serialized)
      .digest('hex')}`;
    await appRequest()
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('x-hub-signature-256', signature)
      .send(serialized)
      .expect(200);
  }

  async function waitForConversationCreated(
    pageId: string,
    psid: string,
  ): Promise<ConversationRecord> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const row = await prisma.conversation.findFirst({
        where: { pageId, contact: { metaPsid: psid } },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          pageId: true,
          assignedAgentId: true,
          assignedAt: true,
          status: true,
        },
      });
      if (row) return row;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(
      'The synthetic Messenger event did not create a conversation.',
    );
  }

  async function waitForConversation(
    pageId: string,
    psid: string,
  ): Promise<ConversationRecord> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const row = await prisma.conversation.findFirst({
        where: { pageId, contact: { metaPsid: psid } },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          pageId: true,
          assignedAgentId: true,
          assignedAt: true,
          status: true,
        },
      });
      if (row?.assignedAgentId) return row;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('The synthetic conversation was not assigned to an agent.');
  }

  async function waitForAssignedAgent(
    pageId: string,
    psid: string,
    agentId: string,
  ): Promise<ConversationRecord> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const row = await prisma.conversation.findFirst({
        where: { pageId, contact: { metaPsid: psid } },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          pageId: true,
          assignedAgentId: true,
          assignedAt: true,
          status: true,
        },
      });
      if (row?.assignedAgentId === agentId) return row;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('The conversation was not assigned to the expected agent.');
  }

  async function waitForDeadline(conversationId: string) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const deadline = await prisma.conversationReplyDeadline.findFirst({
        where: { conversationId },
        orderBy: { createdAt: 'desc' },
      });
      if (deadline) return deadline;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('The conversation reply deadline was not persisted.');
  }

  async function waitForDeadlineState(
    conversationId: string,
    state: ReplyDeadlineState,
  ) {
    const timeoutAt = Date.now() + 10_000;
    while (Date.now() < timeoutAt) {
      const deadline = await prisma.conversationReplyDeadline.findFirst({
        where: { conversationId, state },
        orderBy: { createdAt: 'desc' },
      });
      if (deadline) return deadline;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`The timeout deadline did not reach ${state}.`);
  }

  async function readDeadlineRows(conversationId: string) {
    const rows = await prisma.conversationReplyDeadline.findMany({
      where: { conversationId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        currentOwnerAgentId: true,
        assignmentVersion: true,
        replyWaitStartedAt: true,
        replyDeadlineAt: true,
        replyTimeoutHours: true,
        state: true,
        createdAt: true,
      },
    });
    return rows.map((row) => ({
      ...row,
      replyWaitStartedAt: row.replyWaitStartedAt.toISOString(),
      replyDeadlineAt: row.replyDeadlineAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
    }));
  }

  function serializeConversationTiming(conversation: {
    status: string;
    assignedAgentId: string | null;
    assignmentVersion: number;
    lastInboundAt: Date | null;
    lastHumanReplyAt: Date | null;
  }) {
    return {
      ...conversation,
      lastInboundAt: conversation.lastInboundAt?.toISOString() ?? null,
      lastHumanReplyAt: conversation.lastHumanReplyAt?.toISOString() ?? null,
    };
  }

  async function waitForAttemptStatus(
    conversationId: string,
    accessToken: string,
    requestId: string,
    expectedStatus: 'SENT' | 'FAILED' | 'UNKNOWN',
  ) {
    for (let attemptNumber = 0; attemptNumber < 100; attemptNumber += 1) {
      const response = await appRequest()
        .get(
          `/api/v1/conversations/${conversationId}/message-attempts/${requestId}`,
        )
        .set(bearer(accessToken))
        .expect(200);
      const attempt = body<{
        attempt: {
          id: string;
          requestId: string;
          status: string;
          errorCode: string | null;
          message: {
            content: string;
            direction: string;
            senderType: string;
          } | null;
        };
      }>(response).attempt;
      if (attempt.status === expectedStatus) return attempt;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(
      `The durable send attempt did not reach ${expectedStatus}.`,
    );
  }

  async function waitForMessage(conversationId: string, metaMessageId: string) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const message = await prisma.message.findFirst({
        where: { conversationId, metaMessageId },
        select: { id: true },
      });
      if (message) return message;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('The follow-up synthetic message was not persisted.');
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

  function appRequest() {
    return request(httpServer);
  }

  async function expectDeniedGet(
    path: string,
    accessToken: string,
    hiddenContent: string,
  ) {
    const response = await appRequest()
      .get(path)
      .set(bearer(accessToken))
      .expect((result) => expect([403, 404]).toContain(result.status));
    const responseBody = asRecord(response.body);
    expect(responseBody).not.toHaveProperty('items');
    expect(responseBody).not.toHaveProperty('messages');
    expect(JSON.stringify(responseBody)).not.toContain(hiddenContent);
    return response;
  }
});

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
