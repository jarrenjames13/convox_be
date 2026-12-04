import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
import {
  AssignmentType,
  ConversationStatus,
  MessageDirection,
  MessageSenderType,
  MessageType,
  PageConnectionStatus,
  ReplyDeadlineState,
  UserRole,
} from '@prisma/client';
import type { Prisma } from '@prisma/client';
import * as argon2 from 'argon2';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/core/config/configure-app';
import { PrismaService } from '../../src/core/database/prisma.service';

const suffix = randomUUID().slice(0, 12);
const timeZone = 'Asia/Manila';
const password = 'Synthetic-Analytics-Password-42!';

type SessionResponse = {
  accessToken: string;
  user: { id: string; role: string };
};

type Measures = {
  avgSeconds: number | null;
  medianSeconds: number | null;
  p90Seconds: number | null;
  maxSeconds: number | null;
  count: number;
};

type OverviewResponse = {
  period: { from: string; to: string; pageIds: string[] };
  totals: {
    inboundMessages: number;
    humanReplies: number;
    convoxReplies: number;
    externalReplies: number;
    automatedReplies: number;
    avgFirstResponseSeconds: number | null;
    firstResponseCount: number;
    avgResponseSeconds: number | null;
    medianResponseSeconds: number | null;
    p90ResponseSeconds: number | null;
    responseCount: number;
    maxResponseSeconds: number | null;
    sla: {
      total: number;
      within5Minutes: number;
      within15Minutes: number;
      within1Hour: number;
    };
  };
  byPage: Array<{
    pageId: string;
    inboundMessages: number;
    humanReplies: number;
    externalReplies: number;
    unknownPageReplies: number;
    firstResponseCount: number;
  }>;
  daily: Array<{
    date: string;
    inboundMessages: number;
    humanReplies: number;
  }>;
};

type PageTelemetryResponse = {
  period: { from: string; to: string; pageIds: string[] };
  overall: {
    inboundMessages: number;
    humanReplies: number;
    convoxReplies: number;
    externalReplies: number;
    unknownPageReplies: number;
    automatedReplies: number;
    firstResponse: Measures;
    response: Measures;
    sla: {
      total: number;
      within5Minutes: number;
      within15Minutes: number;
      within1Hour: number;
    };
    hourly: Array<{
      hour: number;
      inboundMessages: number;
      humanReplies: number;
    }>;
  };
  items: Array<{
    pageId: string;
    pageName: string;
    firstResponse: Measures;
    response: Measures;
    unknownPageReplies: number;
    humanReplies: number;
    externalReplies: number;
    automatedReplies: number;
    historyComplete: boolean;
  }>;
};

type HandoffsResponse = {
  total: number;
  items: Array<{
    conversationId: string;
    originalAgentId: string;
    replacementAgentId: string;
    replyWaitStartedAt: string;
    replyDeadlineAt: string;
    actualHandoffAt: string;
    thresholdHours: number;
  }>;
  overdueItems: Array<{
    conversationId: string;
    originalAgentId: string;
    replyDeadlineAt: string;
    thresholdHours: number;
  }>;
};

type SyntheticMessage = {
  at: Date;
  direction: MessageDirection;
  senderType: MessageSenderType;
  senderId?: string;
  metadata?: Prisma.InputJsonObject;
};

describe('analytics reports (PostgreSQL integration)', () => {
  let app: INestApplication;
  let testModule: TestingModule | undefined;
  let httpServer: Server;
  let prisma: PrismaService;
  let adminToken: string;
  let agentToken: string;
  let agentAId: string;
  let agentBId: string;
  let pageA: { id: string; name: string };
  let pageB: { id: string; name: string };
  let day: string;
  let nextDay: string;
  let handoffConversationId: string;
  let overdueConversationId: string;
  const pageIds: string[] = [];
  const userIds: string[] = [];

  beforeAll(async () => {
    assertIsolatedLocalServices();

    testModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = testModule.createNestApplication({
      rawBody: true,
      logger: false,
      abortOnError: false,
    });
    configureApp(app);
    await app.init();
    await app.listen(0, '127.0.0.1');
    httpServer = app.getHttpServer() as Server;
    prisma = app.get(PrismaService);

    day = addDays(localDate(new Date()), -4);
    nextDay = addDays(day, 1);
    const oldDay = addDays(day, -8);

    const admin = await createUser(
      'report-admin',
      'Report',
      'Admin',
      UserRole.ADMIN,
    );
    const agentA = await createUser(
      'report-agent-a',
      'Ari',
      'Owner',
      UserRole.AGENT,
    );
    agentAId = agentA.id;
    const agentB = await createUser(
      'report-agent-b',
      'Bea',
      'Replacement',
      UserRole.AGENT,
    );
    agentBId = agentB.id;

    adminToken = await login(admin.username, admin.id, UserRole.ADMIN);
    agentToken = await login(agentA.username, agentA.id, UserRole.AGENT);

    pageA = await prisma.facebookPage.create({
      data: {
        metaPageId: `analytics-${suffix}-a`,
        name: `Analytics Page A ${suffix}`,
        category: 'Central Pages',
        connectionStatus: PageConnectionStatus.HEALTHY,
        lastSyncAt: new Date(),
      },
      select: { id: true, name: true },
    });
    pageIds.push(pageA.id);
    pageB = await prisma.facebookPage.create({
      data: {
        metaPageId: `analytics-${suffix}-b`,
        name: `Analytics Page B ${suffix}`,
        category: 'Local Campus Pages',
        connectionStatus: PageConnectionStatus.HEALTHY,
        lastSyncAt: new Date(),
      },
      select: { id: true, name: true },
    });
    pageIds.push(pageB.id);

    const replySeconds = [60, 120, 180, 240, 300, 360, 420, 480, 540, 600];
    for (let index = 0; index < replySeconds.length; index += 1) {
      const inboundAt = atLocal(day, '08:00:00');
      const replyAt = new Date(
        inboundAt.getTime() + replySeconds[index] * 1000,
      );
      await seedConversation(pageB.id, `pooled-${index}`, true, [
        customer(inboundAt),
        agentReply(replyAt, index % 2 === 0 ? agentAId : agentBId),
      ]);
    }

    await seedConversation(pageA.id, 'multi-inbound-wait', true, [
      customer(atLocal(day, '10:00:00')),
      agentReply(atLocal(day, '10:10:00'), agentAId),
      customer(atLocal(day, '10:20:00')),
      customer(atLocal(day, '10:22:00')),
      agentReply(atLocal(day, '10:26:00'), agentAId),
    ]);

    await seedConversation(pageA.id, 'cross-date-reply', true, [
      customer(atLocal(day, '23:50:00')),
      agentReply(atLocal(nextDay, '00:10:00'), agentBId),
    ]);

    await seedConversation(
      pageA.id,
      'incomplete-history-first-response',
      false,
      [
        customer(atLocal(day, '11:00:00')),
        agentReply(atLocal(day, '11:05:00'), agentAId),
      ],
    );

    await seedConversation(pageA.id, 'over-seven-day-wait', true, [
      customer(atLocal(oldDay, '10:00:00')),
      agentReply(atLocal(day, '10:00:00'), agentBId),
    ]);

    await seedConversation(pageA.id, 'same-timestamp-inbound-and-reply', true, [
      customer(atLocal(day, '12:30:00')),
      agentReply(atLocal(day, '12:30:00'), agentAId),
    ]);

    await seedConversation(pageA.id, 'waiting-customer', true, [
      customer(atLocal(day, '12:00:00')),
    ]);

    await seedConversation(pageA.id, 'verified-page-sender', true, [
      pageReply(atLocal(day, '13:00:00'), { verifiedHumanReply: true }),
    ]);
    await seedConversation(pageA.id, 'unknown-page-sender', true, [
      pageReply(atLocal(day, '13:01:00'), { source: 'unverified-test-sender' }),
    ]);
    await seedConversation(pageA.id, 'automated-page-sender', true, [
      pageReply(atLocal(day, '13:02:00'), { classification: 'AUTOMATED' }),
    ]);
    await seedConversation(
      pageA.id,
      'verified-marker-automated-page-sender',
      true,
      [
        pageReply(atLocal(day, '13:03:00'), {
          verifiedHumanReply: true,
          classification: 'AUTOMATED',
        }),
      ],
    );

    await seedConversation(pageA.id, 'nine-pm-boundary', true, [
      customer(atLocal(day, '20:59:59')),
      customer(atLocal(day, '21:00:01')),
    ]);

    await seedConversation(pageA.id, 'inclusive-end-date-inbound', true, [
      customer(atLocal(nextDay, '23:59:59')),
    ]);

    const handoffConversation = await seedConversation(
      pageA.id,
      'reply-timeout-handoff',
      true,
      [],
      { openedAt: atLocal(day, '09:00:00'), assignedAgentId: agentBId },
    );
    handoffConversationId = handoffConversation.id;
    await prisma.conversationAssignment.create({
      data: {
        conversationId: handoffConversation.id,
        fromAgentId: agentAId,
        toAgentId: agentBId,
        assignmentType: AssignmentType.AUTO_REASSIGN,
        reason: 'REPLY_TIMEOUT',
        replyWaitStartedAt: atLocal(day, '09:00:00'),
        replyDeadlineAt: atLocal(nextDay, '09:00:00'),
        replyHandoffAt: atLocal(day, '09:02:00'),
        replyTimeoutHours: 24,
        assignmentVersion: 1,
        createdAt: atLocal(addDays(day, 2), '09:05:00'),
      },
    });

    const manualConversation = await seedConversation(
      pageA.id,
      'manual-transfer-excluded',
      true,
      [],
      { openedAt: atLocal(day, '09:10:00'), assignedAgentId: agentBId },
    );
    await prisma.conversationAssignment.create({
      data: {
        conversationId: manualConversation.id,
        fromAgentId: agentAId,
        toAgentId: agentBId,
        assignmentType: AssignmentType.MANUAL,
        reason: 'operator requested transfer',
        createdAt: atLocal(day, '09:11:00'),
      },
    });

    const overdueConversation = await seedConversation(
      pageA.id,
      'still-overdue',
      true,
      [customer(atLocal(day, '14:00:00'))],
      { assignedAgentId: agentAId },
    );
    overdueConversationId = overdueConversation.id;
    await prisma.conversationReplyDeadline.create({
      data: {
        conversationId: overdueConversation.id,
        pageId: pageA.id,
        currentOwnerAgentId: agentAId,
        assignmentVersion: 1,
        replyWaitStartedAt: atLocal(day, '14:00:00'),
        replyDeadlineAt: atLocal(day, '15:00:00'),
        replyTimeoutHours: 24,
        state: ReplyDeadlineState.OVERDUE,
      },
    });
  });

  afterAll(async () => {
    try {
      if (prisma) {
        await prisma.facebookPage.deleteMany({
          where: { id: { in: pageIds } },
        });
        await prisma.user.deleteMany({
          where: { id: { in: userIds } },
        });
      }
    } finally {
      if (app) await app.close();
      else await testModule?.close();
    }
  });

  it('counts covered local conversations once and excludes unscanned or ambiguous siblings', async () => {
    const page = await prisma.facebookPage.create({
      data: {
        metaPageId: `coverage-${suffix}`,
        name: 'Synthetic coverage Page',
        cutoffAt: atLocal(day, '00:00:00'),
      },
    });
    pageIds.push(page.id);
    const canonical = await seedConversation(
      page.id,
      'coverage-original',
      true,
      [customer(atLocal(day, '08:00:00'))],
      { status: ConversationStatus.CLOSED },
    );
    const original = await prisma.conversation.findUniqueOrThrow({
      where: { id: canonical.id },
    });
    const providerThreadId = `synthetic-${suffix}-coverage-original`;
    await prisma.conversation.update({
      where: { id: canonical.id },
      data: { metaConversationId: providerThreadId },
    });
    await prisma.pageConversationSync.update({
      where: { conversationId: canonical.id },
      data: {
        syncedAt: atLocal(day, '11:00:00'),
        metaUpdatedAt: atLocal(day, '10:00:00'),
      },
    });

    const sibling = await seedConversation(
      page.id,
      'coverage-sibling',
      false,
      [
        customer(atLocal(day, '09:00:00')),
        agentReply(atLocal(day, '09:05:00'), agentAId),
      ],
      { status: ConversationStatus.CLOSED },
    );
    const later = await seedConversation(page.id, 'coverage-later', false, [
      customer(atLocal(day, '12:00:00')),
    ]);
    for (const local of [sibling, later]) {
      await prisma.pageConversationSync.delete({
        where: { conversationId: local.id },
      });
      await prisma.conversation.update({
        where: { id: local.id },
        data: { contactId: original.contactId },
      });
    }
    const query = { from: day, to: day, pageIds: [page.id] };
    const covered = await get<PageTelemetryResponse>(
      '/api/v1/analytics/pages',
      query,
    );
    expect(covered.period).toMatchObject({
      completeConversations: 2,
      totalConversations: 3,
    });
    expect(covered.overall.firstResponse.count).toBe(1);

    await prisma.conversation.update({
      where: { id: later.id },
      data: { metaConversationId: `another-provider-thread-${suffix}` },
    });
    const ambiguous = await get<PageTelemetryResponse>(
      '/api/v1/analytics/pages',
      query,
    );
    expect(ambiguous.period).toMatchObject({
      completeConversations: 1,
      totalConversations: 3,
    });
    expect(ambiguous.overall.firstResponse.count).toBe(0);
  });

  it('reports inclusive local periods, Page filters, and message sources', async () => {
    const inclusive = await get<OverviewResponse>(
      '/api/v1/analytics/overview',
      {
        from: day,
        to: nextDay,
      },
    );
    expect(inclusive.period).toMatchObject({ from: day, to: nextDay });
    expect(inclusive.byPage.map((item) => item.pageId)).toEqual(
      expect.arrayContaining([pageA.id, pageB.id]),
    );
    expect(inclusive.daily.map((item) => item.date)).toEqual([day, nextDay]);
    const nextDayCounts = inclusive.daily.find((item) => item.date === nextDay);
    expect(nextDayCounts).toMatchObject({
      inboundMessages: 1,
      humanReplies: 1,
    });

    const pageAOverview = await get<OverviewResponse>(
      '/api/v1/analytics/overview',
      {
        from: day,
        to: day,
        pageIds: [pageA.id],
      },
    );
    expect(pageAOverview.period.pageIds).toEqual([pageA.id]);
    expect(pageAOverview.byPage).toHaveLength(1);
    expect(pageAOverview.byPage[0]).toMatchObject({
      pageId: pageA.id,
      unknownPageReplies: 1,
      externalReplies: 1,
    });
    expect(pageAOverview.totals).toMatchObject({
      humanReplies: 6,
      convoxReplies: 5,
      externalReplies: 1,
      automatedReplies: 2,
    });

    const pageAReport = await get<PageTelemetryResponse>(
      '/api/v1/analytics/pages',
      {
        from: day,
        to: day,
        pageIds: [pageA.id],
      },
    );
    expect(pageAReport.items).toHaveLength(1);
    expect(pageAReport.items[0]).toMatchObject({
      pageId: pageA.id,
      humanReplies: 6,
      externalReplies: 1,
      unknownPageReplies: 1,
      automatedReplies: 2,
      historyComplete: false,
    });
    expect(pageAReport.overall.unknownPageReplies).toBe(1);
    expect(pageAReport.overall.humanReplies).toBe(6);
    expect(pageAReport.overall.automatedReplies).toBe(2);

    const pageBOverview = await get<OverviewResponse>(
      '/api/v1/analytics/overview',
      {
        from: day,
        to: day,
        pageIds: [pageB.id],
      },
    );
    expect(pageBOverview.period.pageIds).toEqual([pageB.id]);
    expect(pageBOverview.byPage).toHaveLength(1);
    expect(pageBOverview.totals).toMatchObject({
      responseCount: 10,
      avgResponseSeconds: 330,
      medianResponseSeconds: 330,
      p90ResponseSeconds: 540,
      maxResponseSeconds: 600,
      sla: {
        total: 10,
        within5Minutes: 4,
        within15Minutes: 10,
        within1Hour: 10,
      },
    });

    const pageBReport = await get<PageTelemetryResponse>(
      '/api/v1/analytics/pages',
      {
        from: day,
        to: day,
        pageIds: [pageB.id],
      },
    );
    expect(pageBReport.items).toHaveLength(1);
    expect(pageBReport.overall.response).toEqual({
      avgSeconds: 330,
      medianSeconds: 330,
      p90Seconds: 540,
      maxSeconds: 600,
      count: 10,
    });
    expect(pageBReport.overall.sla).toEqual({
      total: 10,
      within5Minutes: 4,
      within15Minutes: 10,
      within1Hour: 10,
    });
    expect(pageBReport.overall.firstResponse).toEqual({
      avgSeconds: 330,
      medianSeconds: 330,
      p90Seconds: 540,
      maxSeconds: 600,
      count: 10,
    });
    expect(pageBReport.items[0].firstResponse).toEqual(
      pageBReport.overall.firstResponse,
    );
  });

  it('pairs replies across dates, excludes over-seven-day waits, reports first response coverage, and honors the 9 PM boundary', async () => {
    const dayReport = await get<PageTelemetryResponse>(
      '/api/v1/analytics/pages',
      {
        from: day,
        to: day,
        pageIds: [pageA.id],
      },
    );
    const page = dayReport.items[0];
    expect(page.response.count).toBe(4);
    expect(page.firstResponse).toEqual({
      avgSeconds: 300,
      medianSeconds: 300,
      p90Seconds: 600,
      maxSeconds: 600,
      count: 2,
    });
    expect(dayReport.overall.firstResponse).toEqual(page.firstResponse);
    expect(dayReport.overall.response.count).toBe(4);

    const nextDayReport = await get<OverviewResponse>(
      '/api/v1/analytics/overview',
      {
        from: nextDay,
        to: nextDay,
        pageIds: [pageA.id],
      },
    );
    expect(nextDayReport.totals).toMatchObject({
      inboundMessages: 1,
      humanReplies: 1,
      responseCount: 1,
      avgResponseSeconds: 1200,
      firstResponseCount: 1,
    });

    const midnight = await get<OverviewResponse>('/api/v1/analytics/overview', {
      from: day,
      to: day,
      pageIds: [pageA.id],
      businessDayStartHour: 0,
    });
    const ninePm = await get<PageTelemetryResponse>('/api/v1/analytics/pages', {
      from: day,
      to: day,
      pageIds: [pageA.id],
      businessDayStartHour: 21,
    });
    expect(
      midnight.totals.inboundMessages - ninePm.overall.inboundMessages,
    ).toBe(2);
    expect(ninePm.overall.hourly[20].inboundMessages).toBe(1);
  });

  it('reports timeout handoffs on the actual handoff date and denies agent access', async () => {
    const handoffs = await get<HandoffsResponse>('/api/v1/analytics/handoffs', {
      from: day,
      to: day,
      pageIds: [pageA.id],
      agentId: agentAId,
    });
    expect(handoffs.total).toBe(1);
    expect(handoffs.items).toHaveLength(1);
    expect(handoffs.items[0]).toMatchObject({
      conversationId: handoffConversationId,
      originalAgentId: agentAId,
      replacementAgentId: agentBId,
      replyWaitStartedAt: atLocal(day, '09:00:00').toISOString(),
      replyDeadlineAt: atLocal(nextDay, '09:00:00').toISOString(),
      actualHandoffAt: atLocal(day, '09:02:00').toISOString(),
      thresholdHours: 24,
    });
    expect(handoffs.overdueItems).toEqual([
      expect.objectContaining({
        conversationId: overdueConversationId,
        originalAgentId: agentAId,
        replyDeadlineAt: atLocal(day, '15:00:00').toISOString(),
        thresholdHours: 24,
      }),
    ]);

    const createdDateOnly = await get<HandoffsResponse>(
      '/api/v1/analytics/handoffs',
      {
        from: addDays(day, 2),
        to: addDays(day, 2),
        pageIds: [pageA.id],
      },
    );
    expect(createdDateOnly.total).toBe(0);

    await appRequest()
      .get('/api/v1/analytics/overview')
      .set(bearer(agentToken))
      .expect(403);
    await appRequest()
      .get('/api/v1/analytics/pages')
      .set(bearer(agentToken))
      .expect(403);
    await appRequest()
      .get('/api/v1/analytics/handoffs')
      .set(bearer(agentToken))
      .expect(403);
  });

  async function createUser(
    label: string,
    firstName: string,
    lastName: string,
    role: UserRole,
  ): Promise<{ id: string; username: string }> {
    const username = `analytics-${label}-${suffix}`;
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
      },
      select: { id: true, username: true },
    });
    userIds.push(user.id);
    if (role === UserRole.AGENT) {
      await prisma.agentProfile.create({ data: { userId: user.id } });
    }
    return user;
  }

  async function login(
    username: string,
    id: string,
    role: UserRole,
  ): Promise<string> {
    const response = await appRequest()
      .post('/api/v1/auth/login')
      .send({ identifier: username, password })
      .expect(200);
    const session = response.body as SessionResponse;
    expect(session.user).toMatchObject({ id, role });
    return session.accessToken;
  }

  async function seedConversation(
    pageId: string,
    label: string,
    historyComplete: boolean,
    messages: SyntheticMessage[],
    options: {
      openedAt?: Date;
      status?: ConversationStatus;
      assignedAgentId?: string | null;
    } = {},
  ): Promise<{ id: string }> {
    const orderedMessages = [...messages].sort(
      (left, right) => left.at.getTime() - right.at.getTime(),
    );
    const firstMessageAt =
      orderedMessages[0]?.at ?? options.openedAt ?? atLocal(day, '00:00:00');
    const inboundMessages = orderedMessages.filter(
      (message) => message.direction === MessageDirection.INBOUND,
    );
    const humanReplies = orderedMessages.filter(isHumanReply);
    const firstInboundAt = inboundMessages[0]?.at ?? null;
    const lastInboundAt =
      inboundMessages[inboundMessages.length - 1]?.at ?? null;
    const firstResponseAt = humanReplies.find((reply) =>
      firstInboundAt ? reply.at >= firstInboundAt : false,
    )?.at;
    const contact = await prisma.contact.create({
      data: {
        pageId,
        metaPsid: `synthetic-${suffix}-${label}`,
        displayName: `Synthetic ${label}`,
      },
      select: { id: true },
    });
    const conversation = await prisma.conversation.create({
      data: {
        pageId,
        contactId: contact.id,
        status: options.status ?? ConversationStatus.IN_PROGRESS,
        assignedAgentId:
          options.assignedAgentId === undefined
            ? agentAId
            : options.assignedAgentId,
        assignedAt: options.assignedAgentId === null ? null : firstMessageAt,
        openedAt: options.openedAt ?? firstMessageAt,
        lastInboundAt,
        lastHumanReplyAt: humanReplies[humanReplies.length - 1]?.at ?? null,
        firstResponseAt: firstResponseAt ?? null,
        lastMessageAt: orderedMessages[orderedMessages.length - 1]?.at ?? null,
      },
      select: { id: true },
    });
    for (const [index, message] of orderedMessages.entries()) {
      await prisma.message.create({
        data: {
          conversationId: conversation.id,
          metaMessageId: `synthetic-${suffix}-${label}-${index}`,
          direction: message.direction,
          senderType: message.senderType,
          senderId: message.senderId,
          messageType: MessageType.TEXT,
          content: `Synthetic ${label} ${index}`,
          metadata: message.metadata,
          sentAt: message.at,
        },
      });
    }
    await prisma.pageConversationSync.create({
      data: {
        pageId,
        metaConversationId: `synthetic-${suffix}-${label}`,
        conversationId: conversation.id,
        historyComplete,
        messageCount: orderedMessages.length,
        syncedAt: new Date(),
      },
    });
    return conversation;
  }

  async function get<T>(
    path: string,
    query: Record<string, string | number | string[]>,
  ): Promise<T> {
    const response = await appRequest()
      .get(path)
      .query({ timeZone, ...query })
      .set(bearer(adminToken));
    if (response.status !== 200) {
      throw new Error(
        `GET ${path} failed with ${response.status}: ${response.text || JSON.stringify(response.body)}`,
      );
    }
    return response.body as T;
  }

  function appRequest() {
    return request(httpServer);
  }
});

function assertIsolatedLocalServices(): void {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('This integration suite only runs in NODE_ENV=test.');
  }
  const localHosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl)
    throw new Error('Set DATABASE_URL to an isolated local database.');
  const parsedDatabaseUrl = new URL(databaseUrl);
  const databaseName = decodeURIComponent(parsedDatabaseUrl.pathname.slice(1));
  if (
    !localHosts.has(parsedDatabaseUrl.hostname) ||
    !/test|slice9/i.test(databaseName)
  ) {
    throw new Error(
      'Analytics integration requires the isolated Slice 9 PostgreSQL database.',
    );
  }
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl)
    throw new Error('Set REDIS_URL to an isolated local Redis database.');
  const parsedRedisUrl = new URL(redisUrl);
  const redisDatabase = Number(parsedRedisUrl.pathname.slice(1) || '0');
  if (
    !localHosts.has(parsedRedisUrl.hostname) ||
    Number(parsedRedisUrl.port || '6379') === 6379 ||
    !Number.isInteger(redisDatabase) ||
    redisDatabase < 1
  ) {
    throw new Error(
      'Analytics integration requires the isolated local Redis database.',
    );
  }
}

function customer(at: Date): SyntheticMessage {
  return {
    at,
    direction: MessageDirection.INBOUND,
    senderType: MessageSenderType.CUSTOMER,
  };
}

function agentReply(at: Date, senderId: string): SyntheticMessage {
  return {
    at,
    direction: MessageDirection.OUTBOUND,
    senderType: MessageSenderType.AGENT,
    senderId,
  };
}

function pageReply(
  at: Date,
  metadata: Prisma.InputJsonObject,
): SyntheticMessage {
  return {
    at,
    direction: MessageDirection.OUTBOUND,
    senderType: MessageSenderType.PAGE,
    metadata,
  };
}

function isHumanReply(message: SyntheticMessage): boolean {
  return (
    message.direction === MessageDirection.OUTBOUND &&
    (message.senderType === MessageSenderType.AGENT ||
      (message.senderType === MessageSenderType.PAGE &&
        message.metadata?.verifiedHumanReply === true &&
        message.metadata?.automated !== true))
  );
}

function localDate(value: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(value);
  const part = (type: string) =>
    parts.find((item) => item.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function addDays(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days))
    .toISOString()
    .slice(0, 10);
}

function atLocal(date: string, time: string): Date {
  return new Date(`${date}T${time}+08:00`);
}

function bearer(token: string) {
  return { Authorization: `Bearer ${token}` };
}
