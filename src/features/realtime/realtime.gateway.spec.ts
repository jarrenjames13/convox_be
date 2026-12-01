import type { Namespace, Socket } from 'socket.io';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../../core/database/prisma.service';
import { RealtimeGateway } from './realtime.gateway';

describe('RealtimeGateway durable outbox relay', () => {
  it('persists and relays conversation events to currently authorized sockets', async () => {
    const { gateway, prisma, socketEmit } = makeHarness();

    await gateway.publishConversationAssigned({
      conversationId: 'conversation-1',
      pageId: 'page-1',
      assignedAgentId: 'agent-1',
      actorUserId: 'manager-1',
    });

    expect(prisma.outboxCreate).toHaveBeenCalledWith({
      data: {
        eventName: 'conversation.assigned',
        conversationId: 'conversation-1',
        payload: {
          conversationId: 'conversation-1',
          pageId: 'page-1',
          assignedAgentId: 'agent-1',
          actorUserId: 'manager-1',
        },
      },
    });
    const event = socketEmit.mock.calls[0]?.[1];
    expect(event).toMatchObject({
      event: 'conversation.assigned',
      conversationId: 'conversation-1',
      assignedAgentId: 'agent-1',
    });
  });

  it('stores only the message ID in outbox and hydrates text from the message row', async () => {
    const { gateway, prisma, socketEmit } = makeHarness();

    await gateway.publishMessageReceived({
      conversationId: 'conversation-1',
      pageId: 'page-1',
      assignedAgentId: 'agent-1',
      message: {
        id: 'message-1',
        direction: 'INBOUND',
        senderType: 'CUSTOMER',
        content: 'private customer text',
        messageType: 'TEXT',
        sentAt: new Date('2026-11-27T00:00:00.000Z'),
      },
    });

    const saved = prisma.outboxCreate.mock.calls[0]?.[0] as {
      data: { payload: Record<string, unknown> };
    };
    expect(saved.data.payload).toEqual({
      conversationId: 'conversation-1',
      pageId: 'page-1',
      assignedAgentId: 'agent-1',
      messageId: 'message-1',
    });
    expect(JSON.stringify(saved.data.payload)).not.toContain(
      'private customer text',
    );
    expect(prisma.message.findUnique).toHaveBeenCalledWith({
      where: { id: 'message-1' },
      select: {
        id: true,
        conversationId: true,
        direction: true,
        senderType: true,
        content: true,
        messageType: true,
        sentAt: true,
      },
    });
    const event = socketEmit.mock.calls[0]?.[1];
    expect(event).toMatchObject({
      event: 'message.received',
      message: { content: 'private customer text' },
    });
  });

  it('keeps the cursor on a failed emit and retries the same row', async () => {
    const { gateway, prisma, socketEmit } = makeHarness();
    socketEmit
      .mockImplementationOnce(() => {
        throw new Error('socket temporarily failed');
      })
      .mockImplementation(() => undefined);

    await gateway.publishConversationAssigned({
      conversationId: 'conversation-1',
      pageId: 'page-1',
      assignedAgentId: 'agent-1',
    });
    expect(readCursor(gateway)).toBe(0n);

    await pollAgain(gateway);

    expect(prisma.outboxFindMany).toHaveBeenCalledTimes(2);
    expect(prisma.outboxFindMany.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({ where: { id: { gt: 0n } } }),
    );
    expect(readCursor(gateway)).toBe(1n);
    expect(socketEmit).toHaveBeenCalledTimes(2);
  });

  it('evicts and notifies a reassigned-away owner even after membership loss', async () => {
    const { gateway, socketEmit, serverIn, leaveRoom } = makeHarness({
      socketUserId: 'agent-old',
      socketRole: 'AGENT',
      currentOwnerId: 'agent-new',
      pageMemberIds: ['agent-new'],
    });

    await gateway.publishConversationReassigned({
      conversationId: 'conversation-1',
      pageId: 'page-1',
      assignedAgentId: 'agent-new',
      previousAgentId: 'agent-old',
    });

    expect(serverIn).toHaveBeenCalledWith('user:agent-old');
    expect(leaveRoom).toHaveBeenCalledWith('conversation:conversation-1');
    const event = socketEmit.mock.calls[0]?.[1];
    expect(event).toMatchObject({
      event: 'conversation.reassigned',
      previousAgentId: 'agent-old',
      assignedAgentId: 'agent-new',
    });
  });

  it('rechecks current ownership before delivering a message event', async () => {
    const { gateway, socketEmit } = makeHarness({
      currentOwnerId: 'agent-new',
      pageMemberIds: ['agent-1', 'agent-new'],
    });

    await gateway.publishMessageReceived({
      conversationId: 'conversation-1',
      pageId: 'page-1',
      assignedAgentId: 'agent-1',
      message: {
        id: 'message-1',
        direction: 'INBOUND',
        senderType: 'CUSTOMER',
        content: 'private customer text',
        messageType: 'TEXT',
        sentAt: new Date('2026-11-27T00:00:00.000Z'),
      },
    });

    expect(socketEmit).not.toHaveBeenCalled();
  });

  it('disconnects an inactive socket before delivering an event', async () => {
    const { gateway, socketEmit, socketDisconnect } = makeHarness({
      userIsActive: false,
    });

    await gateway.publishConversationAssigned({
      conversationId: 'conversation-1',
      pageId: 'page-1',
      assignedAgentId: 'agent-1',
    });

    expect(socketDisconnect).toHaveBeenCalledWith(true);
    expect(socketEmit).not.toHaveBeenCalled();
  });

  it('prunes rows older than the retention window', async () => {
    const { gateway, prisma } = makeHarness();

    await pruneOldOutboxRows(gateway);

    const query = prisma.outboxDelete.mock.calls[0]?.[0];
    expect(query).toBeDefined();
    if (!query) throw new Error('Expected the outbox cleanup query');
    expect(query.where.createdAt.lt.getTime()).toBeGreaterThanOrEqual(
      Date.now() - 7 * 24 * 60 * 60 * 1000 - 100,
    );
    expect(query.where.createdAt.lt.getTime()).toBeLessThanOrEqual(
      Date.now() - 7 * 24 * 60 * 60 * 1000 + 100,
    );
  });
});

function readCursor(gateway: RealtimeGateway): bigint {
  return (gateway as unknown as { outboxCursor: bigint }).outboxCursor;
}

function pollAgain(gateway: RealtimeGateway): Promise<void> {
  return (
    gateway as unknown as { pollOutbox: () => Promise<void> }
  ).pollOutbox();
}

function pruneOldOutboxRows(gateway: RealtimeGateway): Promise<void> {
  return (
    gateway as unknown as { pruneOldOutboxRowsSafely: () => Promise<void> }
  ).pruneOldOutboxRowsSafely();
}

function makeHarness(
  input: {
    socketUserId?: string;
    socketRole?: 'AGENT' | 'ADMIN';
    currentOwnerId?: string;
    pageMemberIds?: string[];
    userIsActive?: boolean;
  } = {},
) {
  let nextId = 1n;
  const rows: Array<{
    id: bigint;
    eventName: string;
    conversationId: string | null;
    payload: Record<string, unknown>;
  }> = [];
  const socketDisconnect = jest.fn();
  const socketEmit = jest
    .fn<void, [string, Record<string, unknown>]>()
    .mockName('socketEmit');
  const socket = {
    data: {
      user: { id: input.socketUserId ?? 'agent-1' },
      expiresAt: Date.now() + 60_000,
      sessionVersion: 1,
    },
    disconnect: socketDisconnect,
    emit: socketEmit,
  };
  const leaveRoom = jest.fn();
  const serverIn = jest.fn(() => ({ socketsLeave: leaveRoom }));
  const server = {
    sockets: { values: () => [socket] },
    use: jest.fn(),
    in: serverIn,
  };
  const user = {
    id: input.socketUserId ?? 'agent-1',
    username: 'synthetic-agent',
    email: null,
    firstName: 'Synthetic',
    lastName: 'Agent',
    fullName: 'Synthetic Agent',
    preferredName: null,
    role: input.socketRole ?? 'AGENT',
    isActive: input.userIsActive ?? true,
    mustChangePassword: false,
    sessionVersion: 1,
  };
  const outboxCreate = jest.fn(
    ({ data }: { data: Record<string, unknown> }) => {
      rows.push({
        id: nextId++,
        eventName: String(data.eventName),
        conversationId: (data.conversationId as string | null) ?? null,
        payload: data.payload as Record<string, unknown>,
      });
      return { id: rows[rows.length - 1]?.id };
    },
  );
  const outboxFindMany = jest.fn(
    (query: { where: { id: { gt: bigint } }; take: number }) =>
      rows
        .filter((row) => row.id > query.where.id.gt)
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .slice(0, query.take),
  );
  const outboxDelete = jest
    .fn<Promise<{ count: number }>, [{ where: { createdAt: { lt: Date } } }]>()
    .mockResolvedValue({ count: 0 });
  const transaction = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    realtimeEventOutbox: { create: outboxCreate },
  };
  const prismaMock = {
    $transaction: jest.fn((callback: (tx: unknown) => unknown) =>
      callback(transaction),
    ),
    user: { findUnique: jest.fn().mockResolvedValue(user) },
    conversation: {
      findUnique: jest.fn().mockResolvedValue({
        assignedAgentId: input.currentOwnerId ?? 'agent-1',
        pageId: 'page-1',
        page: {
          isActive: true,
          cutoffAt: null,
          agents: (
            input.pageMemberIds ?? [input.socketUserId ?? 'agent-1']
          ).map((agentId) => ({ agentId })),
        },
      }),
    },
    message: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'message-1',
        conversationId: 'conversation-1',
        direction: 'INBOUND',
        senderType: 'CUSTOMER',
        content: 'private customer text',
        messageType: 'TEXT',
        sentAt: new Date('2026-11-27T00:00:00.000Z'),
      }),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    realtimeEventOutbox: {
      findMany: outboxFindMany,
      deleteMany: outboxDelete,
    },
    agentProfile: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  };
  const gateway = new RealtimeGateway(
    {} as JwtService,
    prismaMock as unknown as PrismaService,
  );
  Object.defineProperty(gateway, 'server', { value: server, writable: true });

  return {
    gateway,
    prisma: {
      outboxCreate,
      outboxFindMany,
      outboxDelete,
      message: prismaMock.message,
    },
    socket: socket as unknown as Socket & { emit: jest.Mock },
    server: server as unknown as Namespace & {
      in: jest.Mock;
    },
    leaveRoom,
    serverIn,
    socketEmit,
    socketDisconnect,
  };
}
