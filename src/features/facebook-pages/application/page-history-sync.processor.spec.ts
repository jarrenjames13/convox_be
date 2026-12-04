import { PageSyncMode, PageSyncStatus } from '@prisma/client';
import type { PrismaService } from '../../../core/database/prisma.service';
import type { Queue } from 'bullmq';
import type { ConfigService } from '@nestjs/config';
import { IncomingMessageProcessor } from '../../webhooks/application/incoming-message.processor';
import { PageCredentialCipher } from '../infrastructure/adapters/page-credential-cipher';
import { MetaPageHistoryError } from '../infrastructure/adapters/meta-page-history.client';
import type { MetaPageHistoryClient } from '../infrastructure/adapters/meta-page-history.client';
import type { MetaPageHistoryPage } from '../infrastructure/adapters/meta-page-history.client';
import { PrismaFacebookPageCredentialProvider } from '../infrastructure/adapters/prisma-facebook-page-credential.provider';
import type { FacebookPageCredentialProvider } from './facebook-page-credentials.port';
import { PageHistorySyncProcessor } from './page-history-sync.processor';

const pageId = 'page-1';
const metaPageId = 'meta-page-1';
const conversationId = 'conversation-1';
const contactId = 'contact-1';
const metaConversationId = 'meta-conversation-1';
const checkpointConversationCursor = 'conversation-page-cursor-7';
const checkpointMessageCursor = 'message-page-cursor-4';
const cutoffAt = new Date('2026-01-01T00:00:00.000Z');
const messageAt = new Date('2026-02-01T12:00:00.000Z');

describe('PageHistorySyncProcessor operational recovery', () => {
  it('keeps a provider link on the historical conversation and imports new replies into the newer conversation', async () => {
    const oldMessage = historyMessage('old-inbound', 'Older inquiry');
    const newInbound = {
      ...historyMessage('new-inbound', 'New inquiry'),
      created_time: '2026-02-02T12:00:00.000Z',
    };
    const newReply = {
      ...historyMessage('new-outbound', 'New reply'),
      from: { id: metaPageId },
      to: { data: [{ id: 'customer-1' }] },
      created_time: '2026-02-02T12:01:00.000Z',
    };
    const harness = makeHarness({
      run: makeRun({ mode: PageSyncMode.RECONCILIATION }),
      storedMessages: [oldMessage, newInbound],
    });
    const newer = {
      ...harness.state.conversation,
      id: 'conversation-2',
      metaConversationId: null,
      status: 'ASSIGNED',
      assignedAgentId: 'agent-1',
      resolvedAt: null,
      openedAt: new Date(newInbound.created_time),
    };
    harness.localConversations.push(newer);
    harness.messageOwners.set('new-inbound', newer);
    harness.history.listConversations.mockResolvedValue({
      items: [graphConversation()],
      nextCursor: null,
    });
    harness.history.listMessages.mockResolvedValue({
      items: [newReply, newInbound, oldMessage],
      nextCursor: null,
    });

    await harness.processor.process('run-1');

    expect(harness.state.run.status).toBe(PageSyncStatus.COMPLETED);
    expect(harness.state.pageConversationSync).toHaveProperty(
      'conversationId',
      conversationId,
    );
    expect(harness.state.messages.get('new-outbound')).toHaveProperty(
      'conversationId',
      newer.id,
    );
    expect(harness.messageOwners.get('new-inbound')).toBe(newer);
    expect(harness.state.messages.get('old-inbound')).toBe(oldMessage);
    expect(newer.assignedAgentId).toBe('agent-1');
  });

  it('rejects a provider message already stored for another contact', async () => {
    const unexpected = historyMessage('foreign-message', 'Another customer');
    const harness = makeHarness({ storedMessages: [unexpected] });
    harness.messageOwners.set('foreign-message', {
      ...harness.state.conversation,
      id: 'conversation-2',
      contactId: 'another-contact',
    });
    harness.history.listConversations.mockResolvedValue({
      items: [graphConversation()],
      nextCursor: null,
    });
    harness.history.listMessages.mockResolvedValue({
      items: [unexpected, historyMessage('new-message', 'A reply')],
      nextCursor: null,
    });

    await harness.processor.process('run-1');

    expect(harness.state.run.lastErrorCode).toBe(
      'PAGE_HISTORY_THREAD_CONFLICT',
    );
    expect(harness.state.messages.has('new-message')).toBe(false);
  });

  it('skips batches of older threads and routes a recent thread even when Meta returns it out of order', async () => {
    const harness = makeHarness({
      run: makeRun({ mode: PageSyncMode.RECONCILIATION }),
    });
    harness.state.page.liveCutoverAt = new Date('2026-01-20T00:00:00.000Z');
    harness.state.page.backfillPending = true;
    harness.history.listConversations.mockResolvedValue({
      items: [
        {
          ...graphConversation(),
          id: 'older-thread',
          updated_time: '2026-01-19T00:00:00.000Z',
        },
        {
          ...graphConversation(),
          id: 'oldest-thread',
          updated_time: '2026-01-18T00:00:00.000Z',
        },
        graphConversation(),
      ],
      nextCursor: null,
    });
    harness.history.listMessages.mockResolvedValue({
      items: [
        historyMessage('live-message', 'New customer message'),
        {
          ...historyMessage('older-message', 'Older customer message'),
          created_time: '2026-01-19T00:00:00.000Z',
        },
      ],
      nextCursor: null,
    });

    await harness.processor.process('run-1');

    expect(harness.history.listMessages).toHaveBeenCalledTimes(1);
    expect(harness.incomingMessages.process.mock.calls).toEqual([
      [
        expect.objectContaining({
          metaMessageId: 'live-message',
          direction: 'INBOUND',
        }),
      ],
    ]);
    expect([...harness.state.messages.keys()]).toEqual(['live-message']);
    expect(harness.state.run).toMatchObject({
      conversationsScanned: 3,
      pagesScanned: 1,
      status: PageSyncStatus.COMPLETED,
    });
    expect(harness.state.page.backfillPending).toBe(true);
    expect(harness.state.pageConversationSync).not.toHaveProperty(
      'historyComplete',
      true,
    );
  });

  it.each([PageSyncMode.BACKFILL, PageSyncMode.RECONCILIATION])(
    'completes %s at a batch entirely before the cutoff even when Meta has more results',
    async (mode) => {
      const harness = makeHarness({
        run: makeRun({ mode, conversationCursor: 'current-batch' }),
      });
      harness.state.page.backfillPending = mode === PageSyncMode.BACKFILL;
      harness.history.listConversations.mockResolvedValue({
        items: [
          { ...graphConversation(), updated_time: '2025-12-31T23:59:59.000Z' },
        ],
        nextCursor: 'older-batch',
      });

      await harness.processor.process('run-1');

      expect(harness.history.listMessages).not.toHaveBeenCalled();
      expect(harness.queue.add).not.toHaveBeenCalled();
      expect(harness.state.run).toMatchObject({
        status: PageSyncStatus.COMPLETED,
        conversationCursor: null,
        hasMore: false,
        conversationsScanned: 1,
        pagesScanned: 1,
      });
      expect(harness.state.page.backfillPending).toBe(false);
      expect(harness.state.page.lastSyncAt).toBeInstanceOf(Date);
    },
  );

  it('recovers recent messages with overlap and stops before older message pages', async () => {
    const harness = makeHarness({
      run: makeRun({ mode: PageSyncMode.RECONCILIATION }),
      previousReconciliationAt: new Date(messageAt.getTime() + 60_000),
    });
    harness.history.listConversations.mockResolvedValue({
      items: [
        {
          ...graphConversation(),
          updated_time: new Date(messageAt.getTime() + 120_000).toISOString(),
        },
      ],
      nextCursor: null,
    });
    harness.history.listMessages
      .mockResolvedValueOnce({
        items: [historyMessage('overlap-message', 'Late customer message')],
        nextCursor: 'older-messages',
      })
      .mockResolvedValueOnce({
        items: [
          {
            ...historyMessage('old-message', 'Previously covered'),
            created_time: new Date(
              messageAt.getTime() - 30 * 60_000,
            ).toISOString(),
          },
        ],
        nextCursor: 'unneeded-history',
      });

    await harness.processor.process('run-1');

    expect(harness.history.listMessages).toHaveBeenCalledTimes(2);
    expect([...harness.state.messages.keys()]).toEqual(['overlap-message']);
    expect(harness.state.run.status).toBe(PageSyncStatus.COMPLETED);
  });

  it('verifies full cutoff coverage independently of recent reconciliation', async () => {
    const harness = makeHarness({
      run: makeRun({ mode: PageSyncMode.FULL_HISTORY_VERIFICATION }),
      previousReconciliationAt: new Date(
        messageAt.getTime() + 24 * 60 * 60_000,
      ),
    });
    harness.history.listConversations.mockResolvedValue({
      items: [graphConversation()],
      nextCursor: null,
    });
    harness.history.listMessages
      .mockResolvedValueOnce({
        items: [historyMessage('within-cutoff', 'In range')],
        nextCursor: 'older-messages',
      })
      .mockResolvedValueOnce({
        items: [
          {
            ...historyMessage('before-cutoff', 'Out of range'),
            created_time: '2025-12-31T23:59:59.000Z',
          },
        ],
        nextCursor: 'unneeded-history',
      });

    await harness.processor.process('run-1');

    expect(harness.history.listMessages).toHaveBeenCalledTimes(2);
    expect([...harness.state.messages.keys()]).toEqual(['within-cutoff']);
    expect(harness.state.pageConversationSync).toMatchObject({
      historyComplete: true,
    });
    expect(harness.state.run.status).toBe(PageSyncStatus.COMPLETED);
  });

  it('resumes a saved message cursor and skips history already stored', async () => {
    const duplicate = historyMessage(
      'message-already-stored',
      'Already stored',
    );
    const added = historyMessage('message-after-cursor', 'New history');
    const harness = makeHarness({
      run: checkpointedRun(),
      storedMessages: [duplicate],
    });
    harness.history.listConversations.mockResolvedValue({
      items: [graphConversation()],
      nextCursor: null,
    });
    harness.history.listMessages.mockResolvedValue({
      items: [duplicate, added],
      nextCursor: null,
    });

    await harness.processor.process('run-1');

    expect(harness.history.listConversations).toHaveBeenCalledWith(
      expect.objectContaining({
        after: checkpointConversationCursor,
      }),
    );
    expect(harness.history.listMessages).toHaveBeenCalledWith(
      expect.objectContaining({ after: checkpointMessageCursor }),
    );
    expect([...harness.state.messages.keys()]).toEqual([
      'message-already-stored',
      'message-after-cursor',
    ]);
    expect(harness.state.run).toMatchObject({
      status: PageSyncStatus.COMPLETED,
      conversationCursor: null,
      currentMetaConversationId: null,
      messagesCursor: null,
    });
  });

  it('keeps its checkpoint through a rate-limit cooldown and resumes successfully', async () => {
    const duplicate = historyMessage(
      'message-already-stored',
      'Already stored',
    );
    const added = historyMessage('message-after-cooldown', 'New history');
    const harness = makeHarness({
      run: checkpointedRun(),
      storedMessages: [duplicate],
    });
    harness.history.listConversations.mockResolvedValue({
      items: [graphConversation()],
      nextCursor: null,
    });
    harness.history.listMessages
      .mockRejectedValueOnce(
        new MetaPageHistoryError({
          failureKind: 'http',
          httpStatus: 429,
          isRateLimited: true,
          isTransient: true,
          retryAfterMs: 5_000,
        }),
      )
      .mockResolvedValueOnce({
        items: [duplicate, added],
        nextCursor: null,
      });

    await harness.processor.process('run-1');

    expect(harness.state.run).toMatchObject({
      status: PageSyncStatus.COOLDOWN,
      attempts: 1,
      lastErrorCode: 'META_HISTORY_RATE_LIMITED',
      conversationCursor: checkpointConversationCursor,
      currentMetaConversationId: metaConversationId,
      messagesCursor: checkpointMessageCursor,
    });
    expect(harness.queue.add).toHaveBeenCalledWith(
      'facebook-page-history.sync',
      { runId: 'run-1' },
      expect.objectContaining({ delay: 5_000, attempts: 1 }),
    );

    await harness.processor.process('run-1');

    expect(
      harness.history.listMessages.mock.calls.map(([input]) => input.after),
    ).toEqual([checkpointMessageCursor, checkpointMessageCursor]);
    expect([...harness.state.messages.keys()]).toEqual([
      'message-already-stored',
      'message-after-cooldown',
    ]);
    expect(harness.state.run).toMatchObject({
      status: PageSyncStatus.COMPLETED,
      conversationCursor: null,
      currentMetaConversationId: null,
      messagesCursor: null,
    });
  });

  it('uses the current encrypted Page credential on the next history run after rotation', async () => {
    const config = {
      get: jest.fn((key: string) =>
        key === 'PAGE_CREDENTIAL_ENCRYPTION_KEY'
          ? 'synthetic-page-credential-encryption-key-32chars'
          : undefined,
      ),
    } as unknown as ConfigService;
    const cipher = new PageCredentialCipher(config);
    const harness = makeHarness({
      credential: cipher.seal('synthetic-old-page-token'),
      credentialProviderFactory: (prisma) =>
        new PrismaFacebookPageCredentialProvider(prisma, cipher, config),
    });
    harness.history.listConversations.mockResolvedValue({
      items: [],
      nextCursor: null,
    });

    await harness.processor.process('run-1');

    harness.state.credential = cipher.seal('synthetic-rotated-page-token');
    harness.setRun(makeRun({ id: 'run-2' }));
    await harness.processor.process('run-2');

    expect(
      harness.history.listConversations.mock.calls.map(
        ([input]) => input.accessToken,
      ),
    ).toEqual(['synthetic-old-page-token', 'synthetic-rotated-page-token']);
    expect(harness.prisma.facebookPage.findUnique).toHaveBeenCalledTimes(2);
  });
});

type GraphMessage = Record<string, unknown>;

type RunRecord = {
  id: string;
  pageId: string;
  mode: PageSyncMode;
  status: PageSyncStatus;
  attempts: number;
  conversationCursor: string | null;
  currentMetaConversationId: string | null;
  messagesCursor: string | null;
  cutoffAtSnapshot: Date | null;
  hasMore: boolean;
  pagesScanned: number;
  conversationsScanned: number;
  conversationsImported: number;
  messagesImported: number;
  messagesSkipped: number;
  lastErrorCode: string | null;
  completedAt: Date | null;
  updatedAt: Date;
};

type PageRecord = {
  id: string;
  metaPageId: string;
  isActive: boolean;
  cutoffAt: Date;
  liveCutoverAt: Date | null;
  backfillPending: boolean;
  lastSyncAt: Date | null;
};

type ConversationRecord = {
  id: string;
  pageId: string;
  contactId: string;
  metaConversationId: string | null;
  status: string;
  assignedAgentId: string | null;
  resolvedAt: Date | null;
  openedAt: Date;
};

function makeHarness(input: {
  run?: RunRecord;
  previousReconciliationAt?: Date;
  storedMessages?: GraphMessage[];
  credential?: {
    secretRef: string;
    encryptedToken: string;
    nonce: string;
    authTag: string;
  };
  credentialProviderFactory?: (
    prisma: PrismaService,
  ) => FacebookPageCredentialProvider;
}) {
  const page: PageRecord = {
    id: pageId,
    metaPageId,
    isActive: true,
    cutoffAt,
    liveCutoverAt: null,
    backfillPending: false,
    lastSyncAt: null,
  };
  const run = input.run ?? makeRun();
  const conversation: ConversationRecord = {
    id: conversationId,
    pageId,
    contactId,
    metaConversationId,
    status: 'RESOLVED',
    assignedAgentId: null,
    resolvedAt: messageAt,
    openedAt: new Date('2026-01-15T00:00:00.000Z'),
  };
  const contact = { id: contactId };
  const localConversations = [conversation];
  const messageOwners = new Map<string, ConversationRecord>();
  const messages = new Map<string, GraphMessage>();
  for (const message of input.storedMessages ?? []) {
    const id = message.id as string;
    messages.set(id, message);
  }
  const state: {
    page: PageRecord;
    run: RunRecord;
    conversation: ConversationRecord;
    contact: { id: string };
    messages: Map<string, GraphMessage>;
    credential: typeof input.credential;
    pageConversationSync: Record<string, unknown> | null;
  } = {
    page,
    run,
    conversation,
    contact,
    messages,
    credential: input.credential,
    pageConversationSync: null,
  };

  const updateRunMany = jest.fn(
    (query: {
      where: {
        id?: string;
        status?: PageSyncStatus | { in: PageSyncStatus[] };
        attempts?: number;
      };
      data: Record<string, unknown>;
    }) => {
      const { where } = query;
      if (where.id && where.id !== state.run.id) return { count: 0 };
      if (
        where.status &&
        (typeof where.status === 'string'
          ? state.run.status !== where.status
          : !where.status.in.includes(state.run.status))
      ) {
        return { count: 0 };
      }
      if (
        where.attempts !== undefined &&
        state.run.attempts !== where.attempts
      ) {
        return { count: 0 };
      }
      applyPatch(state.run, query.data);
      return { count: 1 };
    },
  );

  const transaction = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: pageId }]),
    $executeRaw: jest.fn().mockResolvedValue(1),
    facebookPage: {
      findUniqueOrThrow: jest.fn(() => state.page),
      update: jest.fn((query: { data: Record<string, unknown> }) => {
        applyPatch(state.page, query.data);
        return state.page;
      }),
    },
    pageSyncRun: {
      updateMany: updateRunMany,
      update: jest.fn(
        (query: { where: { id: string }; data: Record<string, unknown> }) => {
          if (query.where.id !== state.run.id)
            throw new Error('Unknown sync run');
          applyPatch(state.run, query.data);
          return state.run;
        },
      ),
    },
    contact: {
      upsert: jest.fn(() => contact),
    },
    conversation: {
      findUnique: jest.fn(() => conversation),
      findMany: jest.fn(() => localConversations),
      update: jest.fn((query: { data: Record<string, unknown> }) => {
        applyPatch(conversation, query.data);
        return conversation;
      }),
      create: jest.fn(() => conversation),
    },
    message: {
      findMany: jest.fn(
        (query: { where: { metaMessageId: { in: string[] } } }) =>
          query.where.metaMessageId.in.flatMap((id) => {
            const message = messages.get(id);
            if (!message) return [];
            return [
              {
                metaMessageId: id,
                conversation: messageOwners.get(id) ?? conversation,
              },
            ];
          }),
      ),
      createMany: jest.fn(
        (query: {
          data: Array<{ metaMessageId: string } & Record<string, unknown>>;
        }) => {
          let count = 0;
          for (const message of query.data) {
            if (messages.has(message.metaMessageId)) continue;
            messages.set(message.metaMessageId, message);
            count += 1;
          }
          return { count };
        },
      ),
    },
    pageConversationSync: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      findUnique: jest.fn(() => state.pageConversationSync),
      upsert: jest.fn(
        (query: {
          create: Record<string, unknown>;
          update: Record<string, unknown>;
        }) => {
          state.pageConversationSync = {
            ...(state.pageConversationSync ?? query.create),
            ...query.update,
          };
          return state.pageConversationSync;
        },
      ),
    },
  };

  const prismaMock = {
    $transaction: jest.fn((callback: (tx: typeof transaction) => unknown) =>
      Promise.resolve(callback(transaction)),
    ),
    pageSyncRun: {
      updateMany: updateRunMany,
      findFirst: jest.fn(() =>
        input.previousReconciliationAt
          ? { createdAt: input.previousReconciliationAt }
          : null,
      ),
      findUnique: jest.fn((query?: { select?: Record<string, boolean> }) =>
        query?.select
          ? { attempts: state.run.attempts }
          : {
              ...state.run,
              page: {
                id: page.id,
                metaPageId: page.metaPageId,
                isActive: page.isActive,
                cutoffAt: page.cutoffAt,
                liveCutoverAt: page.liveCutoverAt,
              },
            },
      ),
    },
    facebookPage: {
      findUnique: jest.fn(() => ({
        id: page.id,
        metaPageId: page.metaPageId,
        isActive: page.isActive,
        credential: state.credential,
      })),
    },
  };
  const prisma = prismaMock as unknown as PrismaService;
  const credentialProvider =
    input.credentialProviderFactory?.(prisma) ??
    ({
      getCredentials: jest.fn((requestedMetaPageId: string) =>
        Promise.resolve({
          metaPageId: requestedMetaPageId,
          accessToken: 'synthetic-page-token',
          graphApiVersion: 'v26.0',
        }),
      ),
    } satisfies FacebookPageCredentialProvider);
  const history = {
    listConversations: jest.fn<
      Promise<MetaPageHistoryPage>,
      [input: Parameters<MetaPageHistoryClient['listConversations']>[0]]
    >(),
    listMessages: jest.fn<
      Promise<MetaPageHistoryPage>,
      [input: Parameters<MetaPageHistoryClient['listMessages']>[0]]
    >(),
  };
  const queue = { add: jest.fn().mockResolvedValue(undefined) };
  const incomingMessages = { process: jest.fn().mockResolvedValue(undefined) };
  const processor = new PageHistorySyncProcessor(
    prisma,
    credentialProvider,
    history as unknown as MetaPageHistoryClient,
    incomingMessages as unknown as IncomingMessageProcessor,
    queue as unknown as Queue<{ runId: string }>,
  );

  return {
    processor,
    state,
    history,
    incomingMessages,
    localConversations,
    messageOwners,
    queue,
    prisma: prismaMock,
    setRun(next: RunRecord) {
      state.run = next;
    },
  };
}

function checkpointedRun(): RunRecord {
  return makeRun({
    conversationCursor: checkpointConversationCursor,
    currentMetaConversationId: metaConversationId,
    messagesCursor: checkpointMessageCursor,
    hasMore: true,
  });
}

function makeRun(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: 'run-1',
    pageId,
    mode: PageSyncMode.INITIAL_BACKFILL,
    status: PageSyncStatus.QUEUED,
    attempts: 0,
    conversationCursor: null,
    currentMetaConversationId: null,
    messagesCursor: null,
    cutoffAtSnapshot: cutoffAt,
    hasMore: true,
    pagesScanned: 0,
    conversationsScanned: 0,
    conversationsImported: 0,
    messagesImported: 0,
    messagesSkipped: 0,
    lastErrorCode: null,
    completedAt: null,
    updatedAt: new Date(),
    ...overrides,
  };
}

function graphConversation(): GraphMessage {
  return {
    id: metaConversationId,
    updated_time: messageAt.toISOString(),
    participants: {
      data: [
        { id: metaPageId, name: 'Synthetic Page' },
        { id: 'customer-1', name: 'Synthetic customer' },
      ],
    },
  };
}

function historyMessage(id: string, content: string): GraphMessage {
  return {
    id,
    created_time: messageAt.toISOString(),
    from: { id: 'customer-1' },
    to: { data: [{ id: metaPageId }] },
    message: content,
  };
}

function applyPatch(target: object, patch: Record<string, unknown>): void {
  const targetRecord = target as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    const increment =
      typeof value === 'object' && value !== null && 'increment' in value
        ? value.increment
        : undefined;
    if (typeof increment === 'number') {
      targetRecord[key] = Number(targetRecord[key] ?? 0) + increment;
    } else {
      targetRecord[key] = value;
    }
  }
}
