import { Inject, Injectable, Logger } from '@nestjs/common';
import { HttpStatus } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import {
  ConversationStatus,
  MessageDirection,
  MessageSendAttemptStatus,
  MessageSenderType,
  MessageType,
  Prisma,
  ReplyDeadlineState,
  UserRole,
} from '@prisma/client';
import type { Queue } from 'bullmq';
import { ApplicationException } from '../../../core/common/application.exception';
import { PrismaService } from '../../../core/database/prisma.service';
import { REALTIME_PUBLISHER } from '../../../core/realtime/realtime-publisher.port';
import type { RealtimePublisher } from '../../../core/realtime/realtime-publisher.port';
import { insertRealtimeOutboxEvent } from '../../../core/realtime/realtime-outbox.helper';
import type { AuthenticatedUser } from '../../../core/security/current-user.decorator';
import {
  Permission,
  ROLE_PERMISSIONS,
} from '../../../core/security/permissions';
import { MESSENGER_CLIENT } from './messenger-client.port';
import type {
  MessengerAttachmentType,
  MessengerClient,
  SendTextMessageResult,
} from './messenger-client.port';
import {
  validateMediaAttachment,
  type UploadedMediaFile,
} from './media-attachment';
import {
  MESSAGE_REPLY_ATTEMPT_JOB,
  MESSAGE_REPLY_QUEUE,
} from './reply-attempt-queue';

const REPLY_WINDOW_MS = 24 * 60 * 60 * 1000;
const HUMAN_AGENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const STALE_SEND_AFTER_MS = 2 * 60 * 1000;
const OPEN_DEADLINE_STATES: ReplyDeadlineState[] = [
  ReplyDeadlineState.ACTIVE,
  ReplyDeadlineState.OVERDUE,
  ReplyDeadlineState.HANDED_OFF,
];

const replyConversationStatuses = new Set<ConversationStatus>([
  ConversationStatus.UNASSIGNED,
  ConversationStatus.ASSIGNED,
  ConversationStatus.IN_PROGRESS,
  ConversationStatus.WAITING_CUSTOMER,
]);

type Transaction = Prisma.TransactionClient;

export interface ReplyEligibilityResult {
  allowed: boolean;
  reason: string | null;
  expiresAt: Date | null;
  humanAgentConfirmationRequired: boolean;
}

@Injectable()
export class ReplyAttemptService {
  private readonly logger = new Logger(ReplyAttemptService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    @InjectQueue(MESSAGE_REPLY_QUEUE) private readonly queue: Queue,
    @Inject(MESSENGER_CLIENT) private readonly messenger: MessengerClient,
    @Inject(REALTIME_PUBLISHER) private readonly realtime: RealtimePublisher,
  ) {}

  async replyEligibility(
    conversationId: string,
    actor: AuthenticatedUser,
  ): Promise<ReplyEligibilityResult> {
    const context = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      include: {
        page: {
          select: {
            isActive: true,
            cutoffAt: true,
            humanAgentEnabled: true,
          },
        },
        messages: {
          where: { direction: MessageDirection.INBOUND },
          orderBy: [{ sentAt: 'desc' }, { id: 'desc' }],
          take: 1,
          select: { sentAt: true },
        },
      },
    });
    if (!context) throw notFound();
    await this.assertCanView(conversationId, actor, context.assignedAgentId);
    return eligibilityFromContext(
      context,
      actor,
      new Date(),
      this.humanAgentPermissionVerified(),
    );
  }

  async createAttempt(input: {
    conversationId: string;
    text: string;
    requestId: string;
    humanAgentConfirmed?: boolean;
    actor: AuthenticatedUser;
  }) {
    const result = await this.prisma.$transaction(async (transaction) => {
      const context = await this.lockAndLoadContext(
        transaction,
        input.conversationId,
      );
      if (!context) throw notFound();
      await this.assertCanView(
        input.conversationId,
        input.actor,
        context.assignedAgentId,
        transaction,
      );

      const existing = await transaction.messageSendAttempt.findUnique({
        where: {
          conversationId_actorId_requestId: {
            conversationId: input.conversationId,
            actorId: input.actor.id,
            requestId: input.requestId,
          },
        },
        include: { message: true },
      });
      if (existing) {
        if (existing.content !== input.text || existing.mediaSha256 !== null) {
          throw new ApplicationException(
            'MESSAGE_REQUEST_ID_REUSED',
            'This request ID was already used for a different reply.',
            HttpStatus.CONFLICT,
          );
        }
        return {
          attempt: existing,
          shouldQueue: existing.status === 'PENDING',
        };
      }

      const eligibility = eligibilityFromContext(
        context,
        input.actor,
        new Date(),
        this.humanAgentPermissionVerified(),
      );
      if (!eligibility.allowed)
        throw eligibilityException(context, eligibility);
      if (
        eligibility.humanAgentConfirmationRequired &&
        !input.humanAgentConfirmed
      ) {
        throw humanAgentConfirmationException();
      }

      const attempt = await transaction.messageSendAttempt.create({
        data: {
          conversationId: input.conversationId,
          actorId: input.actor.id,
          requestId: input.requestId,
          content: input.text,
          humanAgentConfirmed: input.humanAgentConfirmed ?? false,
          status: MessageSendAttemptStatus.PENDING,
        },
        include: { message: true },
      });
      return { attempt, shouldQueue: true };
    });

    if (result.shouldQueue) await this.enqueue(result.attempt.id);
    return { attempt: toAttemptResponse(result.attempt) };
  }

  async createMediaAttempt(input: {
    conversationId: string;
    requestId: string;
    text: string;
    file: UploadedMediaFile | undefined;
    humanAgentConfirmed?: boolean;
    actor: AuthenticatedUser;
  }) {
    if (input.text.trim()) {
      throw new ApplicationException(
        'MESSAGE_ATTACHMENT_TEXT_UNSUPPORTED',
        'Send a text reply and an attachment as separate messages.',
        HttpStatus.BAD_REQUEST,
      );
    }
    if (!input.file) {
      throw new ApplicationException(
        'MESSAGE_ATTACHMENT_REQUIRED',
        'Choose an attachment to send.',
        HttpStatus.BAD_REQUEST,
      );
    }
    const media = validateMediaAttachment(input.file);
    const mediaBytes = new Uint8Array(media.bytes.byteLength);
    mediaBytes.set(media.bytes);
    const result = await this.prisma.$transaction(async (transaction) => {
      const context = await this.lockAndLoadContext(
        transaction,
        input.conversationId,
      );
      if (!context) throw notFound();
      await this.assertCanView(
        input.conversationId,
        input.actor,
        context.assignedAgentId,
        transaction,
      );

      const existing = await transaction.messageSendAttempt.findUnique({
        where: {
          conversationId_actorId_requestId: {
            conversationId: input.conversationId,
            actorId: input.actor.id,
            requestId: input.requestId,
          },
        },
        include: { message: true },
      });
      if (existing) {
        if (
          existing.content !== '' ||
          existing.mediaSha256 !== media.sha256 ||
          existing.mediaFileName !== media.fileName ||
          existing.mediaMimeType !== media.mimeType
        ) {
          throw new ApplicationException(
            'MESSAGE_REQUEST_ID_REUSED',
            'This request ID was already used for a different reply.',
            HttpStatus.CONFLICT,
          );
        }
        return {
          attempt: existing,
          shouldQueue: existing.status === MessageSendAttemptStatus.PENDING,
        };
      }

      const eligibility = eligibilityFromContext(
        context,
        input.actor,
        new Date(),
        this.humanAgentPermissionVerified(),
      );
      if (!eligibility.allowed)
        throw eligibilityException(context, eligibility);
      if (
        eligibility.humanAgentConfirmationRequired &&
        !input.humanAgentConfirmed
      ) {
        throw humanAgentConfirmationException();
      }

      const attempt = await transaction.messageSendAttempt.create({
        data: {
          conversationId: input.conversationId,
          actorId: input.actor.id,
          requestId: input.requestId,
          content: '',
          humanAgentConfirmed: input.humanAgentConfirmed ?? false,
          mediaBytes,
          mediaFileName: media.fileName,
          mediaMimeType: media.mimeType,
          mediaType: media.type,
          mediaSizeBytes: media.sizeBytes,
          mediaSha256: media.sha256,
          status: MessageSendAttemptStatus.PENDING,
        },
        include: { message: true },
      });
      return { attempt, shouldQueue: true };
    });

    if (result.shouldQueue) await this.enqueue(result.attempt.id);
    return { attempt: toAttemptResponse(result.attempt) };
  }

  async getAttempt(
    conversationId: string,
    requestId: string,
    actor: AuthenticatedUser,
  ) {
    const conversation = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { assignedAgentId: true },
    });
    if (!conversation) throw notFound();
    await this.assertCanView(
      conversationId,
      actor,
      conversation.assignedAgentId,
    );
    const attempt = await this.prisma.messageSendAttempt.findUnique({
      where: {
        conversationId_actorId_requestId: {
          conversationId,
          actorId: actor.id,
          requestId,
        },
      },
      include: { message: true },
    });
    if (!attempt) throw notFound('MESSAGE_SEND_ATTEMPT_NOT_FOUND');
    return { attempt: toAttemptResponse(attempt) };
  }

  async enqueue(attemptId: string): Promise<void> {
    try {
      await this.queue.add(
        MESSAGE_REPLY_ATTEMPT_JOB,
        { attemptId },
        {
          jobId: `reply-${attemptId}`,
          attempts: 1,
          removeOnComplete: true,
          removeOnFail: true,
        },
      );
    } catch {
      // PostgreSQL remains authoritative. The periodic dispatcher rediscovers
      // PENDING attempts if Redis was unavailable during the request.
      this.logger.warn('Reply attempt stayed pending for queue recovery.');
    }
  }

  async dispatchPending(): Promise<void> {
    await this.recoverStaleAttempts();
    const attempts = await this.prisma.messageSendAttempt.findMany({
      where: { status: MessageSendAttemptStatus.PENDING },
      orderBy: { createdAt: 'asc' },
      take: 100,
      select: { id: true },
    });
    for (const attempt of attempts) await this.enqueue(attempt.id);
  }

  async processAttempt(attemptId: string): Promise<void> {
    const claimed = await this.prisma.$transaction(async (transaction) => {
      const first = await transaction.messageSendAttempt.findUnique({
        where: { id: attemptId },
        select: { conversationId: true },
      });
      if (!first) return null;
      const context = await this.lockAndLoadContext(
        transaction,
        first.conversationId,
      );
      if (!context) return null;
      await transaction.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM message_send_attempts WHERE id = ${attemptId}::uuid FOR UPDATE
      `;
      const row = await transaction.messageSendAttempt.findUnique({
        where: { id: attemptId },
        include: {
          actor: { select: { id: true, role: true, isActive: true } },
        },
      });
      if (!row || row.status !== MessageSendAttemptStatus.PENDING) return null;

      const dispatchAt = new Date();
      const humanAgentPermissionVerified = this.humanAgentPermissionVerified();
      const eligibility = eligibilityFromContext(
        context,
        { id: row.actor.id, role: row.actor.role },
        dispatchAt,
        humanAgentPermissionVerified,
      );
      const actorCanViewAll = ROLE_PERMISSIONS[row.actor.role].has(
        Permission.ConversationsViewAll,
      );
      if (
        !row.actor.isActive ||
        (!actorCanViewAll && context.assignedAgentId !== row.actor.id) ||
        (row.actor.role === UserRole.AGENT &&
          !(await hasEnabledMembership(
            transaction,
            context.pageId,
            row.actor.id,
          )))
      ) {
        const errorCode = 'CONVERSATION_ACCESS_REVOKED';
        await transaction.messageSendAttempt.update({
          where: { id: row.id },
          data: {
            status: MessageSendAttemptStatus.FAILED,
            errorCode,
            mediaBytes: null,
          },
        });
        await transaction.auditLog.create({
          data: {
            actorUserId: row.actor.id,
            action: 'message.send_failed',
            resourceType: 'conversation',
            resourceId: row.conversationId,
            metadata: { sendAttemptId: row.id, errorCode },
          },
        });
        return null;
      }

      const blockedErrorCode = !eligibility.allowed
        ? eligibilityErrorCode(context, eligibility)
        : eligibility.humanAgentConfirmationRequired && !row.humanAgentConfirmed
          ? 'HUMAN_AGENT_CONFIRMATION_REQUIRED'
          : null;
      if (blockedErrorCode) {
        await transaction.messageSendAttempt.update({
          where: { id: row.id },
          data: {
            status: MessageSendAttemptStatus.FAILED,
            errorCode: blockedErrorCode,
            mediaBytes: null,
          },
        });
        await transaction.auditLog.create({
          data: {
            actorUserId: row.actor.id,
            action: 'message.send_failed',
            resourceType: 'conversation',
            resourceId: row.conversationId,
            metadata: { sendAttemptId: row.id, errorCode: blockedErrorCode },
          },
        });
        return null;
      }

      await transaction.messageSendAttempt.update({
        where: { id: row.id },
        data: {
          status: MessageSendAttemptStatus.SENDING,
          attempts: { increment: 1 },
          leaseVersion: { increment: 1 },
          errorCode: null,
        },
      });
      return {
        attemptId: row.id,
        conversationId: row.conversationId,
        actorId: row.actor.id,
        text: row.content,
        mediaBytes: row.mediaBytes,
        mediaFileName: row.mediaFileName,
        mediaMimeType: row.mediaMimeType,
        mediaType: row.mediaType,
        mediaSizeBytes: row.mediaSizeBytes,
        mediaSha256: row.mediaSha256,
        metaAttachmentId: row.metaAttachmentId,
        metaPageId: context.page.metaPageId,
        recipientPsid: context.contact.metaPsid,
        ...(context.page.humanAgentEnabled &&
        humanAgentPermissionVerified &&
        context.messages[0]?.sentAt &&
        dispatchAt.getTime() - context.messages[0].sentAt.getTime() >
          REPLY_WINDOW_MS
          ? { messageTag: 'HUMAN_AGENT' as const }
          : {}),
      };
    });

    if (!claimed) return;
    try {
      let result: SendTextMessageResult;
      if (claimed.mediaSha256) {
        const type = toMessengerAttachmentType(claimed.mediaType);
        if (
          !type ||
          !claimed.mediaBytes ||
          !claimed.mediaFileName ||
          !claimed.mediaMimeType
        ) {
          throw new Error('MEDIA_SEND_PAYLOAD_INVALID');
        }
        let attachmentId = claimed.metaAttachmentId;
        if (!attachmentId) {
          if (!this.messenger.uploadMediaAttachment) {
            throw new Error('MEDIA_UPLOAD_NOT_SUPPORTED');
          }
          const uploaded = await this.messenger.uploadMediaAttachment({
            metaPageId: claimed.metaPageId,
            type,
            fileName: claimed.mediaFileName,
            mimeType: claimed.mediaMimeType,
            bytes: Buffer.from(claimed.mediaBytes),
          });
          const stored = await this.prisma.messageSendAttempt.updateMany({
            where: {
              id: claimed.attemptId,
              status: MessageSendAttemptStatus.SENDING,
            },
            data: { metaAttachmentId: uploaded.attachmentId },
          });
          if (stored.count !== 1) throw new Error('MEDIA_ATTEMPT_LEASE_LOST');
          attachmentId = uploaded.attachmentId;
        }
        if (!this.messenger.sendMediaAttachment) {
          throw new Error('MEDIA_SEND_NOT_SUPPORTED');
        }
        result = await this.messenger.sendMediaAttachment({
          metaPageId: claimed.metaPageId,
          recipientPsid: claimed.recipientPsid,
          type,
          attachmentId,
          ...(claimed.messageTag ? { messageTag: claimed.messageTag } : {}),
        });
      } else {
        result = await this.messenger.sendTextMessage({
          metaPageId: claimed.metaPageId,
          recipientPsid: claimed.recipientPsid,
          text: claimed.text,
          ...(claimed.messageTag ? { messageTag: claimed.messageTag } : {}),
        });
      }
      await this.prisma.messageSendAttempt.updateMany({
        where: {
          id: claimed.attemptId,
          status: {
            in: [
              MessageSendAttemptStatus.SENDING,
              MessageSendAttemptStatus.UNKNOWN,
            ],
          },
        },
        data: { metaMessageId: result.messageId },
      });
      await this.finalizeConfirmedSend(claimed.attemptId);
    } catch (error) {
      const current = await this.prisma.messageSendAttempt.findUnique({
        where: { id: claimed.attemptId },
        select: { status: true, metaMessageId: true },
      });
      if (current?.metaMessageId) {
        await this.finalizeConfirmedSend(claimed.attemptId);
        return;
      }
      if (current?.status === MessageSendAttemptStatus.SENDING) {
        const errorCode = safeErrorCode(error);
        const updated = await this.prisma.messageSendAttempt.updateMany({
          where: {
            id: claimed.attemptId,
            status: MessageSendAttemptStatus.SENDING,
          },
          data: {
            status: MessageSendAttemptStatus.UNKNOWN,
            errorCode,
            mediaBytes: null,
          },
        });
        if (updated.count === 1) {
          await this.prisma.auditLog.create({
            data: {
              actorUserId: claimed.actorId,
              action: 'message.send_unknown',
              resourceType: 'conversation',
              resourceId: claimed.conversationId,
              metadata: { sendAttemptId: claimed.attemptId, errorCode },
            },
          });
        }
      }
      this.logger.warn(
        'Reply send outcome is uncertain; automatic retry stopped.',
      );
    }
  }

  private async recoverStaleAttempts(): Promise<void> {
    const cutoff = new Date(Date.now() - STALE_SEND_AFTER_MS);
    const stale = await this.prisma.messageSendAttempt.findMany({
      where: {
        status: MessageSendAttemptStatus.SENDING,
        updatedAt: { lt: cutoff },
      },
      orderBy: { updatedAt: 'asc' },
      take: 100,
      select: { id: true, metaMessageId: true },
    });
    for (const attempt of stale) {
      if (attempt.metaMessageId) {
        await this.finalizeConfirmedSend(attempt.id);
      } else {
        await this.prisma.messageSendAttempt.updateMany({
          where: {
            id: attempt.id,
            status: MessageSendAttemptStatus.SENDING,
            updatedAt: { lt: cutoff },
          },
          data: {
            status: MessageSendAttemptStatus.UNKNOWN,
            errorCode: 'SEND_OUTCOME_UNKNOWN',
            mediaBytes: null,
          },
        });
      }
    }
  }

  private async finalizeConfirmedSend(attemptId: string): Promise<void> {
    await this.prisma.$transaction(async (transaction) => {
      const attempt = await transaction.messageSendAttempt.findUnique({
        where: { id: attemptId },
      });
      if (!attempt || !attempt.metaMessageId) return null;
      if (
        attempt.status === MessageSendAttemptStatus.SENT &&
        attempt.messageId
      ) {
        const message = await transaction.message.findUnique({
          where: { id: attempt.messageId },
        });
        const conversation = await transaction.conversation.findUnique({
          where: { id: attempt.conversationId },
          select: { pageId: true, assignedAgentId: true },
        });
        return message && conversation
          ? { message, attempt, conversation, statusChanged: false }
          : null;
      }
      if (
        attempt.status !== MessageSendAttemptStatus.SENDING &&
        attempt.status !== MessageSendAttemptStatus.UNKNOWN
      ) {
        return null;
      }

      await transaction.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM conversations WHERE id = ${attempt.conversationId}::uuid FOR UPDATE
      `;
      const conversation = await transaction.conversation.findUnique({
        where: { id: attempt.conversationId },
        select: {
          id: true,
          pageId: true,
          assignedAgentId: true,
          status: true,
          lastMessageAt: true,
          lastHumanReplyAt: true,
          firstResponseAt: true,
        },
      });
      if (!conversation) return null;
      const existingMessage = await transaction.message.findUnique({
        where: { metaMessageId: attempt.metaMessageId },
      });
      const sentAt = attempt.sentAt ?? new Date();
      const message =
        existingMessage ??
        (await transaction.message.create({
          data: {
            conversationId: attempt.conversationId,
            metaMessageId: attempt.metaMessageId,
            direction: MessageDirection.OUTBOUND,
            senderType: MessageSenderType.AGENT,
            senderId: attempt.actorId,
            messageType: messageTypeForMedia(attempt.mediaType),
            content: attempt.mediaType ? null : attempt.content,
            ...(attempt.mediaType
              ? {
                  metadata: {
                    attachment: {
                      fileName: attempt.mediaFileName,
                      mimeType: attempt.mediaMimeType,
                      sizeBytes: attempt.mediaSizeBytes,
                    },
                  },
                }
              : {}),
            sentAt,
          },
        }));
      const updatedConversation = await transaction.conversation.update({
        where: { id: conversation.id },
        data: {
          lastMessageAt:
            conversation.lastMessageAt && conversation.lastMessageAt > sentAt
              ? conversation.lastMessageAt
              : sentAt,
          lastHumanReplyAt:
            conversation.lastHumanReplyAt &&
            conversation.lastHumanReplyAt > sentAt
              ? conversation.lastHumanReplyAt
              : sentAt,
          firstResponseAt: conversation.firstResponseAt ?? sentAt,
          status:
            conversation.status === ConversationStatus.ASSIGNED ||
            conversation.status === ConversationStatus.WAITING_CUSTOMER
              ? ConversationStatus.IN_PROGRESS
              : conversation.status,
        },
        select: { pageId: true, assignedAgentId: true },
      });
      await transaction.conversationReplyDeadline.updateMany({
        where: {
          conversationId: conversation.id,
          state: { in: OPEN_DEADLINE_STATES },
        },
        data: { state: ReplyDeadlineState.COMPLETED, completedAt: sentAt },
      });
      await transaction.messageSendAttempt.update({
        where: { id: attempt.id },
        data: {
          status: MessageSendAttemptStatus.SENT,
          messageId: message.id,
          sentAt,
          errorCode: null,
          mediaBytes: null,
        },
      });
      await transaction.auditLog.create({
        data: {
          actorUserId: attempt.actorId,
          action: 'message.sent',
          resourceType: 'message',
          resourceId: message.id,
          metadata: {
            conversationId: attempt.conversationId,
            pageId: updatedConversation.pageId,
            sendAttemptId: attempt.id,
            messageType: message.messageType,
          },
        },
      });
      const statusChanged =
        conversation.status === ConversationStatus.ASSIGNED ||
        conversation.status === ConversationStatus.WAITING_CUSTOMER;
      await insertRealtimeOutboxEvent(transaction, {
        eventName: 'message.sent',
        conversationId: attempt.conversationId,
        payload: {
          conversationId: attempt.conversationId,
          pageId: updatedConversation.pageId,
          assignedAgentId: updatedConversation.assignedAgentId,
          actorUserId: attempt.actorId,
          messageId: message.id,
        },
      });
      if (statusChanged) {
        await insertRealtimeOutboxEvent(transaction, {
          eventName: 'conversation.status_changed',
          conversationId: attempt.conversationId,
          payload: {
            conversationId: attempt.conversationId,
            pageId: updatedConversation.pageId,
            assignedAgentId: updatedConversation.assignedAgentId,
            actorUserId: attempt.actorId,
            status: ConversationStatus.IN_PROGRESS,
          },
        });
      }
    });

    // The message and both related event rows commit together. Every relay
    // instance observes the committed rows through the durable outbox poller.
    await this.realtime.wakeOutboxRelay?.();
  }

  private async lockAndLoadContext(
    transaction: Transaction,
    conversationId: string,
  ) {
    await transaction.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM conversations WHERE id = ${conversationId}::uuid FOR UPDATE
    `;
    const conversation = await transaction.conversation.findUnique({
      where: { id: conversationId },
      include: {
        page: {
          select: {
            id: true,
            metaPageId: true,
            isActive: true,
            cutoffAt: true,
            humanAgentEnabled: true,
          },
        },
        contact: { select: { metaPsid: true } },
        messages: {
          where: { direction: MessageDirection.INBOUND },
          orderBy: [{ sentAt: 'desc' }, { id: 'desc' }],
          take: 1,
          select: { sentAt: true },
        },
      },
    });
    return conversation;
  }

  private async assertCanView(
    conversationId: string,
    actor: AuthenticatedUser,
    assignedAgentId: string | null,
    transaction?: Transaction,
  ): Promise<void> {
    const canViewAll = ROLE_PERMISSIONS[actor.role].has(
      Permission.ConversationsViewAll,
    );
    if (!canViewAll && assignedAgentId !== actor.id) {
      throw new ApplicationException(
        'CONVERSATION_NOT_ASSIGNED',
        'This conversation is assigned to another agent.',
        HttpStatus.FORBIDDEN,
      );
    }
    if (!canViewAll) {
      const conversation = transaction
        ? await transaction.conversation.findUnique({
            where: { id: conversationId },
            select: { pageId: true },
          })
        : await this.prisma.conversation.findUnique({
            where: { id: conversationId },
            select: { pageId: true },
          });
      const membership = conversation
        ? transaction
          ? await transaction.pageAgent.findUnique({
              where: {
                pageId_agentId: {
                  pageId: conversation.pageId,
                  agentId: actor.id,
                },
              },
              select: { isEnabled: true },
            })
          : await this.prisma.pageAgent.findUnique({
              where: {
                pageId_agentId: {
                  pageId: conversation.pageId,
                  agentId: actor.id,
                },
              },
              select: { isEnabled: true },
            })
        : null;
      if (!membership?.isEnabled) {
        throw new ApplicationException(
          'AGENT_NOT_ASSIGNED_TO_PAGE',
          'You no longer have access to this Page.',
          HttpStatus.FORBIDDEN,
        );
      }
    }
  }

  private humanAgentPermissionVerified(): boolean {
    return (
      this.config.get<boolean>('META_HUMAN_AGENT_PERMISSION_VERIFIED') === true
    );
  }
}

function eligibilityFromContext(
  context: {
    status: ConversationStatus;
    assignedAgentId: string | null;
    page: {
      isActive: boolean;
      cutoffAt: Date | null;
      humanAgentEnabled: boolean;
    };
    messages: Array<{ sentAt: Date }>;
  },
  actor: Pick<AuthenticatedUser, 'id' | 'role'>,
  now: Date,
  humanAgentPermissionVerified: boolean,
): ReplyEligibilityResult {
  const latestInbound = context.messages[0]?.sentAt ?? null;
  const humanAgentEnabled =
    context.page.humanAgentEnabled && humanAgentPermissionVerified;
  const replyWindowMs = humanAgentEnabled
    ? HUMAN_AGENT_WINDOW_MS
    : REPLY_WINDOW_MS;
  const expiresAt = latestInbound
    ? new Date(latestInbound.getTime() + replyWindowMs)
    : null;
  if (!context.page.isActive)
    return {
      allowed: false,
      reason: 'This Page is inactive.',
      expiresAt,
      humanAgentConfirmationRequired: false,
    };
  if (
    context.page.cutoffAt &&
    latestInbound &&
    latestInbound < context.page.cutoffAt
  ) {
    return {
      allowed: false,
      reason: 'This conversation is outside the Page history window.',
      expiresAt,
      humanAgentConfirmationRequired: false,
    };
  }
  if (!replyConversationStatuses.has(context.status))
    return {
      allowed: false,
      reason: 'This conversation is resolved or closed.',
      expiresAt,
      humanAgentConfirmationRequired: false,
    };
  const canViewAll = ROLE_PERMISSIONS[actor.role].has(
    Permission.ConversationsViewAll,
  );
  if (!canViewAll && context.assignedAgentId !== actor.id)
    return {
      allowed: false,
      reason: 'This conversation is assigned to another agent.',
      expiresAt,
      humanAgentConfirmationRequired: false,
    };
  if (!latestInbound || !expiresAt)
    return {
      allowed: false,
      reason: 'A customer message is required before you can reply.',
      expiresAt: null,
      humanAgentConfirmationRequired: false,
    };
  if (now.getTime() > expiresAt.getTime())
    return {
      allowed: false,
      reason: humanAgentEnabled
        ? 'The 7-day Human Agent reply window has expired.'
        : 'The 24-hour Messenger reply window has expired.',
      expiresAt,
      humanAgentConfirmationRequired: false,
    };
  return {
    allowed: true,
    reason: null,
    expiresAt,
    humanAgentConfirmationRequired:
      humanAgentEnabled &&
      now.getTime() > latestInbound.getTime() + REPLY_WINDOW_MS,
  };
}

function humanAgentConfirmationException(): ApplicationException {
  return new ApplicationException(
    'HUMAN_AGENT_CONFIRMATION_REQUIRED',
    'Confirm this is a manual, non-promotional support reply to use the Human Agent window.',
    HttpStatus.CONFLICT,
  );
}

function eligibilityException(
  context: { page: { isActive: boolean }; status: ConversationStatus },
  eligibility: ReplyEligibilityResult,
): ApplicationException {
  if (
    eligibility.reason?.includes('reply window') ||
    eligibility.expiresAt === null
  )
    return new ApplicationException(
      'MESSAGING_WINDOW_EXPIRED',
      eligibility.reason ??
        'A customer message is required before you can reply.',
      HttpStatus.CONFLICT,
    );
  if (eligibility.reason?.includes('outside the Page history window'))
    return new ApplicationException(
      'CONVERSATION_NOT_FOUND',
      'Conversation not found.',
      HttpStatus.NOT_FOUND,
    );
  if (!context.page.isActive)
    return new ApplicationException(
      'FACEBOOK_PAGE_NOT_CONFIGURED',
      eligibility.reason ?? 'The Facebook Page is inactive.',
      HttpStatus.SERVICE_UNAVAILABLE,
    );
  if (!replyConversationStatuses.has(context.status))
    return new ApplicationException(
      'CONVERSATION_ALREADY_RESOLVED',
      eligibility.reason ?? 'This conversation is no longer active.',
      HttpStatus.CONFLICT,
    );
  return new ApplicationException(
    'CONVERSATION_NOT_ASSIGNED',
    eligibility.reason ?? 'This conversation cannot accept a reply.',
    HttpStatus.FORBIDDEN,
  );
}

function eligibilityErrorCode(
  context: { page: { isActive: boolean }; status: ConversationStatus },
  eligibility: ReplyEligibilityResult,
): string {
  if (eligibility.reason?.includes('reply window'))
    return 'MESSAGING_WINDOW_EXPIRED';
  if (eligibility.reason?.includes('outside the Page history window'))
    return 'CONVERSATION_NOT_FOUND';
  if (!context.page.isActive) return 'FACEBOOK_PAGE_NOT_CONFIGURED';
  if (!replyConversationStatuses.has(context.status))
    return 'CONVERSATION_ALREADY_RESOLVED';
  return 'CONVERSATION_NOT_ASSIGNED';
}

async function hasEnabledMembership(
  transaction: Transaction,
  pageId: string,
  agentId: string,
): Promise<boolean> {
  const membership = await transaction.pageAgent.findUnique({
    where: { pageId_agentId: { pageId, agentId } },
    select: { isEnabled: true },
  });
  return Boolean(membership?.isEnabled);
}

function notFound(code = 'CONVERSATION_NOT_FOUND') {
  return new ApplicationException(
    code,
    code === 'CONVERSATION_NOT_FOUND'
      ? 'Conversation not found.'
      : 'Message send attempt not found.',
    HttpStatus.NOT_FOUND,
  );
}

function safeErrorCode(error: unknown): string {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
  ) {
    return error.code.slice(0, 120);
  }
  return 'SEND_OUTCOME_UNKNOWN';
}

function toMessengerAttachmentType(
  value: string | null,
): MessengerAttachmentType | null {
  if (
    value === 'image' ||
    value === 'video' ||
    value === 'audio' ||
    value === 'file'
  ) {
    return value;
  }
  return null;
}

function messageTypeForMedia(value: string | null): MessageType {
  switch (value) {
    case 'image':
      return MessageType.IMAGE;
    case 'video':
      return MessageType.VIDEO;
    case 'audio':
      return MessageType.AUDIO;
    case 'file':
      return MessageType.FILE;
    default:
      return MessageType.TEXT;
  }
}

function toAttemptResponse(attempt: {
  id: string;
  requestId: string;
  status: MessageSendAttemptStatus;
  errorCode: string | null;
  sentAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  message: {
    id: string;
    conversationId: string;
    direction: MessageDirection;
    senderType: MessageSenderType;
    senderId: string | null;
    messageType: MessageType;
    content: string | null;
    metadata: Prisma.JsonValue | null;
    sentAt: Date;
    deliveredAt: Date | null;
    readAt: Date | null;
    createdAt: Date;
  } | null;
}) {
  const metadata = attempt.message?.metadata;
  const message =
    attempt.message &&
    metadata &&
    typeof metadata === 'object' &&
    !Array.isArray(metadata)
      ? {
          ...attempt.message,
          metadata: Object.fromEntries(
            Object.entries(metadata).filter(([key]) => key !== 'rawMetaEcho'),
          ),
        }
      : attempt.message;
  return {
    id: attempt.id,
    requestId: attempt.requestId,
    status:
      attempt.status === MessageSendAttemptStatus.SENDING
        ? MessageSendAttemptStatus.PENDING
        : attempt.status,
    errorCode: attempt.errorCode,
    sentAt: attempt.sentAt,
    createdAt: attempt.createdAt,
    updatedAt: attempt.updatedAt,
    message,
  };
}
