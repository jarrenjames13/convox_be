import { classifyStoredEcho } from '../../../messages/infrastructure/persistence/echo-classification';
import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AssignmentType,
  ConversationStatus,
  MessageDirection,
  MessageSendAttemptStatus,
  MessageSenderType,
  Prisma,
  ReplyDeadlineState,
} from '@prisma/client';
import { ApplicationException } from '../../../../core/common/application.exception';
import { PrismaService } from '../../../../core/database/prisma.service';
import { insertRealtimeOutboxEvent } from '../../../../core/realtime/realtime-outbox.helper';
import { PrismaAssignmentRepository } from '../../../assignments/infrastructure/persistence/prisma-assignment.repository';
import { isWithinProviderReopenWindow } from '../../domain/conversation-reopen-window';
import {
  IncomingMessageRepository,
  IncomingMessageResult,
  NormalizedIncomingMessage,
} from '../../application/incoming-message-repository.port';

const activeStatuses: ConversationStatus[] = [
  ConversationStatus.UNASSIGNED,
  ConversationStatus.ASSIGNED,
  ConversationStatus.IN_PROGRESS,
  ConversationStatus.WAITING_CUSTOMER,
];

const openReplyDeadlineStates = [
  ReplyDeadlineState.ACTIVE,
  ReplyDeadlineState.OVERDUE,
  ReplyDeadlineState.HANDED_OFF,
];
const META_ECHO_MATCH_WINDOW_MS = 15 * 60 * 1000;

@Injectable()
export class PrismaIncomingMessageRepository implements IncomingMessageRepository {
  private readonly reopenWindowMs: number;
  private readonly metaAppId: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly assignments: PrismaAssignmentRepository,
    config: ConfigService,
  ) {
    this.reopenWindowMs =
      config.getOrThrow<number>('CONVERSATION_REOPEN_WINDOW_HOURS') *
      60 *
      60 *
      1000;
    this.metaAppId = config.get<string>('META_APP_ID')?.trim() ?? '';
  }

  async processMessage(
    message: NormalizedIncomingMessage,
  ): Promise<IncomingMessageResult> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await this.prisma.$transaction((transaction) =>
          this.processInTransaction(transaction, message),
        );
      } catch (error) {
        if (!isUniqueConstraint(error) || attempt === 2) throw error;
      }
    }
    throw new Error('Incoming message processing retries exhausted.');
  }

  async processPageMessage(
    message: NormalizedIncomingMessage,
  ): Promise<IncomingMessageResult> {
    const timestamp = new Date(message.timestamp);
    if (Number.isNaN(timestamp.getTime())) {
      throw new ApplicationException(
        'INVALID_META_WEBHOOK_PAYLOAD',
        'The incoming message timestamp is invalid.',
        HttpStatus.BAD_REQUEST,
      );
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await this.prisma.$transaction(async (transaction) => {
          await transaction.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM facebook_pages
            WHERE meta_page_id = ${message.pageMetaId}
            FOR SHARE
          `;
          const page = await transaction.facebookPage.findUnique({
            where: { metaPageId: message.pageMetaId },
            select: { id: true, isActive: true, cutoffAt: true },
          });
          if (!page?.isActive) {
            throw new ApplicationException(
              'FACEBOOK_PAGE_NOT_CONFIGURED',
              'The Facebook Page is not configured or active.',
              HttpStatus.SERVICE_UNAVAILABLE,
            );
          }
          if (page.cutoffAt && timestamp < page.cutoffAt)
            return { duplicate: true };

          await transaction.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${message.metaMessageId}, 1))`;
          const duplicate = await transaction.message.findUnique({
            where: { metaMessageId: message.metaMessageId },
            select: { id: true },
          });
          if (duplicate) {
            const evidence = message.metadata;
            const rawEcho =
              evidence &&
              typeof evidence === 'object' &&
              !Array.isArray(evidence)
                ? evidence.rawMetaEcho
                : null;
            if (rawEcho) {
              await transaction.$executeRaw`
                UPDATE messages m SET metadata = COALESCE(m.metadata, '{}'::jsonb) ||
                  jsonb_build_object('rawMetaEcho', ${JSON.stringify(rawEcho)}::jsonb)
                FROM conversations c
                WHERE m.id = ${duplicate.id}::uuid AND m.conversation_id = c.id
                  AND c.page_id = ${page.id}::uuid AND m.direction = 'OUTBOUND'
                  AND NOT COALESCE(m.metadata ? 'rawMetaEcho', FALSE)
              `;
            }
            return { duplicate: true };
          }

          const contact = await transaction.contact.upsert({
            where: {
              pageId_metaPsid: {
                pageId: page.id,
                metaPsid: message.senderPsid,
              },
            },
            create: { pageId: page.id, metaPsid: message.senderPsid },
            update: {},
            select: { id: true },
          });
          let conversation = await transaction.conversation.findFirst({
            where: {
              pageId: page.id,
              contactId: contact.id,
              status: { in: activeStatuses },
            },
            orderBy: { updatedAt: 'desc' },
            select: {
              id: true,
              assignedAgentId: true,
              lastMessageAt: true,
            },
          });
          let createdConversation = false;
          if (!conversation) {
            conversation = await transaction.conversation.findFirst({
              where: {
                pageId: page.id,
                contactId: contact.id,
                status: ConversationStatus.RESOLVED,
              },
              orderBy: { resolvedAt: 'desc' },
              select: {
                id: true,
                assignedAgentId: true,
                lastMessageAt: true,
              },
            });
          }
          if (!conversation) {
            conversation = await transaction.conversation.create({
              data: {
                pageId: page.id,
                contactId: contact.id,
                status: ConversationStatus.RESOLVED,
                resolvedAt: timestamp,
                lastMessageAt: timestamp,
              },
              select: {
                id: true,
                assignedAgentId: true,
                lastMessageAt: true,
              },
            });
            createdConversation = true;
          }

          await transaction.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM conversations
            WHERE id = ${conversation.id}::uuid FOR UPDATE
          `;
          const lockedConversation =
            await transaction.conversation.findUniqueOrThrow({
              where: { id: conversation.id },
              select: {
                assignedAgentId: true,
                lastMessageAt: true,
                lastHumanReplyAt: true,
                firstResponseAt: true,
                status: true,
              },
            });
          const candidateAttempt = await this.findMatchingSendAttempt(
            transaction,
            message,
            page.id,
            timestamp,
          );
          const classification = candidateAttempt
            ? null
            : await classifyStoredEcho(
                transaction,
                conversation.id,
                {
                  sentAt: timestamp,
                  content: message.content,
                  metadata: message.metadata ?? null,
                },
                page.cutoffAt,
              );
          const messageRecord = await transaction.message.create({
            data: {
              conversationId: conversation.id,
              metaMessageId: message.metaMessageId,
              direction: MessageDirection.OUTBOUND,
              senderType: MessageSenderType.PAGE,
              messageType: message.messageType,
              content: message.content,
              metadata: message.metadata as Prisma.InputJsonValue | undefined,
              sentAt: timestamp,
              ...(classification
                ? { replyClassification: classification }
                : {}),
            },
            select: {
              id: true,
              content: true,
              messageType: true,
              sentAt: true,
            },
          });
          let reconciledAttemptId: string | undefined;
          let reconciledActorId: string | undefined;
          if (candidateAttempt) {
            const updatedAttempt =
              await transaction.messageSendAttempt.updateMany({
                where: {
                  id: candidateAttempt.id,
                  status: {
                    in: [
                      MessageSendAttemptStatus.SENDING,
                      MessageSendAttemptStatus.UNKNOWN,
                    ],
                  },
                  metaMessageId: null,
                  messageId: null,
                },
                data: {
                  status: MessageSendAttemptStatus.SENT,
                  metaMessageId: message.metaMessageId,
                  messageId: messageRecord.id,
                  sentAt: timestamp,
                  errorCode: null,
                },
              });
            if (updatedAttempt.count === 1) {
              reconciledAttemptId = candidateAttempt.id;
              reconciledActorId = candidateAttempt.actorId;
              await transaction.message.update({
                where: { id: messageRecord.id },
                data: {
                  senderType: MessageSenderType.AGENT,
                  senderId: candidateAttempt.actorId,
                },
              });
            }
          }
          const reconciled = Boolean(reconciledAttemptId);
          const statusChanged =
            reconciled &&
            (lockedConversation.status === ConversationStatus.ASSIGNED ||
              lockedConversation.status ===
                ConversationStatus.WAITING_CUSTOMER);
          await transaction.conversation.update({
            where: { id: conversation.id },
            data: {
              ...(lockedConversation.lastMessageAt &&
              lockedConversation.lastMessageAt > timestamp
                ? {}
                : { lastMessageAt: timestamp }),
              ...(reconciled
                ? {
                    lastHumanReplyAt:
                      lockedConversation.lastHumanReplyAt &&
                      lockedConversation.lastHumanReplyAt > timestamp
                        ? lockedConversation.lastHumanReplyAt
                        : timestamp,
                    firstResponseAt:
                      lockedConversation.firstResponseAt ?? timestamp,
                    ...(statusChanged
                      ? { status: ConversationStatus.IN_PROGRESS }
                      : {}),
                  }
                : {}),
            },
          });
          if (reconciled) {
            await transaction.conversationReplyDeadline.updateMany({
              where: {
                conversationId: conversation.id,
                state: { in: openReplyDeadlineStates },
              },
              data: {
                state: ReplyDeadlineState.COMPLETED,
                completedAt: timestamp,
              },
            });
          }
          if (createdConversation) {
            await insertRealtimeOutboxEvent(transaction, {
              eventName: 'conversation.created',
              conversationId: conversation.id,
              payload: {
                conversationId: conversation.id,
                pageId: page.id,
                assignedAgentId: lockedConversation.assignedAgentId,
              },
            });
          }
          if (statusChanged) {
            await insertRealtimeOutboxEvent(transaction, {
              eventName: 'conversation.status_changed',
              conversationId: conversation.id,
              payload: {
                conversationId: conversation.id,
                pageId: page.id,
                assignedAgentId: lockedConversation.assignedAgentId,
                actorUserId: reconciledActorId,
                status: ConversationStatus.IN_PROGRESS,
              },
            });
          }
          await insertRealtimeOutboxEvent(transaction, {
            eventName: 'message.sent',
            conversationId: conversation.id,
            payload: {
              conversationId: conversation.id,
              pageId: page.id,
              assignedAgentId: lockedConversation.assignedAgentId,
              ...(reconciledActorId ? { actorUserId: reconciledActorId } : {}),
              messageId: messageRecord.id,
            },
          });

          return {
            duplicate: false,
            conversationId: conversation.id,
            pageId: page.id,
            assignedAgentId: lockedConversation.assignedAgentId,
            message: {
              id: messageRecord.id,
              direction: 'OUTBOUND',
              senderType: reconciled ? 'AGENT' : 'PAGE',
              content: messageRecord.content,
              messageType: messageRecord.messageType,
              sentAt: messageRecord.sentAt,
            },
            createdConversation,
            assigned: false,
            ...(reconciledActorId ? { actorUserId: reconciledActorId } : {}),
            ...(reconciled ? { reconciledSend: true, statusChanged } : {}),
            messageEventPersisted: true,
            ...(createdConversation
              ? { conversationCreatedEventPersisted: true }
              : {}),
            ...(statusChanged ? { statusEventPersisted: true } : {}),
          };
        });
      } catch (error) {
        if (!isUniqueConstraint(error) || attempt === 2) throw error;
      }
    }
    throw new Error('Page message processing retries exhausted.');
  }

  private findMatchingSendAttempt(
    transaction: Prisma.TransactionClient,
    message: NormalizedIncomingMessage,
    pageId: string,
    timestamp: Date,
  ) {
    if (
      !message.isMetaEcho ||
      !this.metaAppId ||
      message.metaAppId !== this.metaAppId ||
      message.content === null
    ) {
      return Promise.resolve(null);
    }

    const timeTolerance = META_ECHO_MATCH_WINDOW_MS;
    return transaction.messageSendAttempt
      .findMany({
        where: {
          status: {
            in: [
              MessageSendAttemptStatus.SENDING,
              MessageSendAttemptStatus.UNKNOWN,
            ],
          },
          metaMessageId: null,
          messageId: null,
          content: message.content,
          createdAt: {
            gte: new Date(timestamp.getTime() - timeTolerance),
            lte: new Date(timestamp.getTime() + timeTolerance),
          },
          conversation: {
            is: {
              pageId,
              contact: { is: { metaPsid: message.senderPsid } },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 2,
        select: { id: true, actorId: true },
      })
      .then((matches) => (matches.length === 1 ? matches[0] : null));
  }

  private async processInTransaction(
    transaction: Prisma.TransactionClient,
    message: NormalizedIncomingMessage,
  ): Promise<IncomingMessageResult> {
    const timestamp = new Date(message.timestamp);
    if (Number.isNaN(timestamp.getTime())) {
      throw new ApplicationException(
        'INVALID_META_WEBHOOK_PAYLOAD',
        'The incoming message timestamp is invalid.',
        HttpStatus.BAD_REQUEST,
      );
    }
    const receivedAt = new Date();
    const effectiveEventAt = timestamp > receivedAt ? receivedAt : timestamp;
    const duplicate = await transaction.message.findUnique({
      where: { metaMessageId: message.metaMessageId },
      select: { id: true },
    });
    if (duplicate) return { duplicate: true };

    // Lock the Page row so a cutoff edit cannot race the persistence decision.
    // A cutoff update either commits before this read or waits until this event
    // transaction completes.
    const lockedPage = await transaction.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM facebook_pages WHERE meta_page_id = ${message.pageMetaId} FOR SHARE
    `;
    if (!lockedPage.length) {
      throw new ApplicationException(
        'FACEBOOK_PAGE_NOT_CONFIGURED',
        'The Facebook Page is not configured or active.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    const page = await transaction.facebookPage.findUnique({
      where: { metaPageId: message.pageMetaId },
      select: {
        id: true,
        isActive: true,
        cutoffAt: true,
        liveCutoverAt: true,
      },
    });
    if (!page?.isActive) {
      throw new ApplicationException(
        'FACEBOOK_PAGE_NOT_CONFIGURED',
        'The Facebook Page is not configured or active.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    if (page.cutoffAt && timestamp < page.cutoffAt) {
      return { duplicate: true };
    }
    await transaction.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${message.metaMessageId}, 1))`;
    // Repeat deduplication after acquiring the message lock: another worker may
    // have committed the same event while this transaction was waiting.
    if (
      await transaction.message.findUnique({
        where: { metaMessageId: message.metaMessageId },
        select: { id: true },
      })
    ) {
      return { duplicate: true };
    }

    if (page.liveCutoverAt && timestamp < page.liveCutoverAt) {
      return this.persistPassiveInboundInTransaction(
        transaction,
        page.id,
        message,
        timestamp,
      );
    }

    await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${page.id}:${message.senderPsid}`}, 2))`;
    const contact = await transaction.contact.upsert({
      where: {
        pageId_metaPsid: { pageId: page.id, metaPsid: message.senderPsid },
      },
      create: { pageId: page.id, metaPsid: message.senderPsid },
      update: {},
      select: { id: true },
    });

    let conversation = await transaction.conversation.findFirst({
      where: {
        pageId: page.id,
        contactId: contact.id,
        status: { in: activeStatuses },
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        assignedAgentId: true,
        status: true,
        lastMessageAt: true,
      },
    });
    let createdConversation = false;
    let assigned = false;
    let assignmentEventPersisted = false;
    let shouldAssign = false;
    let reassignFromAgentId: string | null = null;
    let reopenAssignmentVersion: number | null = null;
    let reopenedSameOwner = false;
    let reconsiderPreviousAgent = false;

    if (!conversation) {
      const resolved = await transaction.conversation.findFirst({
        where: {
          pageId: page.id,
          contactId: contact.id,
          status: {
            in: [ConversationStatus.RESOLVED, ConversationStatus.CLOSED],
          },
        },
        orderBy: [
          { resolvedAt: { sort: 'desc', nulls: 'last' } },
          { updatedAt: 'desc' },
        ],
        select: {
          id: true,
          assignedAgentId: true,
          resolvedAt: true,
          status: true,
          assignmentVersion: true,
        },
      });
      const insideReopenWindow = Boolean(
        resolved?.resolvedAt &&
        isWithinProviderReopenWindow({
          resolvedAt: resolved.resolvedAt,
          providerMessageAt: timestamp,
          receivedAt,
          reopenWindowMs: this.reopenWindowMs,
        }),
      );

      if (
        resolved?.status === ConversationStatus.RESOLVED &&
        resolved.resolvedAt &&
        timestamp >= resolved.resolvedAt &&
        timestamp <= receivedAt
      ) {
        const previousAgentEligible =
          insideReopenWindow && resolved.assignedAgentId
            ? await this.assignments.isEligibleForConversationRetentionInTransaction(
                transaction,
                {
                  pageId: page.id,
                  agentId: resolved.assignedAgentId,
                  pageReadLockHeld: true,
                },
              )
            : false;
        const losesOwner =
          Boolean(resolved.assignedAgentId) && !previousAgentEligible;
        if (losesOwner && resolved.assignedAgentId) {
          reassignFromAgentId = resolved.assignedAgentId;
          reopenAssignmentVersion = resolved.assignmentVersion;
          reconsiderPreviousAgent = !insideReopenWindow;
        }
        conversation = await transaction.conversation.update({
          where: { id: resolved.id },
          data: {
            status:
              previousAgentEligible || losesOwner
                ? ConversationStatus.ASSIGNED
                : ConversationStatus.UNASSIGNED,
            assignedAgentId:
              previousAgentEligible || losesOwner
                ? resolved.assignedAgentId
                : null,
            assignedAt: previousAgentEligible || losesOwner ? receivedAt : null,
            resolvedAt: null,
            closedAt: null,
            openedAt: effectiveEventAt,
            firstResponseAt: null,
            lastInboundAt: effectiveEventAt,
            lastHumanReplyAt: null,
          },
          select: {
            id: true,
            assignedAgentId: true,
            status: true,
            lastMessageAt: true,
            assignmentVersion: true,
          },
        });
        if (previousAgentEligible && resolved.assignedAgentId) {
          reopenedSameOwner = true;
          await transaction.conversationAssignment.create({
            data: {
              conversationId: resolved.id,
              fromAgentId: resolved.assignedAgentId,
              toAgentId: resolved.assignedAgentId,
              assignmentType: AssignmentType.REOPEN,
              assignmentVersion: resolved.assignmentVersion,
            },
          });
          await insertRealtimeOutboxEvent(transaction, {
            eventName: 'conversation.assigned',
            conversationId: resolved.id,
            payload: {
              conversationId: resolved.id,
              pageId: page.id,
              assignedAgentId: resolved.assignedAgentId,
            },
          });
          assigned = true;
          assignmentEventPersisted = true;
        } else if (losesOwner) {
          // Reassignment is deferred until the inbound message is persisted so
          // the cutoff-aware allocator can see the message that reopened it.
        } else {
          shouldAssign = true;
        }
      } else {
        conversation = await transaction.conversation.create({
          data: {
            pageId: page.id,
            contactId: contact.id,
            openedAt: effectiveEventAt,
            lastInboundAt: effectiveEventAt,
          },
          select: {
            id: true,
            assignedAgentId: true,
            status: true,
            lastMessageAt: true,
          },
        });
        createdConversation = true;
        shouldAssign = true;
      }
    }

    await transaction.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM conversations WHERE id = ${conversation.id}::uuid FOR UPDATE
    `;
    const lockedConversation = await transaction.conversation.findUniqueOrThrow(
      {
        where: { id: conversation.id },
        select: {
          lastMessageAt: true,
          lastInboundAt: true,
          assignedAgentId: true,
          status: true,
          lastHumanReplyAt: true,
        },
      },
    );
    const statusChanged =
      lockedConversation.status === ConversationStatus.WAITING_CUSTOMER &&
      (!lockedConversation.lastHumanReplyAt ||
        effectiveEventAt >= lockedConversation.lastHumanReplyAt);
    const messageRecord = await transaction.message.create({
      data: {
        conversationId: conversation.id,
        metaMessageId: message.metaMessageId,
        direction: MessageDirection.INBOUND,
        senderType: MessageSenderType.CUSTOMER,
        messageType: message.messageType,
        content: message.content,
        metadata: message.metadata as Prisma.InputJsonValue | undefined,
        sentAt: effectiveEventAt,
      },
      select: { id: true, content: true, messageType: true, sentAt: true },
    });
    if (reassignFromAgentId && reopenAssignmentVersion !== null) {
      const reassignment =
        await this.assignments.reassignReopenedConversationInTransaction(
          transaction,
          {
            conversationId: conversation.id,
            previousAgentId: reassignFromAgentId,
            expectedAssignmentVersion: reopenAssignmentVersion,
            reconsiderPreviousAgent,
            assignedAt: receivedAt,
          },
        );
      assigned = reassignment.status === 'assigned';
      assignmentEventPersisted = true;
    } else if (shouldAssign) {
      const assignment = await this.assignments.assignRoundRobinInTransaction(
        transaction,
        conversation.id,
        { pageReadLockHeld: true },
      );
      assigned = assignment.status === 'assigned';
      assignmentEventPersisted = assigned;
    }
    const assignedAgentId = await transaction.conversation.findUniqueOrThrow({
      where: { id: conversation.id },
      select: { assignedAgentId: true },
    });
    await transaction.conversation.update({
      where: { id: conversation.id },
      data: {
        ...(lockedConversation.lastMessageAt &&
        lockedConversation.lastMessageAt > effectiveEventAt
          ? {}
          : { lastMessageAt: effectiveEventAt }),
        ...(lockedConversation.lastInboundAt &&
        lockedConversation.lastInboundAt > effectiveEventAt
          ? {}
          : { lastInboundAt: effectiveEventAt }),
        ...(statusChanged ? { status: ConversationStatus.IN_PROGRESS } : {}),
      },
    });
    await this.assignments.ensureReplyDeadlineInTransaction(transaction, {
      conversationId: conversation.id,
      restart: reopenedSameOwner,
    });
    if (createdConversation) {
      await insertRealtimeOutboxEvent(transaction, {
        eventName: 'conversation.created',
        conversationId: conversation.id,
        payload: {
          conversationId: conversation.id,
          pageId: page.id,
          assignedAgentId: assignedAgentId.assignedAgentId,
        },
      });
    }
    if (statusChanged) {
      await insertRealtimeOutboxEvent(transaction, {
        eventName: 'conversation.status_changed',
        conversationId: conversation.id,
        payload: {
          conversationId: conversation.id,
          pageId: page.id,
          assignedAgentId: assignedAgentId.assignedAgentId,
          status: ConversationStatus.IN_PROGRESS,
        },
      });
    }
    await insertRealtimeOutboxEvent(transaction, {
      eventName: 'message.received',
      conversationId: conversation.id,
      payload: {
        conversationId: conversation.id,
        pageId: page.id,
        assignedAgentId: assignedAgentId.assignedAgentId,
        messageId: messageRecord.id,
      },
    });

    return {
      duplicate: false,
      conversationId: conversation.id,
      pageId: page.id,
      assignedAgentId: assignedAgentId.assignedAgentId,
      ...(reassignFromAgentId ? { previousAgentId: reassignFromAgentId } : {}),
      message: {
        id: messageRecord.id,
        direction: 'INBOUND',
        senderType: 'CUSTOMER',
        content: messageRecord.content,
        messageType: messageRecord.messageType,
        sentAt: messageRecord.sentAt,
      },
      createdConversation,
      assigned,
      statusChanged,
      messageEventPersisted: true,
      ...(createdConversation
        ? { conversationCreatedEventPersisted: true }
        : {}),
      ...(assignmentEventPersisted ? { assignmentEventPersisted: true } : {}),
      ...(statusChanged ? { statusEventPersisted: true } : {}),
    };
  }

  private async persistPassiveInboundInTransaction(
    transaction: Prisma.TransactionClient,
    pageId: string,
    message: NormalizedIncomingMessage,
    timestamp: Date,
  ): Promise<IncomingMessageResult> {
    await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${pageId}:${message.senderPsid}`}, 2))`;
    const contact = await transaction.contact.upsert({
      where: { pageId_metaPsid: { pageId, metaPsid: message.senderPsid } },
      create: { pageId, metaPsid: message.senderPsid },
      update: {},
      select: { id: true },
    });

    let conversation = await transaction.conversation.findFirst({
      where: {
        pageId,
        contactId: contact.id,
        status: { in: activeStatuses },
      },
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true,
        status: true,
        assignedAgentId: true,
        lastMessageAt: true,
        resolvedAt: true,
      },
    });
    let createdConversation = false;
    if (!conversation) {
      conversation = await transaction.conversation.findFirst({
        where: {
          pageId,
          contactId: contact.id,
          status: ConversationStatus.RESOLVED,
        },
        orderBy: { resolvedAt: 'desc' },
        select: {
          id: true,
          status: true,
          assignedAgentId: true,
          lastMessageAt: true,
          resolvedAt: true,
        },
      });
    }
    if (!conversation) {
      conversation = await transaction.conversation.create({
        data: {
          pageId,
          contactId: contact.id,
          status: ConversationStatus.RESOLVED,
          openedAt: timestamp,
          resolvedAt: timestamp,
          lastMessageAt: timestamp,
        },
        select: {
          id: true,
          status: true,
          assignedAgentId: true,
          lastMessageAt: true,
          resolvedAt: true,
        },
      });
      createdConversation = true;
    }

    await transaction.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM conversations WHERE id = ${conversation.id}::uuid FOR UPDATE
    `;
    const lockedConversation = await transaction.conversation.findUniqueOrThrow(
      {
        where: { id: conversation.id },
        select: {
          status: true,
          assignedAgentId: true,
          lastMessageAt: true,
          resolvedAt: true,
        },
      },
    );
    const messageRecord = await transaction.message.create({
      data: {
        conversationId: conversation.id,
        metaMessageId: message.metaMessageId,
        direction: MessageDirection.INBOUND,
        senderType: MessageSenderType.CUSTOMER,
        messageType: message.messageType,
        content: message.content,
        metadata: message.metadata as Prisma.InputJsonValue | undefined,
        sentAt: timestamp,
      },
      select: { id: true, content: true, messageType: true, sentAt: true },
    });
    await transaction.conversation.update({
      where: { id: conversation.id },
      data: {
        ...(lockedConversation.lastMessageAt &&
        lockedConversation.lastMessageAt > timestamp
          ? {}
          : { lastMessageAt: timestamp }),
        ...(lockedConversation.status === ConversationStatus.RESOLVED &&
        (!lockedConversation.resolvedAt ||
          lockedConversation.resolvedAt < timestamp)
          ? { resolvedAt: timestamp }
          : {}),
      },
    });
    if (createdConversation) {
      await insertRealtimeOutboxEvent(transaction, {
        eventName: 'conversation.created',
        conversationId: conversation.id,
        payload: {
          conversationId: conversation.id,
          pageId,
          assignedAgentId: lockedConversation.assignedAgentId,
        },
      });
    }
    await insertRealtimeOutboxEvent(transaction, {
      eventName: 'message.received',
      conversationId: conversation.id,
      payload: {
        conversationId: conversation.id,
        pageId,
        assignedAgentId: lockedConversation.assignedAgentId,
        messageId: messageRecord.id,
      },
    });

    return {
      duplicate: false,
      conversationId: conversation.id,
      pageId,
      assignedAgentId: lockedConversation.assignedAgentId,
      message: {
        id: messageRecord.id,
        direction: 'INBOUND',
        senderType: 'CUSTOMER',
        content: messageRecord.content,
        messageType: messageRecord.messageType,
        sentAt: messageRecord.sentAt,
      },
      createdConversation,
      assigned: false,
      messageEventPersisted: true,
      ...(createdConversation
        ? { conversationCreatedEventPersisted: true }
        : {}),
    };
  }
}

function isUniqueConstraint(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}
