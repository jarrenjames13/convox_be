import { HttpStatus, Injectable } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { ApplicationException } from '../../../../core/common/application.exception';
import { PrismaService } from '../../../../core/database/prisma.service';
import type { MessagesRepository } from '../../application/messages-repository.port';

@Injectable()
export class PrismaMessagesRepository implements MessagesRepository {
  constructor(private readonly prisma: PrismaService) {}

  async listMessages(input: {
    conversationId: string;
    actor: { id: string; role: UserRole };
    before?: string;
    limit: number;
  }) {
    const conversation = await this.prisma.conversation.findFirst({
      where: {
        id: input.conversationId,
        page: { isActive: true },
        ...(input.actor.role === UserRole.AGENT
          ? {
              assignedAgentId: input.actor.id,
              page: {
                isActive: true,
                agents: {
                  some: {
                    agentId: input.actor.id,
                    isEnabled: true,
                  },
                },
              },
            }
          : {}),
      },
      select: { page: { select: { cutoffAt: true } } },
    });
    if (!conversation) {
      throw new ApplicationException(
        'CONVERSATION_NOT_FOUND',
        'Conversation not found.',
        HttpStatus.NOT_FOUND,
      );
    }
    const cutoffAt = conversation.page.cutoffAt;
    let before: { sentAt: Date; id: string } | undefined;
    if (input.before) {
      const cursor = await this.prisma.message.findUnique({
        where: { id: input.before },
        select: { id: true, sentAt: true, conversationId: true },
      });
      if (
        !cursor ||
        cursor.conversationId !== input.conversationId ||
        (cutoffAt && cursor.sentAt < cutoffAt)
      ) {
        throw new ApplicationException(
          'INVALID_MESSAGE_CURSOR',
          'The message cursor is invalid for this conversation.',
          HttpStatus.BAD_REQUEST,
        );
      }
      before = cursor;
    }

    const where = {
      conversationId: input.conversationId,
      ...(cutoffAt ? { sentAt: { gte: cutoffAt } } : {}),
      ...(before
        ? {
            OR: [
              { sentAt: { lt: before.sentAt } },
              { sentAt: before.sentAt, id: { lt: before.id } },
            ],
          }
        : {}),
    };
    const rows = await this.prisma.message.findMany({
      where,
      take: input.limit + 1,
      orderBy: [{ sentAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        conversationId: true,
        direction: true,
        senderType: true,
        senderId: true,
        messageType: true,
        content: true,
        metadata: true,
        sentAt: true,
        deliveredAt: true,
        readAt: true,
        createdAt: true,
      },
    });
    const hasMore = rows.length > input.limit;
    const items = hasMore ? rows.slice(0, input.limit) : rows;
    return {
      items,
      nextCursor: hasMore ? (items[items.length - 1]?.id ?? null) : null,
    };
  }
}
