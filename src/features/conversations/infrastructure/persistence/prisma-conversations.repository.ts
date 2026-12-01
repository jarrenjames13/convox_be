import { Injectable } from '@nestjs/common';
import {
  ConversationStatus,
  Prisma,
  ReplyDeadlineState,
  UserRole,
} from '@prisma/client';
import { PrismaService } from '../../../../core/database/prisma.service';
import { insertRealtimeOutboxEvent } from '../../../../core/realtime/realtime-outbox.helper';
import {
  ConversationActor,
  ConversationFilters,
  ConversationView,
  ConversationsRepository,
  StatusChangeResult,
} from '../../application/conversations-repository.port';
import { canTransitionConversationStatus } from '../../domain/status-transition';

const listInclude = (userId: string) =>
  ({
    contact: {
      select: { id: true, displayName: true, profilePictureUrl: true },
    },
    page: { select: { id: true, name: true } },
    assignedAgent: { select: { id: true, fullName: true, role: true } },
    messages: {
      take: 1,
      orderBy: [{ sentAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        direction: true,
        messageType: true,
        content: true,
        sentAt: true,
      },
    },
    replyDeadlines: {
      take: 1,
      orderBy: { createdAt: 'desc' },
      select: {
        replyWaitStartedAt: true,
        replyDeadlineAt: true,
        replyTimeoutHours: true,
        state: true,
      },
    },
    readMarkers: {
      where: { userId },
      take: 1,
      select: { lastReadMessageAt: true },
    },
  }) satisfies Prisma.ConversationInclude;

const detailInclude = (userId: string) =>
  ({
    contact: {
      select: { id: true, displayName: true, profilePictureUrl: true },
    },
    page: { select: { id: true, name: true } },
    assignedAgent: { select: { id: true, fullName: true, role: true } },
    replyDeadlines: {
      take: 1,
      orderBy: { createdAt: 'desc' },
      select: {
        replyWaitStartedAt: true,
        replyDeadlineAt: true,
        replyTimeoutHours: true,
        state: true,
      },
    },
    readMarkers: {
      where: { userId },
      take: 1,
      select: { lastReadMessageAt: true },
    },
    assignments: {
      orderBy: { createdAt: 'desc' },
      take: 20,
      include: {
        fromAgent: { select: { id: true, fullName: true } },
        toAgent: { select: { id: true, fullName: true } },
        assignedBy: { select: { id: true, fullName: true } },
      },
    },
  }) satisfies Prisma.ConversationInclude;

@Injectable()
export class PrismaConversationsRepository implements ConversationsRepository {
  constructor(private readonly prisma: PrismaService) {}

  async list(actor: ConversationActor, filters: ConversationFilters) {
    const page = filters.page ?? 1;
    const limit = filters.limit ?? 50;
    const cutoffVisibility = await this.cutoffVisibilityWhere();
    const [unreadIds, needsReplyIds] = await Promise.all([
      filters.unreadOnly ? this.unreadConversationIds(actor.id) : null,
      filters.needsReplyOnly ? this.needsReplyConversationIds() : null,
    ]);
    const where: Prisma.ConversationWhereInput = {
      AND: [
        cutoffVisibility,
        {
          ...(actor.role === UserRole.AGENT
            ? {
                assignedAgentId: actor.id,
                page: {
                  isActive: true,
                  agents: {
                    some: { agentId: actor.id, isEnabled: true },
                  },
                },
              }
            : filters.assignedAgentId
              ? { assignedAgentId: filters.assignedAgentId }
              : {}),
          ...(filters.status ? { status: filters.status } : {}),
          ...(filters.pageIds?.length
            ? { pageId: { in: filters.pageIds } }
            : filters.pageId
              ? { pageId: filters.pageId }
              : {}),
          ...(unreadIds ? { id: { in: unreadIds } } : {}),
          ...(needsReplyIds ? { id: { in: needsReplyIds } } : {}),
          ...(filters.overdueOnly
            ? {
                replyDeadlines: {
                  some: {
                    state: {
                      in: [
                        ReplyDeadlineState.OVERDUE,
                        ReplyDeadlineState.HANDED_OFF,
                      ],
                    },
                  },
                },
              }
            : {}),
          ...(filters.search
            ? {
                contact: {
                  displayName: {
                    contains: filters.search,
                    mode: 'insensitive',
                  },
                },
              }
            : {}),
        },
      ],
    };
    const [rows, total] = await Promise.all([
      this.prisma.conversation.findMany({
        where,
        include: listInclude(actor.id),
        orderBy: [
          { lastMessageAt: { sort: 'desc', nulls: 'last' } },
          { createdAt: 'desc' },
        ],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.conversation.count({ where }),
    ]);
    const items = rows.map(projectConversation);
    return { items, total, page, limit };
  }

  async findById(
    id: string,
    actor: ConversationActor,
  ): Promise<ConversationView | null> {
    const cutoffVisibility = await this.cutoffVisibilityWhere();
    const row = await this.prisma.conversation.findFirst({
      where: {
        AND: [
          { id },
          cutoffVisibility,
          ...(actor.role === UserRole.AGENT
            ? [
                {
                  page: {
                    isActive: true,
                    agents: {
                      some: { agentId: actor.id, isEnabled: true },
                    },
                  },
                },
              ]
            : []),
        ],
      },
      include: detailInclude(actor.id),
    });
    return row ? projectConversation(row) : null;
  }

  changeStatus(input: {
    conversationId: string;
    status: ConversationStatus;
    actor: ConversationActor;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<StatusChangeResult> {
    return this.prisma.$transaction(async (transaction) => {
      const pageLocked = await transaction.$queryRaw<Array<{ id: string }>>`
        SELECT p.id FROM facebook_pages p
        JOIN conversations c ON c.page_id = p.id
        WHERE c.id = ${input.conversationId}::uuid AND p.is_active = TRUE
        FOR SHARE OF p
      `;
      if (!pageLocked.length) return { status: 'missing' };
      const locked = await transaction.$queryRaw<Array<{ id: string }>>`
        SELECT c.id FROM conversations c
        JOIN facebook_pages p ON p.id = c.page_id
        WHERE c.id = ${input.conversationId}::uuid
          AND p.is_active = TRUE
          AND (p.cutoff_at IS NULL OR EXISTS (
            SELECT 1 FROM messages m
            WHERE m.conversation_id = c.id AND m.sent_at >= p.cutoff_at
          ))
        FOR UPDATE OF c
      `;
      if (!locked.length) return { status: 'missing' };

      const current = await transaction.conversation.findUniqueOrThrow({
        where: { id: input.conversationId },
        select: { status: true, assignedAgentId: true, pageId: true },
      });
      if (input.actor.role === UserRole.AGENT) {
        const membership = await transaction.pageAgent.findUnique({
          where: {
            pageId_agentId: { pageId: current.pageId, agentId: input.actor.id },
          },
          select: { isEnabled: true },
        });
        if (
          current.assignedAgentId !== input.actor.id ||
          !membership?.isEnabled
        ) {
          return { status: 'not_assigned' };
        }
      }
      if (
        !canTransitionConversationStatus(
          current.status,
          input.status,
          input.actor.role,
        )
      ) {
        return { status: 'invalid_transition' };
      }

      if (current.status !== input.status) {
        const now = new Date();
        await transaction.conversation.update({
          where: { id: input.conversationId },
          data: {
            status: input.status,
            ...(input.status === ConversationStatus.RESOLVED
              ? { resolvedAt: now }
              : {}),
            ...(input.status === ConversationStatus.CLOSED
              ? { closedAt: now }
              : {}),
          },
        });
        if (
          input.status === ConversationStatus.RESOLVED ||
          input.status === ConversationStatus.CLOSED
        ) {
          await transaction.conversationReplyDeadline.updateMany({
            where: {
              conversationId: input.conversationId,
              state: {
                in: [
                  ReplyDeadlineState.ACTIVE,
                  ReplyDeadlineState.OVERDUE,
                  ReplyDeadlineState.HANDED_OFF,
                ],
              },
            },
            data: { state: ReplyDeadlineState.CANCELLED },
          });
          await transaction.auditLog.create({
            data: {
              actorUserId: input.actor.id,
              action:
                input.status === ConversationStatus.RESOLVED
                  ? 'conversation.resolved'
                  : 'conversation.closed',
              resourceType: 'conversation',
              resourceId: input.conversationId,
              ipAddress: input.ipAddress,
              userAgent: input.userAgent,
            },
          });
        }
        await insertRealtimeOutboxEvent(transaction, {
          eventName: 'conversation.status_changed',
          conversationId: input.conversationId,
          payload: {
            conversationId: input.conversationId,
            pageId: current.pageId,
            assignedAgentId: current.assignedAgentId,
            actorUserId: input.actor.id,
            status: input.status,
          },
        });
      }
      const conversation = await transaction.conversation.findUniqueOrThrow({
        where: { id: input.conversationId },
        include: detailInclude(input.actor.id),
      });
      return {
        status: 'updated',
        conversation: projectConversation(conversation),
      };
    });
  }

  private async cutoffVisibilityWhere(): Promise<Prisma.ConversationWhereInput> {
    const pages = await this.prisma.facebookPage.findMany({
      where: { isActive: true },
      select: { id: true, cutoffAt: true },
    });
    return {
      OR: pages.map(({ id, cutoffAt }) => ({
        pageId: id,
        ...(cutoffAt
          ? { messages: { some: { sentAt: { gte: cutoffAt } } } }
          : {}),
      })),
    };
  }

  private async unreadConversationIds(userId: string): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT c.id FROM conversations c
      LEFT JOIN conversation_read_markers rm
        ON rm.conversation_id = c.id AND rm.user_id = ${userId}::uuid
      WHERE c.last_inbound_at IS NOT NULL
        AND (rm.last_read_message_at IS NULL
          OR c.last_inbound_at > rm.last_read_message_at)
    `;
    return rows.map(({ id }) => id);
  }

  private async needsReplyConversationIds(): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM conversations
      WHERE last_inbound_at IS NOT NULL
        AND (last_human_reply_at IS NULL OR last_inbound_at > last_human_reply_at)
    `;
    return rows.map(({ id }) => id);
  }
}

function projectConversation<
  T extends {
    lastInboundAt: Date | null;
    lastHumanReplyAt: Date | null;
    replyDeadlines: Array<{
      replyWaitStartedAt: Date;
      replyDeadlineAt: Date;
      replyTimeoutHours: number;
      state: ReplyDeadlineState;
    }>;
    readMarkers: Array<{ lastReadMessageAt: Date | null }>;
  },
>(row: T) {
  const { replyDeadlines, readMarkers, ...conversation } = row;
  const deadline = replyDeadlines[0] ?? null;
  const lastReadAt = readMarkers[0]?.lastReadMessageAt ?? null;
  const needsReply = Boolean(
    conversation.lastInboundAt &&
    (!conversation.lastHumanReplyAt ||
      conversation.lastInboundAt > conversation.lastHumanReplyAt),
  );
  return {
    ...conversation,
    replyWaitStartedAt: deadline?.replyWaitStartedAt ?? null,
    replyDeadlineAt: deadline?.replyDeadlineAt ?? null,
    replyTimeoutHours: deadline?.replyTimeoutHours ?? null,
    replyDeadlineState: deadline?.state ?? null,
    isReplyOverdue:
      deadline?.state === ReplyDeadlineState.OVERDUE ||
      deadline?.state === ReplyDeadlineState.HANDED_OFF,
    needsReply,
    isUnread: Boolean(
      conversation.lastInboundAt &&
      (!lastReadAt || conversation.lastInboundAt > lastReadAt),
    ),
  };
}
