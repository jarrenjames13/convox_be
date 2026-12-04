import { classifyStoredEcho } from './echo-classification';
import { HttpStatus, Injectable } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { ApplicationException } from '../../../../core/common/application.exception';
import { PrismaService } from '../../../../core/database/prisma.service';
import { replyOrigin } from '../../domain/reply-origin';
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
        sender: { select: { fullName: true, username: true } },
        messageType: true,
        content: true,
        metadata: true,
        replyClassification: true,
        sentAt: true,
        deliveredAt: true,
        readAt: true,
        createdAt: true,
      },
    });
    const hasMore = rows.length > input.limit;
    const items = hasMore ? rows.slice(0, input.limit) : rows;
    const classified = await Promise.all(
      items.map(
        async ({ replyClassification, metadata, sender, ...message }) => {
          const origin = replyOrigin({ ...message, metadata });
          const stored =
            replyClassification &&
            typeof replyClassification === 'object' &&
            !Array.isArray(replyClassification)
              ? replyClassification
              : undefined;
          const classification =
            origin === 'unverified'
              ? stored?.classificationSource === 'agent' ||
                stored?.replyOrigin === 'automated'
                ? stored
                : await classifyStoredEcho(
                    this.prisma,
                    input.conversationId,
                    { ...message, metadata },
                    cutoffAt,
                  )
              : origin === 'system'
                ? undefined
                : stored;
          const { rawMetaEcho, ...safeMetadata } =
            metadata && typeof metadata === 'object' && !Array.isArray(metadata)
              ? metadata
              : {};
          const echo =
            rawMetaEcho &&
            typeof rawMetaEcho === 'object' &&
            !Array.isArray(rawMetaEcho)
              ? rawMetaEcho.message
              : null;
          const appId =
            echo && typeof echo === 'object' && !Array.isArray(echo)
              ? echo.app_id
              : null;
          return {
            ...message,
            ...(message.senderType === 'AGENT' && sender
              ? { senderName: sender.fullName?.trim() || sender.username }
              : {}),
            metadata: metadata === null ? null : safeMetadata,
            replyOrigin:
              classification?.replyOrigin ??
              (origin === 'unverified' ? 'unknown' : origin),
            replyClassification: classification,
            ...(input.actor.role !== UserRole.AGENT && rawMetaEcho
              ? {
                  echoDiagnostics: {
                    isEcho: true,
                    appId:
                      typeof appId === 'string' || typeof appId === 'number'
                        ? String(appId)
                        : null,
                  },
                }
              : {}),
          };
        },
      ),
    );
    const confirmerIds = [
      ...new Set(
        classified.flatMap(({ replyClassification }) => {
          const id =
            replyClassification && 'classifiedByAgentId' in replyClassification
              ? replyClassification.classifiedByAgentId
              : undefined;
          return typeof id === 'string' ? [id] : [];
        }),
      ),
    ];
    const confirmers = confirmerIds.length
      ? await this.prisma.user.findMany({
          where: { id: { in: confirmerIds } },
          select: { id: true, fullName: true, username: true },
        })
      : [];
    const names = new Map(
      confirmers.map(({ id, fullName, username }) => [
        id,
        fullName ?? username,
      ]),
    );
    return {
      items: classified.map((item) => {
        const classification = item.replyClassification;
        const id =
          classification && 'classifiedByAgentId' in classification
            ? classification.classifiedByAgentId
            : undefined;
        return typeof id === 'string' && names.has(id)
          ? {
              ...item,
              replyClassification: {
                ...classification,
                classifiedByName: names.get(id),
              },
            }
          : item;
      }),
      nextCursor: hasMore ? (items[items.length - 1]?.id ?? null) : null,
    };
  }
}
