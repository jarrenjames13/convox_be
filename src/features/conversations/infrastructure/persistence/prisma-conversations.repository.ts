import { ECHO_TIMING } from '../../../messages/domain/classify-echo-message';
import { ApplicationException } from '../../../../core/common/application.exception';
import { replyOrigin } from '../../../messages/domain/reply-origin';
import {
  classifyStoredEcho,
  classifyEchoPreviews,
} from '../../../messages/infrastructure/persistence/echo-classification';
import { PrismaAssignmentRepository } from '../../../assignments/infrastructure/persistence/prisma-assignment.repository';

import type { ConversationOutcome } from '../../domain/status-transition';
import { HttpStatus, Injectable } from '@nestjs/common';
import {
  ConversationStatus,
  MessageType,
  MessageDirection,
  MessageSenderType,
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
        senderType: true,
        replyClassification: true,
        messageType: true,
        content: true,
        metadata: true,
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
  constructor(
    private readonly prisma: PrismaService,
    private readonly assignments: PrismaAssignmentRepository,
  ) {}

  async list(actor: ConversationActor, filters: ConversationFilters) {
    const page = filters.page ?? 1;
    const limit = filters.limit ?? 50;
    const cutoffVisibility = await this.cutoffVisibilityWhere();
    const [unreadIds, needsReplyIds, reviewRows] = await Promise.all([
      filters.unreadOnly || page === 1
        ? this.unreadConversationIds(actor.id)
        : null,
      filters.needsReplyOnly || page === 1
        ? this.needsReplyConversationIds()
        : null,
      filters.unverifiedPageRepliesOnly || page === 1
        ? this.replyReviewRows()
        : null,
    ]);
    const sharedWhere: Prisma.ConversationWhereInput = {
      AND: [
        cutoffVisibility,
        ...(filters.unverifiedPageRepliesOnly && reviewRows
          ? [
              {
                id: {
                  in: reviewRows.map(({ conversationId }) => conversationId),
                },
              },
            ]
          : []),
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
    const unreadWhere = { id: { in: unreadIds ?? [] } };
    const needsReplyWhere = { id: { in: needsReplyIds ?? [] } };
    const overdueWhere = {
      replyDeadlines: {
        some: {
          state: {
            in: [ReplyDeadlineState.OVERDUE, ReplyDeadlineState.HANDED_OFF],
          },
        },
      },
    };
    const where: Prisma.ConversationWhereInput = {
      AND: [
        sharedWhere,
        ...(filters.unreadOnly ? [unreadWhere] : []),
        ...(filters.needsReplyOnly ? [needsReplyWhere] : []),
        ...(filters.overdueOnly ? [overdueWhere] : []),
      ],
    };
    const reviewPage =
      filters.unverifiedPageRepliesOnly && reviewRows
        ? await this.prisma.conversation
            .findMany({
              where,
              select: { id: true },
            })
            .then((matches) => {
              const matchingIds = new Set(matches.map(({ id }) => id));
              const ordered = reviewRows.filter(({ conversationId }) =>
                matchingIds.has(conversationId),
              );
              return {
                total: ordered.length,
                ids: ordered
                  .slice((page - 1) * limit, page * limit)
                  .map(({ conversationId }) => conversationId),
              };
            })
        : null;
    const tabCountsPromise =
      page === 1
        ? Promise.all([
            this.prisma.conversation.count({
              where: { AND: [sharedWhere, unreadWhere] },
            }),
            this.prisma.conversation.count({
              where: { AND: [sharedWhere, needsReplyWhere] },
            }),
            actor.role !== UserRole.AGENT
              ? this.prisma.conversation.count({
                  where: { AND: [sharedWhere, overdueWhere] },
                })
              : undefined,
          ]).then(([unread, needsReply, overdue]) => ({
            unread,
            needsReply,
            overdue,
          }))
        : undefined;

    const [results, total, unverifiedReplyTotal, tabCounts] = await Promise.all(
      [
        this.prisma.conversation.findMany({
          where: reviewPage
            ? { AND: [where, { id: { in: reviewPage.ids } }] }
            : where,
          include: listInclude(actor.id),
          orderBy: [
            { lastMessageAt: { sort: 'desc', nulls: 'last' } },
            { createdAt: 'desc' },
          ],
          ...(reviewPage ? {} : { skip: (page - 1) * limit, take: limit }),
        }),
        reviewPage?.total ?? this.prisma.conversation.count({ where }),
        reviewPage?.total ??
          (reviewRows
            ? this.prisma.conversation.count({
                where: {
                  AND: [
                    where,
                    {
                      id: {
                        in: reviewRows.map(
                          ({ conversationId }) => conversationId,
                        ),
                      },
                    },
                  ],
                },
              })
            : undefined),
        tabCountsPromise,
      ],
    );
    const rowById = new Map(results.map((row) => [row.id, row]));
    const rows = reviewPage
      ? reviewPage.ids.flatMap((id) => {
          const row = rowById.get(id);
          return row ? [row] : [];
        })
      : results;
    const reviews = new Map(
      (
        reviewRows ?? (await this.replyReviewRows(rows.map(({ id }) => id)))
      ).map((review) => [review.conversationId, review]),
    );
    const pagePreviewMessages = rows.flatMap(({ messages }) =>
      messages.filter(
        (message) =>
          message.senderType === MessageSenderType.PAGE &&
          message.direction === MessageDirection.OUTBOUND,
      ),
    );
    const automationPreviews = await classifyEchoPreviews(
      this.prisma,
      pagePreviewMessages,
    );
    const items = rows.map(({ messages, ...row }) => ({
      ...projectConversation(row),
      replyReviewMessageId: reviews.get(row.id)?.messageId,
      replyReviewVerdict: reviews.get(row.id)?.verdict,
      messages: messages.map(
        ({ id, direction, messageType, content, sentAt, metadata }) => ({
          id,
          direction,
          messageType,
          content,
          sentAt,
          ...(!content?.trim() && attachmentPreview(messageType, metadata)),
          ...(automationPreviews.has(id) && {
            replyOrigin: 'automated' as const,
          }),
        }),
      ),
    }));
    return { items, total, page, limit, unverifiedReplyTotal, tabCounts };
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

  async confirmHumanReply(input: {
    conversationId: string;
    messageId: string;
    decision?: 'human' | 'automated' | 'undo';
    bulk?: boolean;
    actor: ConversationActor;
  }): Promise<ConversationView> {
    return this.prisma.$transaction(async (transaction) => {
      const [page] = await transaction.$queryRaw<
        Array<{ id: string; cutoffAt: Date | null }>
      >`
        SELECT p.id, p.cutoff_at AS "cutoffAt" FROM facebook_pages p
        JOIN conversations c ON c.page_id = p.id
        WHERE c.id = ${input.conversationId}::uuid AND p.is_active = TRUE
        FOR SHARE OF p
      `;
      if (!page)
        throw new ApplicationException(
          'CONVERSATION_NOT_FOUND',
          'Conversation not found.',
          HttpStatus.NOT_FOUND,
        );
      await transaction.$queryRaw`SELECT id FROM conversations WHERE id = ${input.conversationId}::uuid FOR UPDATE`;
      const conversation = await transaction.conversation.findUniqueOrThrow({
        where: { id: input.conversationId },
        include: detailInclude(input.actor.id),
      });
      if (input.actor.role === UserRole.AGENT) {
        const membership = await transaction.pageAgent.findUnique({
          where: {
            pageId_agentId: { pageId: page.id, agentId: input.actor.id },
          },
          select: { isEnabled: true },
        });
        if (
          conversation.assignedAgentId !== input.actor.id ||
          !membership?.isEnabled
        ) {
          throw new ApplicationException(
            'CONVERSATION_NOT_ASSIGNED',
            'This conversation is not assigned to you.',
            HttpStatus.FORBIDDEN,
          );
        }
      }
      const message = await transaction.message.findFirst({
        where: {
          id: input.messageId,
          conversationId: input.conversationId,
          direction: MessageDirection.OUTBOUND,
          senderType: 'PAGE',
          ...(page.cutoffAt ? { sentAt: { gte: page.cutoffAt } } : {}),
        },
      });
      if (!message) {
        throw new ApplicationException(
          'CONVERSATION_NOT_FOUND',
          'External reply not found.',
          HttpStatus.NOT_FOUND,
        );
      }
      const previous = message.replyClassification;
      const previousDecision =
        previous &&
        typeof previous === 'object' &&
        !Array.isArray(previous) &&
        previous.classificationSource === 'agent'
          ? previous.replyOrigin
          : null;
      const decision = input.decision ?? 'human';
      if (
        previousDecision === decision ||
        (!input.decision && replyOrigin(message) === 'human')
      ) {
        return projectConversation(conversation);
      }
      const rule = await classifyStoredEcho(
        transaction,
        conversation.id,
        message,
        page.cutoffAt,
      );
      if (
        !rule ||
        conversation.status === ConversationStatus.RESOLVED ||
        conversation.status === ConversationStatus.CLOSED
      ) {
        throw new ApplicationException(
          'INVALID_CONVERSATION_STATUS_TRANSITION',
          'This is not a reviewable Page reply.',
          HttpStatus.CONFLICT,
        );
      }
      if (
        decision === 'human' &&
        !previousDecision &&
        (!input.decision || input.bulk) &&
        (rule.replyOrigin === 'automated' ||
          !conversation.lastInboundAt ||
          message.sentAt < conversation.lastInboundAt)
      ) {
        throw new ApplicationException(
          'INVALID_CONVERSATION_STATUS_TRANSITION',
          'This reply cannot be confirmed for the current customer turn.',
          HttpStatus.CONFLICT,
        );
      }

      let classification: Prisma.InputJsonValue | typeof Prisma.DbNull;
      if (decision === 'undo') {
        const latest = await transaction.auditLog.findFirst({
          where: {
            resourceType: 'message',
            resourceId: message.id,
            action: 'message.external_reply_classified',
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        });
        const snapshot = latest?.metadata;
        if (
          !previousDecision ||
          latest?.actorUserId !== input.actor.id ||
          Date.now() - latest.createdAt.getTime() > 60_000 ||
          !snapshot ||
          typeof snapshot !== 'object' ||
          Array.isArray(snapshot) ||
          snapshot.agentVerdict === 'undo'
        ) {
          throw new ApplicationException(
            'INVALID_CONVERSATION_STATUS_TRANSITION',
            'This decision is no longer available to undo.',
            HttpStatus.CONFLICT,
          );
        }
        classification = snapshot.previousClassification ?? Prisma.DbNull;
      } else {
        classification = {
          replyOrigin: decision,
          classificationSource: 'agent',
          classificationReasons: rule.classificationReasons,
          classifiedAt: new Date().toISOString(),
          classifiedByAgentId: input.actor.id,
        };
      }
      await transaction.message.update({
        where: { id: message.id },
        data: { replyClassification: classification },
      });
      const firstInbound = await transaction.message.findFirst({
        where: {
          conversationId: conversation.id,
          direction: MessageDirection.INBOUND,
          sentAt: { gte: conversation.openedAt },
        },
        orderBy: { sentAt: 'asc' },
        select: { sentAt: true },
      });
      const humanWindow = {
        conversationId: conversation.id,
        direction: MessageDirection.OUTBOUND,
        sentAt: { gte: firstInbound?.sentAt ?? conversation.openedAt },
        OR: [
          { senderType: 'AGENT' },
          { replyClassification: { path: ['replyOrigin'], equals: 'human' } },
        ],
      } satisfies Prisma.MessageWhereInput;
      const [first, last] = await Promise.all([
        transaction.message.findFirst({
          where: humanWindow,
          orderBy: { sentAt: 'asc' },
          select: { sentAt: true },
        }),
        transaction.message.findFirst({
          where: humanWindow,
          orderBy: { sentAt: 'desc' },
          select: { sentAt: true },
        }),
      ]);
      await transaction.conversation.update({
        where: { id: conversation.id },
        data: {
          lastHumanReplyAt: last?.sentAt ?? null,
          firstResponseAt: first?.sentAt ?? null,
        },
      });
      if (
        last &&
        conversation.lastInboundAt &&
        last.sentAt >= conversation.lastInboundAt
      ) {
        await transaction.conversationReplyDeadline.updateMany({
          where: {
            conversationId: conversation.id,
            replyWaitStartedAt: { lte: last.sentAt },
            state: {
              in: [
                ReplyDeadlineState.ACTIVE,
                ReplyDeadlineState.OVERDUE,
                ReplyDeadlineState.HANDED_OFF,
              ],
            },
          },
          data: {
            state: ReplyDeadlineState.COMPLETED,
            completedAt: last.sentAt,
          },
        });
      } else {
        await this.assignments.ensureReplyDeadlineInTransaction(transaction, {
          conversationId: conversation.id,
        });
      }
      await transaction.auditLog.create({
        data: {
          actorUserId: input.actor.id,
          action: 'message.external_reply_classified',
          resourceType: 'message',
          resourceId: message.id,
          metadata: {
            conversationId: conversation.id,
            pageId: page.id,
            previousClassification: previous ?? null,
            previousVerdict: previousDecision || rule.replyOrigin,
            agentVerdict: decision,
            ruleVerdict: rule.replyOrigin,
            classificationReasons: rule.classificationReasons,
            confidence: rule.confidence,
            features: rule.features,
          },
        },
      });
      await insertRealtimeOutboxEvent(transaction, {
        eventName: 'conversation.status_changed',
        conversationId: conversation.id,
        payload: {
          conversationId: conversation.id,
          pageId: page.id,
          assignedAgentId: conversation.assignedAgentId,
          status: conversation.status,
        },
      });
      return projectConversation(
        await transaction.conversation.findUniqueOrThrow({
          where: { id: conversation.id },
          include: detailInclude(input.actor.id),
        }),
      );
    });
  }

  changeStatus(input: {
    conversationId: string;
    status: ConversationStatus;
    outcome?: ConversationOutcome;
    actor: ConversationActor;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<StatusChangeResult> {
    return this.prisma.$transaction(async (transaction) => {
      const pageLocked = await transaction.$queryRaw<Array<{ id: string }>>`
        SELECT p.id FROM facebook_pages p
        JOIN conversations c ON c.page_id = p.id
        WHERE c.id = ${input.conversationId}::uuid AND p.is_active = TRUE
        ${
          input.status === ConversationStatus.UNASSIGNED
            ? Prisma.sql`FOR UPDATE OF p`
            : Prisma.sql`FOR SHARE OF p`
        }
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
        select: {
          status: true,
          assignedAgentId: true,
          pageId: true,
          contactId: true,
          lastInboundAt: true,
          lastHumanReplyAt: true,
        },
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

      const changed = current.status !== input.status;
      const reopened =
        changed && input.status === ConversationStatus.UNASSIGNED;
      if (
        reopened &&
        (await transaction.conversation.findFirst({
          where: {
            contactId: current.contactId,
            pageId: current.pageId,
            status: {
              notIn: [ConversationStatus.RESOLVED, ConversationStatus.CLOSED],
            },
          },
          select: { id: true },
        }))
      )
        return { status: 'active_conversation_exists' };
      if (
        changed &&
        input.status === ConversationStatus.RESOLVED &&
        needsCustomerReply(current) &&
        !input.outcome
      )
        return { status: 'outcome_required' };

      if (changed) {
        const now = new Date();
        await transaction.conversation.update({
          where: { id: input.conversationId },
          data: {
            status: input.status,
            ...(reopened
              ? {
                  assignedAgentId: null,
                  assignedAt: null,
                  assignmentVersion: { increment: 1 },
                  resolvedAt: null,
                  closedAt: null,
                  openedAt: now,
                }
              : {}),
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
        }
        if (
          reopened ||
          input.status === ConversationStatus.RESOLVED ||
          input.status === ConversationStatus.CLOSED
        ) {
          await transaction.auditLog.create({
            data: {
              actorUserId: input.actor.id,
              action: reopened
                ? 'conversation.reopened'
                : input.status === ConversationStatus.RESOLVED
                  ? 'conversation.resolved'
                  : 'conversation.closed',
              resourceType: 'conversation',
              resourceId: input.conversationId,
              metadata: reopened
                ? { previousStatus: current.status }
                : input.outcome && input.status === ConversationStatus.RESOLVED
                  ? { outcome: input.outcome }
                  : undefined,
              ipAddress: input.ipAddress,
              userAgent: input.userAgent,
            },
          });
        }
        await insertRealtimeOutboxEvent(transaction, {
          eventName:
            reopened && current.assignedAgentId
              ? 'conversation.reassigned'
              : 'conversation.status_changed',
          conversationId: input.conversationId,
          payload: {
            conversationId: input.conversationId,
            pageId: current.pageId,
            assignedAgentId: reopened ? null : current.assignedAgentId,
            previousAgentId: reopened ? current.assignedAgentId : undefined,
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
        reopened,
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

  private async replyReviewRows(ids?: string[]) {
    if (ids?.length === 0) return [];
    return this.prisma.$queryRaw<
      Array<{
        conversationId: string;
        messageId: string;
        verdict: 'likely_human' | 'unknown';
      }>
    >`
      SELECT c.id AS "conversationId", candidate.id AS "messageId", candidate.verdict
      FROM conversations c
      JOIN facebook_pages p ON p.id = c.page_id AND p.is_active
      JOIN LATERAL (
        SELECT m.id, m.sent_at, COALESCE(m.reply_classification->>'replyOrigin',
          CASE WHEN EXTRACT(EPOCH FROM (m.sent_at - c.last_inbound_at)) * 1000 > ${ECHO_TIMING.likelyHumanMs}
            AND COALESCE(m.content, '') !~* '^[[:space:]]*(hi|hello)[[:space:]]+,'
          THEN 'likely_human' ELSE 'unknown' END) AS verdict
        FROM messages m
        WHERE m.conversation_id = c.id
          AND m.direction = 'OUTBOUND' AND m.sender_type = 'PAGE'
          AND m.sent_at >= c.last_inbound_at
          AND (p.cutoff_at IS NULL OR m.sent_at >= p.cutoff_at)
          AND COALESCE(m.reply_classification->>'replyOrigin', 'unknown') IN ('unknown', 'likely_human')
          AND m.sent_at > c.last_inbound_at
          AND (
            EXTRACT(EPOCH FROM (m.sent_at - c.last_inbound_at)) * 1000 > ${ECHO_TIMING.instantReplyMs}
            OR COALESCE(m.content, '') ~* '^[[:space:]]*(hi|hello)[[:space:]]+,'
          )
          AND NOT COALESCE((
            SELECT note.content ~* 'replied to (an|your) ad[.!]?$'
            FROM messages note
            WHERE note.conversation_id = c.id AND note.sender_type = 'PAGE'
              AND note.sent_at <= m.sent_at
              AND EXTRACT(EPOCH FROM (m.sent_at - note.sent_at)) * 1000 <= ${ECHO_TIMING.adWindowMs}
              AND note.content ~* '(replied to (an|your) ad|assigned this conversation|^lead stage set to)'
            ORDER BY note.sent_at DESC, note.id DESC
            LIMIT 1
          ), FALSE)
          AND NOT COALESCE(m.metadata @> '{"tags":{"data":[{"name":"admin_text"}]}}'::jsonb, FALSE)
          AND COALESCE(m.content, '') !~* '(replied to (an|your) ad|assigned this conversation to|this chat was assigned to|^lead stage|your ai agent will respond|you took over this chat)'
        ORDER BY m.sent_at DESC, m.id DESC
        LIMIT 1
      ) candidate ON TRUE
      WHERE c.status NOT IN ('RESOLVED', 'CLOSED') AND c.last_inbound_at IS NOT NULL
        AND (c.last_human_reply_at IS NULL OR c.last_human_reply_at < c.last_inbound_at)
        ${ids ? Prisma.sql`AND c.id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})` : Prisma.empty}
      ORDER BY (candidate.verdict = 'likely_human') DESC, candidate.sent_at ASC, c.id ASC
    `;
  }

  private async needsReplyConversationIds(): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM conversations
      WHERE status NOT IN ('RESOLVED', 'CLOSED')
        AND last_inbound_at IS NOT NULL
        AND (last_human_reply_at IS NULL OR last_inbound_at > last_human_reply_at)
    `;
    return rows.map(({ id }) => id);
  }
}

function projectConversation<
  T extends {
    status: ConversationStatus;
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
  const needsReply =
    conversation.status !== ConversationStatus.RESOLVED &&
    conversation.status !== ConversationStatus.CLOSED &&
    needsCustomerReply(conversation);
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

function needsCustomerReply(conversation: {
  lastInboundAt: Date | null;
  lastHumanReplyAt: Date | null;
}): boolean {
  return Boolean(
    conversation.lastInboundAt &&
    (!conversation.lastHumanReplyAt ||
      conversation.lastInboundAt > conversation.lastHumanReplyAt),
  );
}

const ATTACHMENT_PREVIEW_TYPES: ReadonlyMap<string, MessageType> = new Map([
  ['image', MessageType.IMAGE],
  ['video', MessageType.VIDEO],
  ['audio', MessageType.AUDIO],
  ['file', MessageType.FILE],
  ['sticker', MessageType.STICKER],
]);

function attachmentPreview(
  storedType: MessageType,
  metadata: Prisma.JsonValue,
): { messageType: MessageType; isGif?: boolean } {
  const details = asJsonObject(metadata);
  if (
    storedType === MessageType.STICKER ||
    details?.sticker ||
    details?.sticker_id
  )
    return { messageType: MessageType.STICKER };
  const attachments = details?.attachments;
  const entries = Array.isArray(attachments)
    ? attachments
    : asJsonObject(attachments)?.data;
  if (!Array.isArray(entries)) return { messageType: storedType };

  for (const entry of entries) {
    const attachment = asJsonObject(entry);
    if (!attachment) continue;
    const payload = asJsonObject(attachment.payload);
    const imageData = asJsonObject(attachment.image_data);
    if (
      attachment.sticker_id ||
      payload?.sticker_id ||
      imageData?.render_as_sticker === true
    )
      return { messageType: MessageType.STICKER };
    const declaredType =
      typeof attachment.type === 'string'
        ? ATTACHMENT_PREVIEW_TYPES.get(attachment.type.toLowerCase())
        : undefined;
    if (declaredType === MessageType.STICKER)
      return { messageType: declaredType };
    if (attachment.mime_type === 'image/gif') {
      return { messageType: MessageType.IMAGE, isGif: true };
    }
    if (declaredType) return { messageType: declaredType };
    if (attachment.image_data) return { messageType: MessageType.IMAGE };
    if (attachment.video_data) return { messageType: MessageType.VIDEO };
    if (attachment.audio_data) return { messageType: MessageType.AUDIO };
    if (attachment.file_url) return { messageType: MessageType.FILE };
  }
  return { messageType: storedType };
}

function asJsonObject(value: Prisma.JsonValue | undefined) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value
    : undefined;
}
