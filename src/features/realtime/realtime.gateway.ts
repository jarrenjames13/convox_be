import {
  ConnectedSocket,
  MessageBody,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Logger, OnModuleDestroy } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { Namespace, Socket } from 'socket.io';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../core/database/prisma.service';
import type { AuthenticatedUser } from '../../core/security/current-user.decorator';
import { Permission, ROLE_PERMISSIONS } from '../../core/security/permissions';
import type {
  ConversationRealtimeEvent,
  MessageRealtimeEvent,
  RealtimePublisher,
  AgentPresenceRealtimeEvent,
} from '../../core/realtime/realtime-publisher.port';
import { insertRealtimeOutboxEvent } from '../../core/realtime/realtime-outbox.helper';
import type { RealtimeOutboxEventName } from '../../core/realtime/realtime-outbox.helper';

type AuthenticatedSocket = Omit<Socket, 'data'> & {
  data: {
    user?: AuthenticatedUser;
    expiresAt?: number;
    sessionVersion?: number;
  };
};

type EnginePacketConnection = {
  on(event: 'packet', listener: (packet: { type?: string }) => void): void;
};

const REALTIME_OUTBOX_BATCH_SIZE = 100;
const REALTIME_OUTBOX_POLL_INTERVAL_MS = 250;
const REALTIME_OUTBOX_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

@WebSocketGateway({
  namespace: '/realtime',
  cors: {
    origin: (
      origin: string | undefined,
      callback: (error: Error | null, allow?: boolean) => void,
    ) => {
      const allowed = (
        process.env.CORS_ORIGINS ??
        'http://localhost:3000,http://localhost:5173,http://127.0.0.1:5173'
      )
        .split(',')
        .map((value) => value.trim());
      callback(null, !origin || allowed.includes(origin));
    },
    credentials: true,
  },
})
export class RealtimeGateway
  implements OnGatewayInit, OnModuleDestroy, RealtimePublisher
{
  @WebSocketServer()
  private server!: Namespace;

  private readonly logger = new Logger(RealtimeGateway.name);
  private outboxCursor = 0n;
  private outboxPollTimer?: NodeJS.Timeout;
  private pruneTimer?: NodeJS.Timeout;
  private outboxPollPromise?: Promise<void>;

  constructor(
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
  ) {}

  afterInit(server: Namespace): void {
    this.server = server;
    server.use((socket, next) => {
      void this.authenticate(socket as AuthenticatedSocket).then(
        () => next(),
        () => next(new Error('UNAUTHORIZED')),
      );
    });
    this.startOutboxPolling();
  }

  onModuleDestroy(): void {
    if (this.outboxPollTimer) clearInterval(this.outboxPollTimer);
    if (this.pruneTimer) clearInterval(this.pruneTimer);
  }

  private async authenticate(socket: AuthenticatedSocket): Promise<void> {
    const auth: unknown = socket.handshake.auth;
    const authToken =
      typeof auth === 'object' && auth !== null && 'token' in auth
        ? auth.token
        : undefined;
    const token =
      typeof authToken === 'string'
        ? authToken
        : socket.handshake.headers.authorization?.replace(/^Bearer\s+/i, '');
    if (!token) throw new Error('UNAUTHORIZED');
    const payload = await this.jwt.verifyAsync<{
      sub?: string;
      exp?: number;
      sv?: number;
    }>(token);
    if (
      typeof payload.sub !== 'string' ||
      typeof payload.exp !== 'number' ||
      typeof payload.sv !== 'number'
    )
      throw new Error('UNAUTHORIZED');
    const record = await this.loadUser(payload.sub);
    if (
      !record?.isActive ||
      record.mustChangePassword ||
      record.sessionVersion !== payload.sv
    )
      throw new Error('UNAUTHORIZED');
    const user: AuthenticatedUser = {
      id: record.id,
      username: record.username,
      email: record.email,
      firstName: record.firstName,
      lastName: record.lastName,
      fullName: record.fullName,
      preferredName: record.preferredName,
      role: record.role,
      isActive: record.isActive,
      mustChangePassword: record.mustChangePassword,
    };
    socket.data.user = user;
    socket.data.expiresAt = payload.exp * 1000;
    socket.data.sessionVersion = payload.sv;
    await socket.join(`user:${user.id}`);
    if (user.role === 'AGENT') await socket.join(`agent:${user.id}`);
    if (ROLE_PERMISSIONS[user.role].has(Permission.ConversationsViewAll))
      await socket.join(`role:${user.role.toLowerCase()}`);
    if (user.role === 'AGENT') {
      await this.refreshAgentHeartbeat(user.id);
      let lastRefreshAt = Date.now();
      (socket.conn as unknown as EnginePacketConnection).on(
        'packet',
        (packet) => {
          const now = Date.now();
          if (packet.type === 'ping' && now - lastRefreshAt >= 30_000) {
            lastRefreshAt = now;
            void this.refreshAgentHeartbeat(user.id);
          }
        },
      );
    }
  }

  private loadUser(id: string) {
    return this.prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        username: true,
        email: true,
        firstName: true,
        lastName: true,
        fullName: true,
        preferredName: true,
        role: true,
        isActive: true,
        mustChangePassword: true,
        sessionVersion: true,
      },
    });
  }

  private async currentUser(
    socket: AuthenticatedSocket,
  ): Promise<AuthenticatedUser | null> {
    if (
      !socket.data.user ||
      !socket.data.expiresAt ||
      socket.data.expiresAt <= Date.now()
    ) {
      socket.disconnect(true);
      return null;
    }
    const record = await this.loadUser(socket.data.user.id);
    if (
      !record?.isActive ||
      record.mustChangePassword ||
      record.sessionVersion !== socket.data.sessionVersion
    ) {
      socket.disconnect(true);
      return null;
    }
    return {
      id: record.id,
      username: record.username,
      email: record.email,
      firstName: record.firstName,
      lastName: record.lastName,
      fullName: record.fullName,
      preferredName: record.preferredName,
      role: record.role,
      isActive: record.isActive,
      mustChangePassword: record.mustChangePassword,
    };
  }

  @SubscribeMessage('conversation.join')
  async joinConversation(
    @ConnectedSocket() socket: AuthenticatedSocket,
    @MessageBody() body: { conversationId?: string },
  ) {
    const user = await this.currentUser(socket);
    const conversationId = body?.conversationId;
    if (!user || typeof conversationId !== 'string' || !isUuid(conversationId))
      return { error: { code: 'FORBIDDEN' } };
    const conversation = await this.prisma.conversation.findFirst({
      where: {
        id: conversationId,
        page: {
          isActive: true,
          ...(user.role === 'AGENT'
            ? {
                agents: {
                  some: { agentId: user.id, isEnabled: true },
                },
              }
            : {}),
        },
      },
      select: {
        assignedAgentId: true,
        page: { select: { cutoffAt: true } },
      },
    });
    if (
      !conversation ||
      !(await this.isVisibleAfterCutoff(
        conversationId,
        conversation.page.cutoffAt,
      )) ||
      (!ROLE_PERMISSIONS[user.role].has(Permission.ConversationsViewAll) &&
        conversation.assignedAgentId !== user.id)
    ) {
      return { error: { code: 'FORBIDDEN' } };
    }
    await socket.join(`conversation:${conversationId}`);
    return { conversationId, joined: true };
  }

  @SubscribeMessage('conversation.leave')
  async leaveConversation(
    @ConnectedSocket() socket: AuthenticatedSocket,
    @MessageBody() body: { conversationId?: string },
  ) {
    if (typeof body?.conversationId === 'string' && isUuid(body.conversationId))
      await socket.leave(`conversation:${body.conversationId}`);
    return { left: true };
  }

  publishConversationCreated(event: ConversationRealtimeEvent): Promise<void> {
    return this.enqueueConversationEvent('conversation.created', event);
  }
  publishConversationAssigned(event: ConversationRealtimeEvent): Promise<void> {
    return this.enqueueConversationEvent('conversation.assigned', event);
  }
  publishConversationReassigned(
    event: ConversationRealtimeEvent,
  ): Promise<void> {
    return this.enqueueConversationEvent('conversation.reassigned', event);
  }
  publishConversationStatusChanged(
    event: ConversationRealtimeEvent,
  ): Promise<void> {
    return this.enqueueConversationEvent('conversation.status_changed', event);
  }
  publishMessageReceived(event: MessageRealtimeEvent): Promise<void> {
    return this.enqueueMessageEvent('message.received', event);
  }
  publishMessageSent(event: MessageRealtimeEvent): Promise<void> {
    return this.enqueueMessageEvent('message.sent', event);
  }

  publishAgentPresenceChanged(
    event: AgentPresenceRealtimeEvent,
  ): Promise<void> {
    return this.enqueueEvent({
      eventName: 'agent.presence_changed',
      conversationId: null,
      payload: event,
    });
  }

  async wakeOutboxRelay(): Promise<void> {
    await this.pollOutboxSafely();
  }

  private async enqueueConversationEvent(
    eventName: RealtimeOutboxEventName,
    event: ConversationRealtimeEvent,
  ): Promise<void> {
    await this.enqueueEvent({
      eventName,
      conversationId: event.conversationId,
      payload: event,
    });
  }

  private async enqueueMessageEvent(
    eventName: 'message.received' | 'message.sent',
    event: MessageRealtimeEvent,
  ): Promise<void> {
    // Message text stays in PostgreSQL's messages table. The outbox carries only
    // the ID needed by each relay instance to hydrate an authorized event.
    await this.enqueueEvent({
      eventName,
      conversationId: event.conversationId,
      payload: {
        conversationId: event.conversationId,
        pageId: event.pageId,
        assignedAgentId: event.assignedAgentId,
        previousAgentId: event.previousAgentId,
        actorUserId: event.actorUserId,
        messageId: event.message.id,
      },
    });
  }

  private async enqueueEvent(input: {
    eventName: RealtimeOutboxEventName;
    conversationId: string | null;
    payload: object;
  }): Promise<void> {
    await this.prisma.$transaction((transaction) =>
      insertRealtimeOutboxEvent(transaction, input),
    );
    await this.wakeOutboxRelay();
  }

  private startOutboxPolling(): void {
    if (this.outboxPollTimer) return;
    void this.pollOutboxSafely();
    this.outboxPollTimer = setInterval(() => {
      void this.pollOutboxSafely();
    }, REALTIME_OUTBOX_POLL_INTERVAL_MS);
    this.pruneTimer = setInterval(
      () => {
        void this.pruneOldOutboxRowsSafely();
      },
      60 * 60 * 1000,
    );
    this.outboxPollTimer.unref?.();
    this.pruneTimer.unref?.();
  }

  private async pollOutboxSafely(): Promise<void> {
    try {
      await this.pollOutbox();
    } catch {
      this.logger.warn(
        'Realtime event relay failed; it will retry from its last cursor.',
      );
    }
  }

  private pollOutbox(): Promise<void> {
    if (this.outboxPollPromise) return this.outboxPollPromise;
    this.outboxPollPromise = this.pollOutboxBatch().finally(() => {
      this.outboxPollPromise = undefined;
    });
    return this.outboxPollPromise;
  }

  private async pollOutboxBatch(): Promise<void> {
    if (!this.server) return;
    const rows = await this.prisma.realtimeEventOutbox.findMany({
      where: { id: { gt: this.outboxCursor } },
      orderBy: { id: 'asc' },
      take: REALTIME_OUTBOX_BATCH_SIZE,
    });
    for (const row of rows) {
      await this.deliverOutboxRow(row);
      this.outboxCursor = row.id;
    }
  }

  private async pruneOldOutboxRowsSafely(): Promise<void> {
    try {
      await this.prisma.realtimeEventOutbox.deleteMany({
        where: {
          createdAt: {
            lt: new Date(Date.now() - REALTIME_OUTBOX_RETENTION_MS),
          },
        },
      });
    } catch {
      this.logger.warn('Realtime outbox pruning failed; it will retry later.');
    }
  }

  private async deliverOutboxRow(row: {
    id: bigint;
    eventName: string;
    conversationId: string | null;
    payload: Prisma.JsonValue;
  }): Promise<void> {
    const payload = asRecord(row.payload);
    if (!payload) return;
    if (row.eventName === 'agent.presence_changed') {
      await this.deliverAgentPresence(payload);
      return;
    }
    await this.deliverConversationEvent(
      row.eventName,
      row.conversationId,
      payload,
    );
  }

  private async deliverAgentPresence(
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!this.server) return;
    const agentId = stringField(payload, 'agentId');
    if (!agentId) return;
    for (const socket of this.server.sockets.values()) {
      const user = await this.currentUser(socket as AuthenticatedSocket);
      if (
        user &&
        (user.id === agentId ||
          ROLE_PERMISSIONS[user.role].has(Permission.AgentsManage))
      ) {
        socket.emit('agent.presence_changed', {
          event: 'agent.presence_changed',
          agentId,
          presenceStatus: stringField(payload, 'presenceStatus'),
          acceptingConversations: payload.acceptingConversations === true,
        });
      }
    }
  }

  private async deliverConversationEvent(
    name: string,
    outboxConversationId: string | null,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!this.server) return;
    const conversationId =
      outboxConversationId ?? stringField(payload, 'conversationId');
    if (!conversationId) return;
    const previousAgentId = stringField(payload, 'previousAgentId');
    if (name === 'conversation.reassigned' && previousAgentId) {
      this.server
        .in(`user:${previousAgentId}`)
        .socketsLeave(`conversation:${conversationId}`);
    }
    const conversation = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      select: {
        assignedAgentId: true,
        pageId: true,
        page: {
          select: {
            isActive: true,
            cutoffAt: true,
            agents: { where: { isEnabled: true }, select: { agentId: true } },
          },
        },
      },
    });
    if (
      !conversation?.page.isActive ||
      !(await this.isVisibleAfterCutoff(
        conversationId,
        conversation.page.cutoffAt,
      ))
    ) {
      return;
    }

    let message: MessageRealtimeEvent['message'] | undefined;
    if (name === 'message.received' || name === 'message.sent') {
      const messageId = stringField(payload, 'messageId');
      if (!messageId) return;
      const storedMessage = await this.prisma.message.findUnique({
        where: { id: messageId },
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
      if (!storedMessage || storedMessage.conversationId !== conversationId)
        return;
      message = {
        id: storedMessage.id,
        direction: storedMessage.direction,
        senderType: storedMessage.senderType,
        content: storedMessage.content,
        messageType: storedMessage.messageType,
        sentAt: storedMessage.sentAt,
      };
    }

    for (const socket of this.server.sockets.values()) {
      const user = await this.currentUser(socket as AuthenticatedSocket);
      if (!user) continue;
      const isPageMember = conversation.page.agents.some(
        ({ agentId }) => agentId === user.id,
      );
      const isCurrentOwner =
        conversation.assignedAgentId === user.id && isPageMember;
      const isPreviousOwner =
        name === 'conversation.reassigned' && previousAgentId === user.id;
      const authorized =
        ROLE_PERMISSIONS[user.role].has(Permission.ConversationsViewAll) ||
        isCurrentOwner ||
        (isPreviousOwner && user.role === 'AGENT');
      if (!authorized) continue;

      const event = {
        event: name,
        ...withoutMessageId(payload),
        conversationId,
        pageId: stringField(payload, 'pageId') ?? conversation.pageId,
        ...(message ? { message } : {}),
      };
      socket.emit(name, event);
    }
  }

  private async refreshAgentHeartbeat(agentId: string): Promise<void> {
    await this.prisma.agentProfile.updateMany({
      where: { userId: agentId, presenceStatus: 'ONLINE' },
      data: { lastSeenAt: new Date() },
    });
  }

  private async isVisibleAfterCutoff(
    conversationId: string,
    cutoffAt: Date | null,
  ): Promise<boolean> {
    if (!cutoffAt) return true;
    const message = await this.prisma.message.findFirst({
      where: { conversationId, sentAt: { gte: cutoffAt } },
      select: { id: true },
    });
    return Boolean(message);
  }
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  );
}

function asRecord(value: Prisma.JsonValue): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value
    : null;
}

function stringField(
  value: Record<string, unknown>,
  field: string,
): string | undefined {
  const fieldValue = value[field];
  return typeof fieldValue === 'string' ? fieldValue : undefined;
}

function withoutMessageId(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const event = { ...payload };
  delete event.messageId;
  return event;
}
