import { ConfigService } from '@nestjs/config';
import {
  AssignmentType,
  ConversationStatus,
  MessageSendAttemptStatus,
  MessageType,
  PageSyncMode,
  PageSyncStatus,
  PrismaClient,
  UserRole,
} from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaAssignmentRepository } from '../../src/features/assignments/infrastructure/persistence/prisma-assignment.repository';
import { PrismaIncomingMessageRepository } from '../../src/features/webhooks/infrastructure/persistence/prisma-incoming-message.repository';
import { PrismaWebhookReceiptRepository } from '../../src/features/webhooks/infrastructure/persistence/prisma-webhook-receipt.repository';
import { PrismaService } from '../../src/core/database/prisma.service';
import { PageHistorySyncProcessor } from '../../src/features/facebook-pages/application/page-history-sync.processor';
import type { FacebookPageCredentialProvider } from '../../src/features/facebook-pages/application/facebook-page-credentials.port';
import type { MetaPageHistoryClient } from '../../src/features/facebook-pages/infrastructure/adapters/meta-page-history.client';
import type { IncomingMessageProcessor } from '../../src/features/webhooks/application/incoming-message.processor';
import type { Queue } from 'bullmq';

const suffix = randomUUID();
const metaPageId = `test-page-${suffix}`;
const metaAppId = 'integration-meta-app-id';

describe('conversation assignment and Meta ingestion (PostgreSQL)', () => {
  const prisma = new PrismaService(
    new ConfigService({ DATABASE_URL: process.env.DATABASE_URL }),
  );
  const assignments = new PrismaAssignmentRepository(
    prisma,
    new ConfigService({
      AGENT_PRESENCE_FRESHNESS_SECONDS: 120,
      CONVERSATION_AUTO_REASSIGN_AFTER_HOURS: 24,
    }),
  );
  const incoming = new PrismaIncomingMessageRepository(prisma, assignments, {
    getOrThrow: () => 24,
    get: (key: string) => (key === 'META_APP_ID' ? metaAppId : undefined),
  } as unknown as ConfigService);
  const receipts = new PrismaWebhookReceiptRepository(prisma);
  let pageId: string;
  let agentAId: string;
  let agentBId: string;
  let adminId: string;

  beforeAll(async () => {
    await prisma.$connect();
    const page = await prisma.facebookPage.create({
      data: { metaPageId, name: 'Integration Page' },
    });
    pageId = page.id;
    const [agentA, agentB, admin] = await Promise.all([
      createAgent(prisma, `a-${suffix}@example.test`, 'Agent A'),
      createAgent(prisma, `b-${suffix}@example.test`, 'Agent B'),
      prisma.user.create({
        data: {
          username: `admin-${suffix}`,
          email: `admin-${suffix}@example.test`,
          passwordHash: 'test-only',
          fullName: 'Integration Admin',
          role: UserRole.ADMIN,
        },
      }),
    ]);
    agentAId = agentA.id;
    agentBId = agentB.id;
    adminId = admin.id;
    await prisma.pageAgent.createMany({
      data: [
        { pageId, agentId: agentAId },
        { pageId, agentId: agentBId },
      ],
    });
    await prisma.routingState.create({ data: { pageId, version: 0 } });
  });

  beforeEach(async () => {
    await prisma.pageSyncRun.deleteMany({ where: { pageId } });
    await prisma.webhookEventReceipt.deleteMany({
      where: { pageMetaId: metaPageId },
    });
    await prisma.conversation.deleteMany({ where: { pageId } });
    await prisma.contact.deleteMany({ where: { pageId } });
    await prisma.facebookPage.update({
      where: { id: pageId },
      data: { cutoffAt: null, liveCutoverAt: null },
    });
    await prisma.routingState.update({
      where: { pageId },
      data: { lastAssignedAgentId: null, version: 0 },
    });
  });

  afterAll(async () => {
    await prisma.facebookPage.deleteMany({ where: { id: pageId } });
    await prisma.user.deleteMany({
      where: { id: { in: [agentAId, agentBId, adminId] } },
    });
    await prisma.$disconnect();
  });

  it('keeps two concurrent messages from one customer in a single assigned conversation', async () => {
    const senderPsid = `psid-${suffix}-same`;
    const [first, second] = await Promise.all([
      incoming.processMessage(inbound(`message-a-${suffix}`, senderPsid)),
      incoming.processMessage(inbound(`message-b-${suffix}`, senderPsid)),
    ]);

    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(false);
    if (first.duplicate || second.duplicate)
      throw new Error('Expected both distinct messages to persist.');
    expect(first.conversationId).toBe(second.conversationId);
    expect(first.assignedAgentId).toBeTruthy();
    expect(second.assignedAgentId).toBe(first.assignedAgentId);
    expect(
      await prisma.conversation.count({
        where: {
          pageId,
          contact: { metaPsid: senderPsid },
          status: { in: activeStatuses },
        },
      }),
    ).toBe(1);
    expect(
      await prisma.conversationAssignment.count({
        where: { conversationId: first.conversationId },
      }),
    ).toBe(1);
    expect(
      await prisma.realtimeEventOutbox.count({
        where: {
          conversationId: first.conversationId,
          eventName: 'conversation.assigned',
        },
      }),
    ).toBe(1);
  });

  it('assigns simultaneous new conversations to different agents and advances the Page cursor twice', async () => {
    const [left, right] = await Promise.all([
      incoming.processMessage(
        inbound(`message-c-${suffix}`, `psid-${suffix}-left`),
      ),
      incoming.processMessage(
        inbound(`message-d-${suffix}`, `psid-${suffix}-right`),
      ),
    ]);
    if (left.duplicate || right.duplicate)
      throw new Error('Expected new conversations.');

    expect(new Set([left.assignedAgentId, right.assignedAgentId])).toEqual(
      new Set([agentAId, agentBId]),
    );
    expect(
      await prisma.routingState.findUniqueOrThrow({ where: { pageId } }),
    ).toMatchObject({ version: 2 });
  });

  it('does not advance the routing cursor or write history when assignment transaction rolls back', async () => {
    const contact = await prisma.contact.create({
      data: { pageId, metaPsid: `psid-${suffix}-rollback` },
    });
    const conversation = await prisma.conversation.create({
      data: {
        pageId,
        contactId: contact.id,
        status: ConversationStatus.UNASSIGNED,
      },
    });

    await expect(
      prisma.$transaction(async (transaction) => {
        await assignments.assignRoundRobinInTransaction(
          transaction,
          conversation.id,
        );
        throw new Error('force transaction rollback');
      }),
    ).rejects.toThrow('force transaction rollback');

    expect(
      await prisma.routingState.findUniqueOrThrow({ where: { pageId } }),
    ).toMatchObject({
      lastAssignedAgentId: null,
      version: 0,
    });
    expect(
      await prisma.conversation.findUniqueOrThrow({
        where: { id: conversation.id },
      }),
    ).toMatchObject({
      assignedAgentId: null,
      status: ConversationStatus.UNASSIGNED,
    });
    expect(
      await prisma.conversationAssignment.count({
        where: { conversationId: conversation.id },
      }),
    ).toBe(0);
    expect(
      await prisma.realtimeEventOutbox.count({
        where: {
          conversationId: conversation.id,
          eventName: 'conversation.assigned',
        },
      }),
    ).toBe(0);
  });

  it('deduplicates webhook retries without creating another assignment or cursor advance', async () => {
    const event = inbound(
      `message-idempotent-${suffix}`,
      `psid-${suffix}-idempotent`,
    );
    const first = await incoming.processMessage(event);
    const retry = await incoming.processMessage(event);

    expect(first.duplicate).toBe(false);
    expect(retry).toEqual({ duplicate: true });
    if (first.duplicate)
      throw new Error('Expected the first delivery to persist.');
    expect(
      await prisma.message.count({
        where: { metaMessageId: event.metaMessageId },
      }),
    ).toBe(1);
    expect(
      await prisma.conversationAssignment.count({
        where: { conversationId: first.conversationId },
      }),
    ).toBe(1);
    expect(
      await prisma.routingState.findUniqueOrThrow({ where: { pageId } }),
    ).toMatchObject({ version: 1 });
  });

  it('stores durable webhook receipts and ignores events before the Page cutoff without retaining their payload', async () => {
    const event = inbound(`receipt-${suffix}`, `receipt-psid-${suffix}`);
    const first = await receipts.record(event);
    const retry = await receipts.record(event);
    expect(first).toMatchObject({ shouldQueue: true });
    expect(retry).toEqual(first);
    expect(
      await prisma.webhookEventReceipt.findUniqueOrThrow({
        where: { id: first.id },
      }),
    ).toMatchObject({
      pageMetaId: metaPageId,
      metaMessageId: event.metaMessageId,
      status: 'PENDING',
      payload: event,
    });
    const claims = await Promise.all([
      receipts.claimForQueue(first.id),
      receipts.claimForQueue(first.id),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const processing = await receipts.getForProcessing(first.id);
    expect(processing).toMatchObject({ message: event, attempt: 1 });
    expect(await receipts.getForProcessing(first.id)).toBeNull();
    await receipts.markFailure({
      id: first.id,
      attempt: processing!.attempt,
      errorCode: 'TEMPORARY_FAILURE',
      terminal: false,
    });
    expect(
      await prisma.webhookEventReceipt.findUniqueOrThrow({
        where: { id: first.id },
      }),
    ).toMatchObject({ status: 'QUEUED' });
    await prisma.$executeRaw`
      UPDATE webhook_event_receipts
      SET updated_at = NOW() - INTERVAL '11 minutes'
      WHERE id = ${first.id}::uuid
    `;
    await receipts.recoverStale();
    expect(
      await prisma.webhookEventReceipt.findUniqueOrThrow({
        where: { id: first.id },
      }),
    ).toMatchObject({ status: 'PENDING' });
    expect(await receipts.claimForQueue(first.id)).toBe(true);
    const secondProcessing = await receipts.getForProcessing(first.id);
    expect(secondProcessing).toMatchObject({ attempt: 2 });
    await receipts.markProcessed({
      id: first.id,
      attempt: processing!.attempt,
    });
    expect(
      await prisma.webhookEventReceipt.findUniqueOrThrow({
        where: { id: first.id },
      }),
    ).toMatchObject({ status: 'PROCESSING', payload: event });
    await receipts.markProcessed({
      id: first.id,
      attempt: secondProcessing!.attempt,
    });
    expect(
      await prisma.webhookEventReceipt.findUniqueOrThrow({
        where: { id: first.id },
      }),
    ).toMatchObject({ status: 'PROCESSED', payload: null });

    await prisma.facebookPage.update({
      where: { id: pageId },
      data: { cutoffAt: new Date(Date.now() + 60_000) },
    });
    const staleEvent = inbound(
      `stale-receipt-${suffix}`,
      `stale-psid-${suffix}`,
    );
    const stale = await receipts.record(staleEvent);
    expect(stale.shouldQueue).toBe(false);
    expect(
      await prisma.webhookEventReceipt.findUniqueOrThrow({
        where: { id: stale.id },
      }),
    ).toMatchObject({
      status: 'IGNORED',
      payload: null,
    });
  });

  it('imports overlapping historical messages once without assigning and corrects the conversation start', async () => {
    const cutoffAt = new Date('2026-01-01T00:00:00.000Z');
    const liveCutoverAt = new Date('2026-02-01T00:00:00.000Z');
    const earliestAt = new Date('2026-01-15T10:00:00.000Z');
    const laterAt = new Date('2026-01-25T10:00:00.000Z');
    const metaConversationId = `history-thread-${suffix}`;
    const senderPsid = `history-psid-${suffix}`;
    await prisma.facebookPage.update({
      where: { id: pageId },
      data: { isActive: true, cutoffAt, liveCutoverAt },
    });
    const contact = await prisma.contact.create({
      data: { pageId, metaPsid: senderPsid, displayName: 'History customer' },
    });
    const existingConversation = await prisma.conversation.create({
      data: {
        pageId,
        contactId: contact.id,
        metaConversationId,
        status: ConversationStatus.RESOLVED,
        openedAt: laterAt,
        lastMessageAt: laterAt,
        resolvedAt: laterAt,
      },
    });
    await prisma.message.create({
      data: {
        conversationId: existingConversation.id,
        metaMessageId: `history-later-${suffix}`,
        direction: 'INBOUND',
        senderType: 'CUSTOMER',
        messageType: MessageType.TEXT,
        content: 'Later message already stored',
        sentAt: laterAt,
      },
    });
    const run = await prisma.pageSyncRun.create({
      data: {
        pageId,
        mode: PageSyncMode.INITIAL_BACKFILL,
        status: PageSyncStatus.QUEUED,
        cutoffAtSnapshot: cutoffAt,
      },
    });
    const history = {
      listConversations: jest.fn().mockResolvedValue({
        items: [
          {
            id: metaConversationId,
            updated_time: laterAt.toISOString(),
            participants: {
              data: [
                { id: metaPageId, name: 'Integration Page' },
                { id: senderPsid, name: 'History customer' },
              ],
            },
          },
        ],
        nextCursor: null,
      }),
      listMessages: jest.fn().mockResolvedValue({
        items: [
          {
            id: `history-earliest-${suffix}`,
            created_time: earliestAt.toISOString(),
            from: { id: senderPsid },
            to: { data: [{ id: metaPageId }] },
            message: 'Earliest imported message',
          },
          {
            id: `history-later-${suffix}`,
            created_time: laterAt.toISOString(),
            from: { id: senderPsid },
            to: { data: [{ id: metaPageId }] },
            message: 'Later message already stored',
          },
        ],
        nextCursor: null,
      }),
    };

    await createHistoryProcessor(prisma, history).process(run.id);

    const storedConversation = await prisma.conversation.findUniqueOrThrow({
      where: { id: existingConversation.id },
      include: { messages: true },
    });
    expect(storedConversation.openedAt).toEqual(earliestAt);
    expect(storedConversation.messages).toHaveLength(2);
    expect(
      await prisma.conversationAssignment.count({
        where: { conversationId: existingConversation.id },
      }),
    ).toBe(0);
    expect(
      await prisma.pageSyncRun.findUniqueOrThrow({ where: { id: run.id } }),
    ).toMatchObject({
      status: PageSyncStatus.COMPLETED,
      messagesImported: 1,
      conversationsImported: 0,
    });
  });

  it('does not persist a page after a history worker loses its lease', async () => {
    const cutoffAt = new Date('2026-01-01T00:00:00.000Z');
    await prisma.facebookPage.update({
      where: { id: pageId },
      data: {
        isActive: true,
        cutoffAt,
        liveCutoverAt: new Date('2026-02-01T00:00:00.000Z'),
      },
    });
    const run = await prisma.pageSyncRun.create({
      data: {
        pageId,
        mode: PageSyncMode.INITIAL_BACKFILL,
        status: PageSyncStatus.QUEUED,
        cutoffAtSnapshot: cutoffAt,
      },
    });
    const history = {
      listConversations: jest.fn(async () => {
        await prisma.pageSyncRun.update({
          where: { id: run.id },
          data: { status: PageSyncStatus.COOLDOWN },
        });
        return {
          items: [
            {
              id: `lost-lease-thread-${suffix}`,
              updated_time: '2026-01-15T10:00:00.000Z',
              participants: {
                data: [
                  { id: metaPageId, name: 'Integration Page' },
                  { id: `lost-lease-psid-${suffix}`, name: 'Lease customer' },
                ],
              },
            },
          ],
          nextCursor: null,
        };
      }),
      listMessages: jest
        .fn()
        .mockResolvedValue({ items: [], nextCursor: null }),
    };

    await createHistoryProcessor(prisma, history).process(run.id);

    expect(history.listMessages).not.toHaveBeenCalled();
    expect(
      await prisma.pageSyncRun.findUniqueOrThrow({ where: { id: run.id } }),
    ).toMatchObject({ status: PageSyncStatus.COOLDOWN });
    expect(await prisma.conversation.count({ where: { pageId } })).toBe(0);
  });

  it('stores Page echoes as outbound history without routing or reopening work', async () => {
    const event = {
      ...inbound(`echo-${suffix}`, `echo-psid-${suffix}`),
      direction: 'OUTBOUND' as const,
      senderType: 'PAGE' as const,
    };
    const result = await incoming.processPageMessage(event);
    expect(result.duplicate).toBe(false);
    if (result.duplicate) throw new Error('Expected Page echo to persist.');
    expect(result).toMatchObject({
      assigned: false,
      assignedAgentId: null,
      message: { direction: 'OUTBOUND', senderType: 'PAGE' },
    });
    expect(
      await prisma.conversation.findUniqueOrThrow({
        where: { id: result.conversationId },
      }),
    ).toMatchObject({
      status: ConversationStatus.RESOLVED,
      assignedAgentId: null,
    });
    expect(
      await prisma.conversationAssignment.count({
        where: { conversationId: result.conversationId },
      }),
    ).toBe(0);
    expect(
      await prisma.routingState.findUniqueOrThrow({ where: { pageId } }),
    ).toMatchObject({ version: 0 });
    await expect(incoming.processPageMessage(event)).resolves.toEqual({
      duplicate: true,
    });
  });

  it('reconciles a unique echo from this Meta app to its uncertain agent send', async () => {
    const senderPsid = `psid-${suffix}-echo-reconcile`;
    const received = await incoming.processMessage(
      inbound(`echo-reconcile-inbound-${suffix}`, senderPsid),
    );
    if (received.duplicate || !received.assignedAgentId)
      throw new Error(
        'Expected an assigned conversation for send reconciliation.',
      );
    expect(received.messageEventPersisted).toBe(true);
    const inboundOutboxEvent = await prisma.realtimeEventOutbox.findFirst({
      where: {
        eventName: 'message.received',
        conversationId: received.conversationId,
      },
      orderBy: { id: 'desc' },
    });
    expect(inboundOutboxEvent?.payload).toMatchObject({
      messageId: received.message.id,
    });

    const content = 'Confirm this Convox reply once';
    const timestamp = new Date();
    const attempt = await prisma.messageSendAttempt.create({
      data: {
        conversationId: received.conversationId,
        actorId: received.assignedAgentId,
        requestId: randomUUID(),
        content,
        status: MessageSendAttemptStatus.UNKNOWN,
        createdAt: new Date(timestamp.getTime() - 1_000),
      },
    });
    const event = {
      pageMetaId: metaPageId,
      metaMessageId: `echo-reconcile-${suffix}`,
      senderPsid,
      timestamp: timestamp.toISOString(),
      direction: 'OUTBOUND' as const,
      senderType: 'PAGE' as const,
      isMetaEcho: true,
      metaAppId,
      content,
      messageType: MessageType.TEXT,
    };

    const result = await incoming.processPageMessage(event);
    expect(result.duplicate).toBe(false);
    if (result.duplicate) throw new Error('Expected the app echo to persist.');
    expect(result).toMatchObject({
      reconciledSend: true,
      messageEventPersisted: true,
      actorUserId: received.assignedAgentId,
      message: { direction: 'OUTBOUND', senderType: 'AGENT', content },
    });
    const sentOutboxEvent = await prisma.realtimeEventOutbox.findFirst({
      where: {
        eventName: 'message.sent',
        conversationId: received.conversationId,
      },
      orderBy: { id: 'desc' },
    });
    expect(sentOutboxEvent?.payload).toMatchObject({
      messageId: result.message.id,
      actorUserId: received.assignedAgentId,
    });
    const [savedAttempt, savedMessage, savedConversation] = await Promise.all([
      prisma.messageSendAttempt.findUniqueOrThrow({
        where: { id: attempt.id },
      }),
      prisma.message.findUniqueOrThrow({
        where: { metaMessageId: event.metaMessageId },
      }),
      prisma.conversation.findUniqueOrThrow({
        where: { id: received.conversationId },
      }),
    ]);
    expect(savedAttempt).toMatchObject({
      status: MessageSendAttemptStatus.SENT,
      metaMessageId: event.metaMessageId,
    });
    expect(savedAttempt.messageId).toBe(savedMessage.id);
    expect(savedMessage).toMatchObject({
      direction: 'OUTBOUND',
      senderType: 'AGENT',
      senderId: received.assignedAgentId,
      content,
    });
    expect(savedConversation).toMatchObject({
      status: ConversationStatus.IN_PROGRESS,
      lastHumanReplyAt: timestamp,
    });
    expect(
      await prisma.message.count({
        where: { metaMessageId: event.metaMessageId },
      }),
    ).toBe(1);
    await expect(incoming.processPageMessage(event)).resolves.toEqual({
      duplicate: true,
    });
    expect(
      await prisma.message.count({
        where: { metaMessageId: event.metaMessageId },
      }),
    ).toBe(1);
  });

  it('does not claim an echo from another app as a Convox send', async () => {
    const senderPsid = `psid-${suffix}-other-echo-app`;
    const received = await incoming.processMessage(
      inbound(`other-echo-app-inbound-${suffix}`, senderPsid),
    );
    if (received.duplicate || !received.assignedAgentId)
      throw new Error(
        'Expected an assigned conversation for send reconciliation.',
      );
    const content = 'Same text from a different app';
    const attempt = await prisma.messageSendAttempt.create({
      data: {
        conversationId: received.conversationId,
        actorId: received.assignedAgentId,
        requestId: randomUUID(),
        content,
        status: MessageSendAttemptStatus.UNKNOWN,
      },
    });
    const event = {
      pageMetaId: metaPageId,
      metaMessageId: `other-echo-app-${suffix}`,
      senderPsid,
      timestamp: new Date().toISOString(),
      direction: 'OUTBOUND' as const,
      senderType: 'PAGE' as const,
      isMetaEcho: true,
      metaAppId: 'different-meta-app-id',
      content,
      messageType: MessageType.TEXT,
    };

    const result = await incoming.processPageMessage(event);
    expect(result.duplicate).toBe(false);
    if (result.duplicate)
      throw new Error('Expected external Page echo to persist.');
    expect(result).not.toHaveProperty('reconciledSend');
    expect(result).toMatchObject({
      message: { senderType: 'PAGE', content },
    });
    await expect(
      prisma.messageSendAttempt.findUniqueOrThrow({
        where: { id: attempt.id },
      }),
    ).resolves.toMatchObject({ status: MessageSendAttemptStatus.UNKNOWN });
    await expect(
      prisma.message.findUniqueOrThrow({
        where: { metaMessageId: event.metaMessageId },
      }),
    ).resolves.toMatchObject({ senderType: 'PAGE', senderId: null });
  });

  it('stores pre-cutover inbound events as passive resolved history without routing', async () => {
    const senderPsid = `psid-${suffix}-pre-cutover`;
    const event = {
      ...inbound(`pre-cutover-${suffix}`, senderPsid),
      timestamp: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    };
    await prisma.facebookPage.update({
      where: { id: pageId },
      data: { liveCutoverAt: new Date() },
    });
    const cursorBefore = await prisma.routingState.findUniqueOrThrow({
      where: { pageId },
    });

    const result = await incoming.processMessage(event);
    expect(result.duplicate).toBe(false);
    if (result.duplicate)
      throw new Error('Expected historical message to persist.');
    expect(result).toMatchObject({
      assigned: false,
      assignedAgentId: null,
      createdConversation: true,
      message: { direction: 'INBOUND', senderType: 'CUSTOMER' },
    });
    expect(
      await prisma.conversation.findUniqueOrThrow({
        where: { id: result.conversationId },
      }),
    ).toMatchObject({
      status: ConversationStatus.RESOLVED,
      assignedAgentId: null,
      resolvedAt: new Date(event.timestamp),
    });
    expect(
      await prisma.conversationAssignment.count({
        where: { conversationId: result.conversationId },
      }),
    ).toBe(0);
    expect(
      await prisma.routingState.findUniqueOrThrow({ where: { pageId } }),
    ).toMatchObject({
      version: cursorBefore.version,
      lastAssignedAgentId: cursorBefore.lastAssignedAgentId,
    });
    await expect(incoming.processMessage(event)).resolves.toEqual({
      duplicate: true,
    });
  });

  it('keeps pre-cutover history on an existing active conversation without changing its assignment', async () => {
    const senderPsid = `psid-${suffix}-active-pre-cutover`;
    const live = await incoming.processMessage(
      inbound(`active-live-${suffix}`, senderPsid),
    );
    if (live.duplicate)
      throw new Error('Expected live message to be assigned.');
    const cursorBefore = await prisma.routingState.findUniqueOrThrow({
      where: { pageId },
    });
    await prisma.facebookPage.update({
      where: { id: pageId },
      data: { liveCutoverAt: new Date() },
    });
    const historical = {
      ...inbound(`active-pre-cutover-${suffix}`, senderPsid),
      timestamp: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    };

    const result = await incoming.processMessage(historical);
    expect(result.duplicate).toBe(false);
    if (result.duplicate)
      throw new Error('Expected historical message to persist.');
    expect(result).toMatchObject({
      conversationId: live.conversationId,
      assigned: false,
      assignedAgentId: live.assignedAgentId,
      createdConversation: false,
    });
    expect(
      await prisma.conversation.findUniqueOrThrow({
        where: { id: live.conversationId },
      }),
    ).toMatchObject({
      status: ConversationStatus.ASSIGNED,
      assignedAgentId: live.assignedAgentId,
    });
    expect(
      await prisma.routingState.findUniqueOrThrow({ where: { pageId } }),
    ).toMatchObject({
      version: cursorBefore.version,
      lastAssignedAgentId: cursorBefore.lastAssignedAgentId,
    });
  });

  it('keeps a conversation unassigned and preserves the cursor when no candidate is eligible', async () => {
    const contact = await prisma.contact.create({
      data: { pageId, metaPsid: `psid-${suffix}-unavailable` },
    });
    const conversation = await prisma.conversation.create({
      data: {
        pageId,
        contactId: contact.id,
        status: ConversationStatus.UNASSIGNED,
      },
    });
    await prisma.agentProfile.updateMany({
      where: { userId: { in: [agentAId, agentBId] } },
      data: { acceptingConversations: false },
    });
    try {
      await expect(
        assignments.assignRoundRobin(conversation.id),
      ).resolves.toMatchObject({ status: 'no_agent' });
      expect(
        await prisma.conversation.findUniqueOrThrow({
          where: { id: conversation.id },
        }),
      ).toMatchObject({
        assignedAgentId: null,
        status: ConversationStatus.UNASSIGNED,
      });
      expect(
        await prisma.routingState.findUniqueOrThrow({ where: { pageId } }),
      ).toMatchObject({
        lastAssignedAgentId: null,
        version: 0,
      });
      expect(
        await prisma.conversationAssignment.count({
          where: { conversationId: conversation.id },
        }),
      ).toBe(0);
    } finally {
      await prisma.agentProfile.updateMany({
        where: { userId: { in: [agentAId, agentBId] } },
        data: { acceptingConversations: true },
      });
    }
  });

  it('keeps round-robin cursors isolated by Page', async () => {
    const otherPage = await prisma.facebookPage.create({
      data: {
        metaPageId: `test-page-other-${suffix}`,
        name: 'Other Integration Page',
      },
    });
    try {
      await prisma.pageAgent.createMany({
        data: [
          { pageId: otherPage.id, agentId: agentAId },
          { pageId: otherPage.id, agentId: agentBId },
        ],
      });
      const contact = await prisma.contact.create({
        data: { pageId: otherPage.id, metaPsid: `psid-${suffix}-other-page` },
      });
      const conversation = await prisma.conversation.create({
        data: { pageId: otherPage.id, contactId: contact.id },
      });
      await expect(
        assignments.assignRoundRobin(conversation.id),
      ).resolves.toMatchObject({ status: 'assigned' });
      expect(
        await prisma.routingState.findUniqueOrThrow({
          where: { pageId: otherPage.id },
        }),
      ).toMatchObject({ version: 1 });
      expect(
        await prisma.routingState.findUniqueOrThrow({ where: { pageId } }),
      ).toMatchObject({ version: 0, lastAssignedAgentId: null });
    } finally {
      await prisma.facebookPage.delete({ where: { id: otherPage.id } });
    }
  });

  it('reopens a recently resolved conversation and retains its eligible agent', async () => {
    const contact = await prisma.contact.create({
      data: { pageId, metaPsid: `psid-${suffix}-reopen` },
    });
    const resolvedAt = new Date(Date.now() - 60 * 60 * 1000);
    const conversation = await prisma.conversation.create({
      data: {
        pageId,
        contactId: contact.id,
        assignedAgentId: agentAId,
        status: ConversationStatus.RESOLVED,
        assignedAt: resolvedAt,
        resolvedAt,
      },
    });
    const cursorBefore = await prisma.routingState.findUniqueOrThrow({
      where: { pageId },
    });

    const result = await incoming.processMessage(
      inbound(`message-reopen-${suffix}`, `psid-${suffix}-reopen`),
    );

    expect(result.duplicate).toBe(false);
    if (result.duplicate)
      throw new Error('Expected the reopen message to persist.');
    expect(result.conversationId).toBe(conversation.id);
    expect(result.createdConversation).toBe(false);
    expect(result.assignedAgentId).toBe(agentAId);
    expect(
      await prisma.conversationAssignment.findFirstOrThrow({
        where: {
          conversationId: conversation.id,
          assignmentType: AssignmentType.REOPEN,
        },
      }),
    ).toMatchObject({ toAgentId: agentAId });
    expect(
      await prisma.routingState.findUniqueOrThrow({ where: { pageId } }),
    ).toMatchObject({
      version: cursorBefore.version,
      lastAssignedAgentId: cursorBefore.lastAssignedAgentId,
    });
  });

  it('reopens the same conversation through round robin after the owner retention window', async () => {
    const contact = await prisma.contact.create({
      data: { pageId, metaPsid: `psid-${suffix}-reopen-old` },
    });
    const resolvedAt = new Date(Date.now() - 25 * 60 * 60 * 1000);
    const oldConversation = await prisma.conversation.create({
      data: {
        pageId,
        contactId: contact.id,
        assignedAgentId: agentAId,
        status: ConversationStatus.RESOLVED,
        assignedAt: resolvedAt,
        resolvedAt,
      },
    });

    const result = await incoming.processMessage(
      inbound(
        `message-new-after-window-${suffix}`,
        `psid-${suffix}-reopen-old`,
      ),
    );

    expect(result.duplicate).toBe(false);
    if (result.duplicate)
      throw new Error('Expected the resolved conversation to reopen.');
    expect(result.conversationId).toBe(oldConversation.id);
    expect(result.createdConversation).toBe(false);
    expect(result.assignedAgentId).toBeTruthy();
    expect(
      await prisma.conversation.findUniqueOrThrow({
        where: { id: oldConversation.id },
      }),
    ).toMatchObject({ status: ConversationStatus.ASSIGNED });
  });

  it('records manual assignment and audit atomically without changing the round-robin cursor', async () => {
    const first = await incoming.processMessage(
      inbound(`message-manual-${suffix}`, `psid-${suffix}-manual`),
    );
    if (first.duplicate) throw new Error('Expected new conversation.');
    const cursorBefore = await prisma.routingState.findUniqueOrThrow({
      where: { pageId },
    });
    const reassignedAgentId =
      first.assignedAgentId === agentAId ? agentBId : agentAId;

    const result = await assignments.manualAssign({
      conversationId: first.conversationId,
      agentId: reassignedAgentId,
      actorUserId: adminId,
      reason: 'Integration test reassignment',
    });

    expect(result).toMatchObject({
      status: 'assigned',
      fromAgentId: first.assignedAgentId,
      toAgentId: reassignedAgentId,
    });
    expect(
      await prisma.routingState.findUniqueOrThrow({ where: { pageId } }),
    ).toMatchObject({
      lastAssignedAgentId: cursorBefore.lastAssignedAgentId,
      version: cursorBefore.version,
    });
    expect(
      await prisma.conversationAssignment.findFirstOrThrow({
        where: {
          conversationId: first.conversationId,
          assignmentType: AssignmentType.MANUAL,
        },
      }),
    ).toMatchObject({
      assignedByUserId: adminId,
      toAgentId: reassignedAgentId,
    });
    expect(
      await prisma.auditLog.findFirstOrThrow({
        where: {
          action: 'conversation.manually_assigned',
          resourceId: first.conversationId,
        },
      }),
    ).toMatchObject({ actorUserId: adminId });
  });
});

const activeStatuses = [
  ConversationStatus.UNASSIGNED,
  ConversationStatus.ASSIGNED,
  ConversationStatus.IN_PROGRESS,
  ConversationStatus.WAITING_CUSTOMER,
];

function createHistoryProcessor(
  prisma: PrismaService,
  history: unknown,
): PageHistorySyncProcessor {
  const credentials: FacebookPageCredentialProvider = {
    getCredentials: () =>
      Promise.resolve({
        metaPageId,
        accessToken: 'synthetic-history-token',
        graphApiVersion: 'v26.0',
      }),
  };
  const incomingProcessor = {
    process: jest.fn().mockResolvedValue(undefined),
  } as unknown as IncomingMessageProcessor;
  const queue = {
    add: jest.fn().mockResolvedValue(undefined),
  } as unknown as Queue<{ runId: string }>;
  return new PageHistorySyncProcessor(
    prisma,
    credentials,
    history as MetaPageHistoryClient,
    incomingProcessor,
    queue,
  );
}

function inbound(metaMessageId: string, senderPsid: string) {
  return {
    pageMetaId: metaPageId,
    metaMessageId,
    senderPsid,
    timestamp: new Date().toISOString(),
    content: 'Integration test message',
    messageType: MessageType.TEXT,
  };
}

async function createAgent(
  prisma: PrismaClient,
  email: string,
  fullName: string,
) {
  return prisma.user.create({
    data: {
      username: email.split('@')[0],
      email,
      passwordHash: 'test-only',
      fullName,
      role: UserRole.AGENT,
      agentProfile: {
        create: {
          presenceStatus: 'ONLINE',
          acceptingConversations: true,
          maxActiveConversations: 100,
          lastSeenAt: new Date(),
        },
      },
    },
  });
}
