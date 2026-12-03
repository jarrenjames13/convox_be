import { NestFactory } from '@nestjs/core';
import {
  MessageDirection,
  PageSyncMode,
  PageSyncStatus,
  ReplyDeadlineState,
} from '@prisma/client';
import { PrismaService } from '../../src/core/database/prisma.service';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/core/config/configure-app';
import { createHmac as nodeCreateHmac } from 'node:crypto';
import * as argon2 from 'argon2';
import axios from 'axios';
import request from 'supertest';
import { currentDateInTimeZone } from '../../src/features/facebook-pages/domain/conversation-start-cutoff';
import type { INestApplication } from '@nestjs/common';
import type { Server } from 'node:http';

const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const appSecret = 'e2e-app-secret-test-only';
const appId = 'e2e-meta-app-id-test-only';
let app: INestApplication;
let prisma: PrismaService;
let httpServer: Server;
let superAdminToken: string;
let adminToken: string;
let agentToken: string;
const pageMetaIds = [`page-cutoff-a-${suffix}`, `page-cutoff-b-${suffix}`];
const userIds: string[] = [];

describe('Facebook Page configuration (E2E)', () => {
  beforeAll(async () => {
    app = await NestFactory.create(AppModule, {
      rawBody: true,
      logger: false,
      abortOnError: false,
    });
    configureApp(app);
    await app.init();
    await app.listen(0, '127.0.0.1');
    httpServer = app.getHttpServer() as Server;
    prisma = app.get(PrismaService);

    superAdminToken = await createUserToken('SUPER_ADMIN');
    adminToken = await createUserToken('ADMIN');
    agentToken = await createUserToken('AGENT');
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    if (prisma) {
      const credentials = await prisma.facebookPage.findMany({
        where: { metaPageId: { in: pageMetaIds } },
        select: { credentialRef: true },
      });
      await prisma.facebookPage.deleteMany({
        where: { metaPageId: { in: pageMetaIds } },
      });
      await prisma.pageCredential.deleteMany({
        where: {
          secretRef: {
            in: credentials.flatMap((page) =>
              page.credentialRef ? [page.credentialRef] : [],
            ),
          },
        },
      });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await app?.close();
  });

  it('allows all roles to manage shared quick replies across active Pages', async () => {
    const sharedTitle = `Shared greeting ${suffix}`;
    const legacyTitle = `Existing greeting ${suffix}`;
    const metaIds = ['a', 'b', 'inactive'].map(
      (key) => `quick-reply-${key}-${suffix}`,
    );
    try {
      const [first, second, inactive] = await Promise.all(
        metaIds.map((metaPageId, index) =>
          prisma.facebookPage.create({
            data: { metaPageId, name: metaPageId, isActive: index !== 2 },
          }),
        ),
      );
      const agent = await prisma.user.findFirstOrThrow({
        where: { id: { in: userIds }, role: 'AGENT' },
      });
      await prisma.pageAgent.createMany({
        data: [first, second, inactive].map((page) => ({
          pageId: page.id,
          agentId: agent.id,
        })),
      });
      const legacy = await prisma.pageQuickReply.create({
        data: {
          pageId: first.id,
          title: legacyTitle,
          content: 'Existing shared text',
        },
      });
      const created = body<{ id: string; pageId: string | null }>(
        await appRequest()
          .post('/api/v1/quick-replies')
          .set(bearer(agentToken))
          .send({ title: sharedTitle, content: 'New shared text' })
          .expect(201),
      );
      expect(created.pageId).toBeNull();
      for (const token of [agentToken, adminToken, superAdminToken]) {
        await appRequest()
          .get('/api/v1/quick-replies')
          .set(bearer(token))
          .expect(200);
        await appRequest()
          .patch(`/api/v1/quick-replies/${created.id}`)
          .set(bearer(token))
          .send({ content: 'Updated shared text' })
          .expect(200);
      }
      await appRequest().get('/api/v1/quick-replies').expect(401);
      await appRequest()
        .get(`/api/v1/pages/${inactive.id}/quick-replies`)
        .set(bearer(agentToken))
        .expect(404);

      for (const page of [first, second]) {
        const response = await appRequest()
          .get(`/api/v1/pages/${page.id}/quick-replies`)
          .set(bearer(agentToken))
          .expect(200);
        const items = body<{ items: Array<{ id: string; pageId: string }> }>(
          response,
        ).items;
        expect(items.find(({ id }) => id === created.id)?.pageId).toBe(page.id);
        expect(items.find(({ id }) => id === legacy.id)?.pageId).toBe(page.id);
      }

      await appRequest()
        .delete(`/api/v1/quick-replies/${created.id}`)
        .set(bearer(agentToken))
        .expect(200);
      const available = body<{ items: Array<{ id: string }> }>(
        await appRequest()
          .get(`/api/v1/pages/${second.id}/quick-replies`)
          .set(bearer(agentToken))
          .expect(200),
      );
      expect(available.items.some(({ id }) => id === created.id)).toBe(false);
      await prisma.facebookPage.delete({ where: { id: first.id } });
      await expect(
        prisma.pageQuickReply.findUnique({ where: { id: legacy.id } }),
      ).resolves.toMatchObject({ pageId: null, title: legacyTitle });
    } finally {
      await prisma.pageQuickReply.deleteMany({
        where: { title: { in: [sharedTitle, legacyTitle] } },
      });
      await prisma.facebookPage.deleteMany({
        where: { metaPageId: { in: metaIds } },
      });
    }
  });

  it('restricts Page settings to Super Admin and keeps credentials write-only', async () => {
    await appRequest()
      .get('/api/v1/pages/config')
      .set(bearer(adminToken))
      .expect(403);
    await appRequest()
      .get('/api/v1/pages/config')
      .set(bearer(agentToken))
      .expect(403);
    await appRequest()
      .post('/api/v1/pages')
      .set(bearer(adminToken))
      .send(pageInput(pageMetaIds[0], '2026-01-01', 'Asia/Manila'))
      .expect(403);

    const token = `synthetic-page-token-a-${suffix}`;
    const created = await appRequest()
      .post('/api/v1/pages')
      .set(bearer(superAdminToken))
      .send(pageInput(pageMetaIds[0], '2026-01-01', 'Asia/Manila', token))
      .expect(201);
    const page = body<PageConfiguration>(created);
    const futureDate = tomorrowInTimeZone('Asia/Manila');
    await appRequest()
      .post('/api/v1/pages')
      .set(bearer(superAdminToken))
      .send(pageInput(`future-${pageMetaIds[0]}`, futureDate, 'Asia/Manila'))
      .expect(400);
    await appRequest()
      .patch(`/api/v1/pages/${page.id}`)
      .set(bearer(superAdminToken))
      .send({ conversationStartDate: futureDate })
      .expect(400);
    expect(page.isActive).toBe(false);
    expect(page.humanAgentEnabled).toBe(false);
    expect(page.hasCredentials).toBe(true);
    expect(page.connectionStatus).toBe('UNCHECKED');
    expect(page.conversationStartDate).toBe('2026-01-01');
    expect(page.timeZone).toBe('Asia/Manila');
    expect(page.cutoffAt).toBe('2025-12-31T16:00:00.000Z');
    expect(JSON.stringify(page)).not.toContain(token);
    expect(page).not.toHaveProperty('credentialRef');
    expect(page).not.toHaveProperty('encryptedToken');

    const enabledHumanAgent = await appRequest()
      .patch(`/api/v1/pages/${page.id}`)
      .set(bearer(superAdminToken))
      .send({ humanAgentEnabled: true })
      .expect(200);
    expect(body<PageConfiguration>(enabledHumanAgent).humanAgentEnabled).toBe(
      true,
    );
    const savedSettings = body<PageConfiguration[]>(
      await appRequest()
        .get('/api/v1/pages/config')
        .set(bearer(superAdminToken))
        .expect(200),
    );
    expect(
      savedSettings.find((setting) => setting.id === page.id)
        ?.humanAgentEnabled,
    ).toBe(true);
    const humanAgentAudit = await prisma.auditLog.findFirst({
      where: {
        action: 'page.updated',
        resourceType: 'facebook_page',
        resourceId: page.id,
      },
      orderBy: { createdAt: 'desc' },
      select: { metadata: true },
    });
    const auditMetadata = humanAgentAudit?.metadata;
    if (
      !auditMetadata ||
      typeof auditMetadata !== 'object' ||
      Array.isArray(auditMetadata)
    ) {
      throw new Error('Expected a Page update audit metadata object.');
    }
    const changedFields = auditMetadata.changedFields;
    expect(auditMetadata.humanAgentEnabled).toBe(true);
    expect(Array.isArray(changedFields)).toBe(true);
    if (!Array.isArray(changedFields)) {
      throw new Error('Expected changedFields to be an array.');
    }
    expect(changedFields).toContain('humanAgentEnabled');

    const storedPage = await prisma.facebookPage.findUniqueOrThrow({
      where: { id: page.id },
    });
    const storedCredential = await prisma.pageCredential.findUniqueOrThrow({
      where: { secretRef: storedPage.credentialRef ?? '' },
    });
    expect(storedCredential.encryptedToken).not.toContain(token);
    const audits = await prisma.auditLog.findMany({
      where: { resourceType: 'facebook_page', resourceId: page.id },
    });
    expect(JSON.stringify(audits)).not.toContain(token);

    const settings = await appRequest()
      .get('/api/v1/pages/config')
      .set(bearer(superAdminToken))
      .expect(200);
    expect(JSON.stringify(body(settings))).not.toContain(token);

    const rotatedToken = `synthetic-page-token-rotated-${suffix}`;
    const rotated = await appRequest()
      .patch(`/api/v1/pages/${page.id}`)
      .set(bearer(superAdminToken))
      .send({ accessToken: rotatedToken })
      .expect(200);
    expect(body<PageConfiguration>(rotated).isActive).toBe(false);
    expect(body<PageConfiguration>(rotated).connectionStatus).toBe('UNCHECKED');
    expect(JSON.stringify(body(rotated))).not.toContain(rotatedToken);
    await expect(
      prisma.pageCredential.findUnique({
        where: { secretRef: storedCredential.secretRef },
      }),
    ).resolves.toBeNull();
    const rotatedPage = await prisma.facebookPage.findUniqueOrThrow({
      where: { id: page.id },
      select: { credentialRef: true },
    });
    const rotatedCredential = await prisma.pageCredential.findUniqueOrThrow({
      where: { secretRef: rotatedPage.credentialRef ?? '' },
    });
    expect(rotatedCredential.encryptedToken).not.toContain(rotatedToken);
    const afterRotationAudits = await prisma.auditLog.findMany({
      where: { resourceType: 'facebook_page', resourceId: page.id },
    });
    expect(JSON.stringify(afterRotationAudits)).not.toContain(rotatedToken);
  });

  it('validates connection health, activation, separate Page cutoffs, and cutoff updates', async () => {
    const tokenB = `synthetic-page-token-b-${suffix}`;
    const createdB = await appRequest()
      .post('/api/v1/pages')
      .set(bearer(superAdminToken))
      .send(
        pageInput(pageMetaIds[1], '2026-01-01', 'America/Los_Angeles', tokenB),
      )
      .expect(201);
    const pageB = body<PageConfiguration>(createdB);
    expect(pageB.cutoffAt).toBe('2026-01-01T08:00:00.000Z');
    expect(pageB.cutoffAt).not.toBe('2025-12-31T16:00:00.000Z');
    await appRequest()
      .patch(`/api/v1/pages/${pageB.id}/active`)
      .set(bearer(superAdminToken))
      .send({ isActive: true })
      .expect(409);

    const createdA = await appRequest()
      .get('/api/v1/pages/config')
      .set(bearer(superAdminToken))
      .expect(200);
    const pageA = body<PageConfiguration[]>(createdA).find(
      (row) => row.metaPageId === pageMetaIds[0],
    );
    expect(pageA).toBeDefined();
    if (!pageA) throw new Error('The first Page configuration is missing.');

    mockConnectionCheck('different-app');
    const failedCheck = await appRequest()
      .post(`/api/v1/pages/${pageA.id}/connection-check`)
      .set(bearer(superAdminToken))
      .expect(200);
    const failedResult = body<PageConnectionCheck>(failedCheck);
    expect(failedResult).toMatchObject({
      verified: false,
      page: { connectionStatus: 'UNHEALTHY' },
    });
    expect(failedResult.message).toContain('belongs to a different Meta app');
    expect(JSON.stringify(failedResult)).not.toContain(appSecret);

    mockConnectionCheck(appId);
    const checked = await appRequest()
      .post(`/api/v1/pages/${pageA.id}/connection-check`)
      .set(bearer(superAdminToken))
      .expect(200);
    expect(body<PageConnectionCheck>(checked).verified).toBe(true);
    expect(body<PageConnectionCheck>(checked).page.connectionStatus).toBe(
      'HEALTHY',
    );
    await appRequest()
      .patch(`/api/v1/pages/${pageA.id}/active`)
      .set(bearer(superAdminToken))
      .send({ isActive: true })
      .expect(200);

    const pageIdA = pageA.id;
    const activeSyncRun = await prisma.pageSyncRun.create({
      data: {
        pageId: pageIdA,
        mode: PageSyncMode.RECONCILIATION,
        status: PageSyncStatus.QUEUED,
        cutoffAtSnapshot: pageA.cutoffAt,
      },
      select: { id: true },
    });
    await appRequest()
      .patch(`/api/v1/pages/${pageIdA}`)
      .set(bearer(superAdminToken))
      .send({ conversationStartDate: '2026-01-02' })
      .expect(409);
    await prisma.pageSyncRun.delete({ where: { id: activeSyncRun.id } });

    const cutoff = new Date('2025-12-31T16:00:00.000Z');
    const beforeCutoff = new Date(cutoff.getTime() - 1_000);
    await sendWebhook(pageMetaIds[0], `before-${suffix}`, beforeCutoff);
    expect(await waitForMessage(`before-${suffix}`)).toBeNull();

    const senderPsid = `dormant-thread-${suffix}`;
    await sendWebhook(
      pageMetaIds[0],
      `at-cutoff-${suffix}`,
      cutoff,
      senderPsid,
    );
    const exactBoundaryMessage = await waitForMessage(`at-cutoff-${suffix}`);
    expect(exactBoundaryMessage).not.toBeNull();
    const conversationId = exactBoundaryMessage?.conversationId;
    expect(conversationId).toBeDefined();

    const agent = await prisma.user.findUniqueOrThrow({
      where: { username: `page-config-agent-${suffix}` },
      select: { id: true },
    });
    const excludedByForwardCutoff = await seedAssignedDeadline(
      pageIdA,
      agent.id,
      `excluded-${suffix}`,
      new Date('2025-12-31T17:00:00.000Z'),
    );
    const stillInScopeAfterForwardCutoff = await seedAssignedDeadline(
      pageIdA,
      agent.id,
      `in-scope-${suffix}`,
      new Date('2026-01-01T16:00:00.000Z'),
    );

    const visible = await appRequest()
      .get('/api/v1/conversations')
      .set(bearer(superAdminToken))
      .expect(200);
    expect(
      body<{ items: Array<{ id: string }> }>(visible).items.map(
        (row) => row.id,
      ),
    ).toContain(conversationId);

    const forwardDate = '2026-01-02';
    const movedForward = await appRequest()
      .patch(`/api/v1/pages/${pageIdA}`)
      .set(bearer(superAdminToken))
      .send({ conversationStartDate: forwardDate })
      .expect(200);
    expect(body<PageConfiguration>(movedForward).cutoffAt).toBe(
      '2026-01-01T16:00:00.000Z',
    );
    const excludedDeadline =
      await prisma.conversationReplyDeadline.findUniqueOrThrow({
        where: { id: excludedByForwardCutoff.deadlineId },
      });
    expect(excludedDeadline.state).toBe(ReplyDeadlineState.CANCELLED);
    const inScopeDeadline =
      await prisma.conversationReplyDeadline.findUniqueOrThrow({
        where: { id: stillInScopeAfterForwardCutoff.deadlineId },
      });
    expect(inScopeDeadline.state).toBe(ReplyDeadlineState.ACTIVE);
    expect(
      await prisma.message.findUnique({
        where: { id: excludedByForwardCutoff.messageId },
        select: { id: true },
      }),
    ).not.toBeNull();
    expect(
      await prisma.conversation.findUnique({
        where: { id: excludedByForwardCutoff.conversationId },
        select: { id: true },
      }),
    ).not.toBeNull();
    const hiddenList = await appRequest()
      .get('/api/v1/conversations')
      .set(bearer(superAdminToken))
      .expect(200);
    expect(
      body<{ items: Array<{ id: string }> }>(hiddenList).items.map(
        (row) => row.id,
      ),
    ).not.toContain(conversationId);
    await appRequest()
      .get(`/api/v1/conversations/${conversationId}`)
      .set(bearer(superAdminToken))
      .expect(404);

    const analyticsPeriod = {
      from: '2026-01-01',
      to: '2026-01-02',
      timeZone: 'Asia/Manila',
    };
    const hiddenAnalytics = await appRequest()
      .get('/api/v1/analytics/overview')
      .query(analyticsPeriod)
      .set(bearer(superAdminToken))
      .expect(200);
    expect(
      body<{
        volumeByPage: Array<{ pageId: string; conversations: number }>;
      }>(hiddenAnalytics).volumeByPage.find((row) => row.pageId === pageIdA)
        ?.conversations,
      // The deadline fixture at the new inclusive cutoff remains reportable;
      // only the original pre-cutoff thread is hidden here.
    ).toBe(1);

    const freshReplyAtNewCutoff = new Date('2026-01-01T16:00:00.000Z');
    const freshMessageId = `fresh-reply-${suffix}`;
    await sendWebhook(
      pageMetaIds[0],
      freshMessageId,
      freshReplyAtNewCutoff,
      senderPsid,
    );
    const freshMessage = await waitForMessage(freshMessageId);
    expect(freshMessage?.conversationId).toBe(conversationId);
    const recoveredThread = await appRequest()
      .get(`/api/v1/conversations/${conversationId}/messages`)
      .set(bearer(superAdminToken))
      .expect(200);
    const inScopeMessages = body<{
      items: Array<{ content: string | null; sentAt: string }>;
    }>(recoveredThread).items;
    expect(inScopeMessages).toHaveLength(1);
    expect(inScopeMessages[0].sentAt).toBe('2026-01-01T16:00:00.000Z');

    const recoveredAnalytics = await appRequest()
      .get('/api/v1/analytics/overview')
      .query(analyticsPeriod)
      .set(bearer(superAdminToken))
      .expect(200);
    expect(
      body<{
        volumeByPage: Array<{ pageId: string; conversations: number }>;
      }>(recoveredAnalytics).volumeByPage.find((row) => row.pageId === pageIdA)
        ?.conversations,
      // The forward-cutoff deadline fixture remains in scope alongside the
      // original thread, which re-enters after its fresh in-scope reply.
    ).toBe(2);

    await appRequest()
      .patch(`/api/v1/pages/${pageIdA}`)
      .set(bearer(superAdminToken))
      .send({ conversationStartDate: '2026-01-01' })
      .expect(409);
    const movedBackward = await appRequest()
      .patch(`/api/v1/pages/${pageIdA}`)
      .set(bearer(superAdminToken))
      .send({ conversationStartDate: '2026-01-01', confirmBackfill: true })
      .expect(200);
    expect(body<PageConfiguration>(movedBackward).backfillPending).toBe(true);
  });
});

type PageConfiguration = {
  id: string;
  metaPageId: string;
  isActive: boolean;
  humanAgentEnabled: boolean;
  conversationStartDate: string | null;
  timeZone: string;
  cutoffAt: string | null;
  hasCredentials: boolean;
  connectionStatus: string;
  backfillPending: boolean;
};

type PageConnectionCheck = {
  verified: boolean;
  message: string;
  page: PageConfiguration;
};

async function createUserToken(role: 'SUPER_ADMIN' | 'ADMIN' | 'AGENT') {
  const username = `page-config-${role.toLowerCase()}-${suffix}`;
  const password = `e2e-page-config-${role}-password`;
  const user = await prisma.user.create({
    data: {
      username,
      email: `${username}@example.test`,
      fullName: `Page Config ${role}`,
      passwordHash: await argon2.hash(password),
      role,
      ...(role === 'AGENT' ? { agentProfile: { create: {} } } : {}),
    },
  });
  userIds.push(user.id);
  const login = await appRequest()
    .post('/api/v1/auth/login')
    .send({ identifier: username, password })
    .expect(200);
  return body<{ accessToken: string }>(login).accessToken;
}

function pageInput(
  metaPageId: string,
  conversationStartDate: string,
  timeZone: string,
  accessToken = `synthetic-token-${suffix}`,
) {
  return {
    metaPageId,
    name: 'Synthetic Test Page',
    category: 'Community',
    conversationStartDate,
    timeZone,
    accessToken,
  };
}

async function seedAssignedDeadline(
  pageId: string,
  agentId: string,
  key: string,
  inboundAt: Date,
) {
  const contact = await prisma.contact.create({
    data: {
      pageId,
      metaPsid: `cutoff-deadline-${key}`,
    },
    select: { id: true },
  });
  const conversation = await prisma.conversation.create({
    data: {
      pageId,
      contactId: contact.id,
      assignedAgentId: agentId,
      status: 'ASSIGNED',
      assignedAt: new Date(inboundAt.getTime() - 1_000),
      assignmentVersion: 1,
      lastInboundAt: inboundAt,
      lastMessageAt: inboundAt,
    },
    select: { id: true },
  });
  const message = await prisma.message.create({
    data: {
      conversationId: conversation.id,
      metaMessageId: `cutoff-deadline-${key}`,
      direction: MessageDirection.INBOUND,
      senderType: 'CUSTOMER',
      content: 'Synthetic cutoff deadline message',
      sentAt: inboundAt,
    },
    select: { id: true },
  });
  const deadline = await prisma.conversationReplyDeadline.create({
    data: {
      conversationId: conversation.id,
      pageId,
      currentOwnerAgentId: agentId,
      assignmentVersion: 1,
      replyWaitStartedAt: inboundAt,
      replyDeadlineAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1_000),
      replyTimeoutHours: 24,
    },
    select: { id: true },
  });
  return {
    conversationId: conversation.id,
    messageId: message.id,
    deadlineId: deadline.id,
  };
}

function tomorrowInTimeZone(timeZone: string) {
  const tomorrow = new Date(`${currentDateInTimeZone(timeZone)}T00:00:00.000Z`);
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  return tomorrow.toISOString().slice(0, 10);
}

function mockConnectionCheck(checkedAppId: string) {
  jest.restoreAllMocks();
  jest
    .spyOn(axios, 'get')
    .mockResolvedValueOnce({
      data: {
        data: {
          app_id: checkedAppId,
          is_valid: true,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          scopes: [
            'pages_manage_metadata',
            'pages_messaging',
            'pages_read_engagement',
            'pages_show_list',
          ],
        },
      },
    })
    .mockResolvedValueOnce({
      data: {
        id: pageMetaIds[0],
        name: 'Synthetic Test Page',
        category: 'Community',
      },
    })
    .mockResolvedValueOnce({
      data: {
        data: [
          { id: appId, subscribed_fields: ['messages', 'message_echoes'] },
        ],
      },
    });
}

async function sendWebhook(
  pageMetaId: string,
  metaMessageId: string,
  timestamp: Date,
  senderPsid = `customer-${metaMessageId}`,
) {
  const payload = {
    object: 'page',
    entry: [
      {
        id: pageMetaId,
        messaging: [
          {
            sender: { id: senderPsid },
            recipient: { id: pageMetaId },
            timestamp: timestamp.getTime(),
            message: { mid: metaMessageId, text: 'Synthetic cutoff message' },
          },
        ],
      },
    ],
  };
  const serialized = JSON.stringify(payload);
  const signature = `sha256=${nodeCreateHmac('sha256', appSecret).update(serialized).digest('hex')}`;
  await appRequest()
    .post('/api/v1/webhooks/meta')
    .set('Content-Type', 'application/json')
    .set('x-hub-signature-256', signature)
    .send(serialized)
    .expect(200);
}

async function waitForMessage(metaMessageId: string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const message = await prisma.message.findUnique({
      where: { metaMessageId },
      select: { id: true, conversationId: true, sentAt: true },
    });
    if (message) return message;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return null;
}

function bearer(token: string) {
  return { Authorization: `Bearer ${token}` };
}

function appRequest() {
  return request(httpServer);
}

function body<T>(response: { body: unknown }): T {
  return response.body as T;
}
