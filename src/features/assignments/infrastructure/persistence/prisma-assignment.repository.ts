import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AssignmentType,
  ConversationStatus,
  Prisma,
  ReplyDeadlineState,
} from '@prisma/client';
import { PrismaService } from '../../../../core/database/prisma.service';
import { insertRealtimeOutboxEvent } from '../../../../core/realtime/realtime-outbox.helper';
import {
  AssignmentChangeEvent,
  AssignmentRepository,
  AssignmentResult,
  PageMembershipRemovalResult,
  TimeoutReassignmentInput,
} from '../../application/assignment-repository.port';
import {
  RoundRobinCandidate,
  selectRoundRobinAgent,
} from '../../domain/round-robin.strategy';

const activeStatuses: ConversationStatus[] = [
  ConversationStatus.UNASSIGNED,
  ConversationStatus.ASSIGNED,
  ConversationStatus.IN_PROGRESS,
  ConversationStatus.WAITING_CUSTOMER,
];

const MAX_BACKLOG_PER_PAGE = 50;
const REPLY_DEADLINE_OPEN_STATES = [
  ReplyDeadlineState.ACTIVE,
  ReplyDeadlineState.OVERDUE,
  ReplyDeadlineState.HANDED_OFF,
];
const REPLY_DEADLINE_TIMEOUT_STATES = [
  ReplyDeadlineState.ACTIVE,
  ReplyDeadlineState.OVERDUE,
];

@Injectable()
export class PrismaAssignmentRepository implements AssignmentRepository {
  private readonly presenceFreshnessMs: number;
  private readonly replyTimeoutHours: number;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
  ) {
    const freshnessSeconds = config.get<number>(
      'AGENT_PRESENCE_FRESHNESS_SECONDS',
    );
    this.presenceFreshnessMs = (freshnessSeconds ?? 120) * 1000;
    this.replyTimeoutHours =
      config.get<number>('CONVERSATION_AUTO_REASSIGN_AFTER_HOURS') ?? 24;
  }

  assignRoundRobin(conversationId: string): Promise<AssignmentResult> {
    return this.prisma.$transaction((transaction) =>
      this.assignRoundRobinInTransaction(transaction, conversationId),
    );
  }

  async assignRoundRobinInTransaction(
    transaction: Prisma.TransactionClient,
    conversationId: string,
    options: { pageReadLockHeld?: boolean } = {},
  ): Promise<AssignmentResult> {
    const target = await transaction.conversation.findUnique({
      where: { id: conversationId },
      select: { pageId: true },
    });
    if (!target) return { status: 'conversation_missing', conversationId };

    const page = options.pageReadLockHeld
      ? await transaction.facebookPage.findUnique({
          where: { id: target.pageId },
          select: { isActive: true, cutoffAt: true },
        })
      : await this.lockPage(transaction, target.pageId);
    if (!page) return { status: 'conversation_missing', conversationId };
    if (!page.isActive) {
      return {
        status: 'inactive_page',
        conversationId,
        pageId: target.pageId,
      };
    }
    const conversation = await this.lockVisibleConversation(
      transaction,
      conversationId,
      target.pageId,
    );
    if (!conversation)
      return { status: 'conversation_missing', conversationId };
    if (conversation.assignedAgentId) {
      return {
        status: 'unchanged',
        conversationId,
        pageId: conversation.pageId,
        toAgentId: conversation.assignedAgentId,
        assignmentVersion: conversation.assignmentVersion,
      };
    }
    if (conversation.status !== ConversationStatus.UNASSIGNED) {
      return {
        status: 'inactive_conversation',
        conversationId,
        pageId: conversation.pageId,
      };
    }

    const selection = await this.selectEligibleAgent(
      transaction,
      conversation.pageId,
      null,
    );
    if (!selection.agent) {
      return {
        status: 'no_agent',
        conversationId,
        pageId: conversation.pageId,
      };
    }

    const now = new Date();
    const nextVersion = conversation.assignmentVersion + 1;
    await transaction.conversation.update({
      where: { id: conversationId },
      data: {
        assignedAgentId: selection.agent.agentId,
        status: ConversationStatus.ASSIGNED,
        assignedAt: now,
        assignmentVersion: nextVersion,
      },
    });
    await transaction.conversationAssignment.create({
      data: {
        conversationId,
        toAgentId: selection.agent.agentId,
        assignmentType: AssignmentType.ROUND_ROBIN,
        assignmentVersion: nextVersion,
      },
    });
    await this.ensureReplyDeadlineInTransaction(transaction, {
      conversationId,
      restart: true,
    });
    await this.advanceCursor(
      transaction,
      conversation.pageId,
      selection.agent.agentId,
    );
    await insertRealtimeOutboxEvent(transaction, {
      eventName: 'conversation.assigned',
      conversationId,
      payload: {
        conversationId,
        pageId: conversation.pageId,
        assignedAgentId: selection.agent.agentId,
      },
    });

    return {
      status: 'assigned',
      conversationId,
      pageId: conversation.pageId,
      fromAgentId: null,
      toAgentId: selection.agent.agentId,
      assignmentType: AssignmentType.ROUND_ROBIN,
      assignmentVersion: nextVersion,
    };
  }

  async recoverPageBacklog(
    pageId: string,
    limit = MAX_BACKLOG_PER_PAGE,
  ): Promise<AssignmentChangeEvent[]> {
    return this.prisma.$transaction(async (transaction) => {
      const page = await this.lockPage(transaction, pageId);
      if (!page?.isActive) return [];
      const conversations = await transaction.conversation.findMany({
        where: {
          pageId,
          assignedAgentId: null,
          status: ConversationStatus.UNASSIGNED,
          ...(page.cutoffAt
            ? { messages: { some: { sentAt: { gte: page.cutoffAt } } } }
            : {}),
        },
        orderBy: [{ openedAt: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        take: Math.max(1, Math.min(limit, MAX_BACKLOG_PER_PAGE)),
        select: { id: true },
      });
      const changes: AssignmentChangeEvent[] = [];
      for (const conversation of conversations) {
        const result = await this.assignRoundRobinInTransaction(
          transaction,
          conversation.id,
        );
        if (result.status === 'assigned' && result.pageId) {
          changes.push({
            conversationId: result.conversationId,
            pageId: result.pageId,
            assignedAgentId: result.toAgentId ?? null,
            previousAgentId: null,
            status: ConversationStatus.ASSIGNED,
          });
          continue;
        }
        if (result.status === 'no_agent') break;
      }
      return changes;
    });
  }

  async recoverAllPageBacklogs(
    limitPerPage = MAX_BACKLOG_PER_PAGE,
  ): Promise<AssignmentChangeEvent[]> {
    const pages = await this.prisma.facebookPage.findMany({
      where: { isActive: true },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    const changes: AssignmentChangeEvent[] = [];
    for (const page of pages) {
      changes.push(...(await this.recoverPageBacklog(page.id, limitPerPage)));
    }
    return changes;
  }

  async recoverAgentBacklogs(
    agentId: string,
  ): Promise<AssignmentChangeEvent[]> {
    const memberships = await this.prisma.pageAgent.findMany({
      where: {
        agentId,
        isEnabled: true,
        page: { isActive: true },
      },
      select: { pageId: true },
      orderBy: { pageId: 'asc' },
    });
    const changes: AssignmentChangeEvent[] = [];
    for (const membership of memberships) {
      changes.push(...(await this.recoverPageBacklog(membership.pageId)));
    }
    return changes;
  }

  async isEligibleForConversationRetentionInTransaction(
    transaction: Prisma.TransactionClient,
    input: { pageId: string; agentId: string; pageReadLockHeld?: boolean },
  ): Promise<boolean> {
    const page = input.pageReadLockHeld
      ? await transaction.facebookPage.findUnique({
          where: { id: input.pageId },
          select: { isActive: true, cutoffAt: true },
        })
      : await this.lockPage(transaction, input.pageId);
    if (!page?.isActive) return false;
    const selection = await this.selectEligibleAgent(
      transaction,
      input.pageId,
      null,
      { onlyAgentId: input.agentId },
    );
    return selection.agent?.agentId === input.agentId;
  }

  async reassignReopenedConversationInTransaction(
    transaction: Prisma.TransactionClient,
    input: {
      conversationId: string;
      previousAgentId: string;
      expectedAssignmentVersion: number;
      assignedAt: Date;
      reconsiderPreviousAgent?: boolean;
    },
  ): Promise<AssignmentResult> {
    const target = await transaction.conversation.findUnique({
      where: { id: input.conversationId },
      select: { pageId: true },
    });
    if (!target) {
      return {
        status: 'conversation_missing',
        conversationId: input.conversationId,
      };
    }
    const page = await transaction.facebookPage.findUnique({
      where: { id: target.pageId },
      select: { isActive: true },
    });
    if (!page?.isActive) {
      return {
        status: 'inactive_page',
        conversationId: input.conversationId,
        pageId: target.pageId,
      };
    }
    const conversation = await this.lockVisibleConversation(
      transaction,
      input.conversationId,
      target.pageId,
    );
    if (!conversation) {
      return {
        status: 'conversation_missing',
        conversationId: input.conversationId,
      };
    }
    if (
      conversation.assignedAgentId !== input.previousAgentId ||
      conversation.assignmentVersion !== input.expectedAssignmentVersion ||
      !activeStatuses.includes(conversation.status)
    ) {
      return {
        status: 'stale_assignment',
        conversationId: input.conversationId,
        pageId: conversation.pageId,
        fromAgentId: conversation.assignedAgentId,
        assignmentVersion: conversation.assignmentVersion,
      };
    }

    const selection = await this.selectEligibleAgent(
      transaction,
      conversation.pageId,
      input.reconsiderPreviousAgent ? null : input.previousAgentId,
    );
    const reason = input.reconsiderPreviousAgent
      ? 'REOPEN_RETENTION_EXPIRED'
      : 'REOPEN_AGENT_INELIGIBLE';
    const nextVersion = input.expectedAssignmentVersion + 1;
    await this.cancelOpenDeadline(transaction, conversation.id);
    if (!selection.agent) {
      await transaction.conversation.update({
        where: { id: conversation.id },
        data: {
          assignedAgentId: null,
          status: ConversationStatus.UNASSIGNED,
          assignedAt: null,
          assignmentVersion: nextVersion,
        },
      });
      await transaction.auditLog.create({
        data: {
          action: 'conversation.assignment_revoked',
          resourceType: 'conversation',
          resourceId: conversation.id,
          metadata: {
            agentId: input.previousAgentId,
            reason,
            result: 'unassigned',
          } satisfies Prisma.InputJsonValue,
        },
      });
      await insertRealtimeOutboxEvent(transaction, {
        eventName: 'conversation.reassigned',
        conversationId: conversation.id,
        payload: {
          conversationId: conversation.id,
          pageId: conversation.pageId,
          assignedAgentId: null,
          previousAgentId: input.previousAgentId,
        },
      });
      return {
        status: 'no_agent',
        conversationId: conversation.id,
        pageId: conversation.pageId,
        fromAgentId: input.previousAgentId,
        assignmentVersion: nextVersion,
      };
    }

    await transaction.conversation.update({
      where: { id: conversation.id },
      data: {
        assignedAgentId: selection.agent.agentId,
        status: ConversationStatus.ASSIGNED,
        assignedAt: input.assignedAt,
        assignmentVersion: nextVersion,
      },
    });
    await transaction.conversationAssignment.create({
      data: {
        conversationId: conversation.id,
        fromAgentId: input.previousAgentId,
        toAgentId: selection.agent.agentId,
        assignmentType: AssignmentType.ROUND_ROBIN,
        reason,
        assignmentVersion: nextVersion,
      },
    });
    await this.ensureReplyDeadlineInTransaction(transaction, {
      conversationId: conversation.id,
      restart: true,
    });
    await this.advanceCursor(
      transaction,
      conversation.pageId,
      selection.agent.agentId,
    );
    await insertRealtimeOutboxEvent(transaction, {
      eventName:
        selection.agent.agentId === input.previousAgentId
          ? 'conversation.assigned'
          : 'conversation.reassigned',
      conversationId: conversation.id,
      payload: {
        conversationId: conversation.id,
        pageId: conversation.pageId,
        assignedAgentId: selection.agent.agentId,
        previousAgentId: input.previousAgentId,
      },
    });
    return {
      status: 'assigned',
      conversationId: conversation.id,
      pageId: conversation.pageId,
      fromAgentId: input.previousAgentId,
      toAgentId: selection.agent.agentId,
      assignmentType: AssignmentType.ROUND_ROBIN,
      assignmentVersion: nextVersion,
    };
  }

  async ensureReplyDeadlineInTransaction(
    transaction: Prisma.TransactionClient,
    input: { conversationId: string; restart?: boolean },
  ): Promise<void> {
    const conversation = await transaction.conversation.findUnique({
      where: { id: input.conversationId },
      select: {
        id: true,
        pageId: true,
        assignedAgentId: true,
        assignedAt: true,
        lastHumanReplyAt: true,
        assignmentVersion: true,
        status: true,
        page: { select: { isActive: true, cutoffAt: true } },
      },
    });
    if (
      !conversation ||
      !conversation.assignedAgentId ||
      !activeStatuses.includes(conversation.status) ||
      !conversation.page.isActive
    ) {
      if (conversation)
        await this.cancelOpenDeadline(transaction, input.conversationId);
      return;
    }

    const latestInbound = await transaction.message.findFirst({
      where: {
        conversationId: input.conversationId,
        direction: 'INBOUND',
        ...(conversation.page.cutoffAt
          ? { sentAt: { gte: conversation.page.cutoffAt } }
          : {}),
      },
      orderBy: [{ sentAt: 'desc' }, { id: 'desc' }],
      select: { sentAt: true },
    });
    if (
      !latestInbound ||
      (conversation.lastHumanReplyAt &&
        latestInbound.sentAt <= conversation.lastHumanReplyAt)
    ) {
      if (input.restart) {
        await this.cancelOpenDeadline(transaction, input.conversationId);
      }
      return;
    }

    const existing = await transaction.conversationReplyDeadline.findFirst({
      where: {
        conversationId: input.conversationId,
        state: { in: REPLY_DEADLINE_OPEN_STATES },
      },
      select: { id: true, state: true },
    });
    if (
      existing &&
      (!input.restart || existing.state === ReplyDeadlineState.HANDED_OFF)
    ) {
      return;
    }
    if (input.restart)
      await this.cancelOpenDeadline(transaction, input.conversationId);

    if (!input.restart) {
      const mostRecent = await transaction.conversationReplyDeadline.findFirst({
        where: { conversationId: input.conversationId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: {
          id: true,
          state: true,
          currentOwnerAgentId: true,
          assignmentVersion: true,
          replyDeadlineAt: true,
        },
      });
      if (
        mostRecent?.state === ReplyDeadlineState.CANCELLED &&
        mostRecent.currentOwnerAgentId === conversation.assignedAgentId &&
        mostRecent.assignmentVersion === conversation.assignmentVersion
      ) {
        await transaction.conversationReplyDeadline.update({
          where: { id: mostRecent.id },
          data: {
            state:
              mostRecent.replyDeadlineAt <= new Date()
                ? ReplyDeadlineState.OVERDUE
                : ReplyDeadlineState.ACTIVE,
          },
        });
        return;
      }
    }
    const assignedAt = conversation.assignedAt ?? new Date();
    const replyWaitStartedAt =
      latestInbound && latestInbound.sentAt > assignedAt
        ? latestInbound.sentAt
        : assignedAt;
    const replyDeadlineAt = new Date(
      replyWaitStartedAt.getTime() + this.replyTimeoutHours * 60 * 60 * 1000,
    );
    const deadline = await transaction.conversationReplyDeadline.create({
      data: {
        conversationId: conversation.id,
        pageId: conversation.pageId,
        currentOwnerAgentId: conversation.assignedAgentId,
        assignmentVersion: conversation.assignmentVersion,
        replyWaitStartedAt,
        replyDeadlineAt,
        replyTimeoutHours: this.replyTimeoutHours,
      },
      select: {
        replyWaitStartedAt: true,
        replyDeadlineAt: true,
        replyTimeoutHours: true,
      },
    });
    if (input.restart) {
      const assignment = await transaction.conversationAssignment.findFirst({
        where: {
          conversationId: conversation.id,
          toAgentId: conversation.assignedAgentId,
          assignmentVersion: conversation.assignmentVersion,
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { id: true },
      });
      if (assignment) {
        await transaction.conversationAssignment.update({
          where: { id: assignment.id },
          data: {
            replyWaitStartedAt: deadline.replyWaitStartedAt,
            replyDeadlineAt: deadline.replyDeadlineAt,
            replyTimeoutHours: deadline.replyTimeoutHours,
            assignmentVersion: conversation.assignmentVersion,
          },
        });
      }
    }
  }

  async removePageMemberInTransaction(
    transaction: Prisma.TransactionClient,
    input: {
      pageId: string;
      agentId: string;
      actorUserId: string;
      ipAddress?: string;
      userAgent?: string;
    },
  ): Promise<PageMembershipRemovalResult> {
    const page = await this.lockPage(transaction, input.pageId);
    if (!page) return { removed: false, changes: [] };

    await transaction.$queryRaw`
      SELECT c.id FROM conversations c
      WHERE c.page_id = ${input.pageId}::uuid
        AND c.assigned_agent_id = ${input.agentId}::uuid
        AND c.status IN ('UNASSIGNED', 'ASSIGNED', 'IN_PROGRESS', 'WAITING_CUSTOMER')
      ORDER BY c.id FOR UPDATE OF c
    `;
    const membership = await transaction.pageAgent.findUnique({
      where: {
        pageId_agentId: { pageId: input.pageId, agentId: input.agentId },
      },
      select: { agentId: true },
    });
    if (!membership) return { removed: false, changes: [] };

    await transaction.pageAgent.delete({
      where: {
        pageId_agentId: { pageId: input.pageId, agentId: input.agentId },
      },
    });
    await transaction.auditLog.create({
      data: {
        actorUserId: input.actorUserId,
        action: 'page.agent_removed',
        resourceType: 'facebook_page',
        resourceId: input.pageId,
        ipAddress: input.ipAddress,
        userAgent: input.userAgent,
        metadata: { agentId: input.agentId } satisfies Prisma.InputJsonValue,
      },
    });

    const conversations = await transaction.conversation.findMany({
      where: {
        pageId: input.pageId,
        assignedAgentId: input.agentId,
        status: { in: activeStatuses },
      },
      orderBy: { id: 'asc' },
      select: { id: true },
    });
    const changes: AssignmentChangeEvent[] = [];
    for (const conversation of conversations) {
      const change = await this.requeueOwnedConversation(
        transaction,
        conversation.id,
        input.agentId,
        'PAGE_MEMBERSHIP_REVOKED',
      );
      if (change) changes.push(change);
    }
    return { removed: true, changes };
  }

  async revokeAgentInTransaction(
    transaction: Prisma.TransactionClient,
    agentId: string,
  ): Promise<AssignmentChangeEvent[]> {
    const assignments = await transaction.conversation.findMany({
      where: { assignedAgentId: agentId, status: { in: activeStatuses } },
      select: { pageId: true, id: true },
      orderBy: [{ pageId: 'asc' }, { id: 'asc' }],
    });
    const pageIds = [
      ...new Set(assignments.map(({ pageId }) => pageId)),
    ].sort();
    for (const pageId of pageIds) await this.lockPage(transaction, pageId);
    if (assignments.length) {
      await transaction.$queryRaw`
        SELECT c.id FROM conversations c
        WHERE c.assigned_agent_id = ${agentId}::uuid
          AND c.status IN ('UNASSIGNED', 'ASSIGNED', 'IN_PROGRESS', 'WAITING_CUSTOMER')
        ORDER BY c.page_id, c.id FOR UPDATE OF c
      `;
    }

    const changes: AssignmentChangeEvent[] = [];
    for (const assignment of assignments) {
      const change = await this.requeueOwnedConversation(
        transaction,
        assignment.id,
        agentId,
        'AGENT_DISABLED',
      );
      if (change) changes.push(change);
    }
    return changes;
  }

  async reassignToNextEligibleInTransaction(
    transaction: Prisma.TransactionClient,
    input: TimeoutReassignmentInput,
  ): Promise<AssignmentResult> {
    const target = await transaction.conversation.findUnique({
      where: { id: input.conversationId },
      select: { pageId: true },
    });
    if (!target) {
      return {
        status: 'conversation_missing',
        conversationId: input.conversationId,
      };
    }
    const page = await this.lockPage(transaction, target.pageId);
    if (!page) {
      return {
        status: 'conversation_missing',
        conversationId: input.conversationId,
      };
    }
    if (!page.isActive) {
      return {
        status: 'inactive_page',
        conversationId: input.conversationId,
        pageId: target.pageId,
      };
    }
    const conversation = await this.lockVisibleConversation(
      transaction,
      input.conversationId,
      target.pageId,
    );
    if (!conversation) {
      return {
        status: 'conversation_missing',
        conversationId: input.conversationId,
      };
    }
    if (
      conversation.assignedAgentId !== input.expectedOwnerAgentId ||
      conversation.assignmentVersion !== input.expectedAssignmentVersion ||
      !activeStatuses.includes(conversation.status)
    ) {
      return {
        status: 'stale_assignment',
        conversationId: input.conversationId,
        pageId: conversation.pageId,
        fromAgentId: conversation.assignedAgentId,
        assignmentVersion: conversation.assignmentVersion,
      };
    }

    const sendingAttempts = await transaction.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM message_send_attempts
      WHERE conversation_id = ${input.conversationId}::uuid
        AND status = 'SENDING'
      FOR UPDATE
    `;
    if (sendingAttempts.length) {
      return {
        status: 'send_in_progress',
        conversationId: input.conversationId,
        pageId: conversation.pageId,
        fromAgentId: input.expectedOwnerAgentId,
        assignmentVersion: input.expectedAssignmentVersion,
      };
    }

    const selection = await this.selectEligibleAgent(
      transaction,
      conversation.pageId,
      input.expectedOwnerAgentId,
    );
    if (!selection.agent) {
      return {
        status: 'no_agent',
        conversationId: input.conversationId,
        pageId: conversation.pageId,
      };
    }

    const handoffAt = input.replyHandoffAt ?? new Date();
    const deadlineClaim =
      await transaction.conversationReplyDeadline.updateMany({
        where: {
          id: input.deadlineId,
          conversationId: input.conversationId,
          currentOwnerAgentId: input.expectedOwnerAgentId,
          assignmentVersion: input.expectedAssignmentVersion,
          state: { in: REPLY_DEADLINE_TIMEOUT_STATES },
        },
        data: {
          state: ReplyDeadlineState.HANDED_OFF,
          actualHandoffAt: handoffAt,
        },
      });
    if (deadlineClaim.count !== 1) {
      return {
        status: 'stale_assignment',
        conversationId: input.conversationId,
        pageId: conversation.pageId,
        fromAgentId: input.expectedOwnerAgentId,
        assignmentVersion: input.expectedAssignmentVersion,
      };
    }

    const nextVersion = input.expectedAssignmentVersion + 1;
    await transaction.conversation.update({
      where: { id: input.conversationId },
      data: {
        assignedAgentId: selection.agent.agentId,
        assignedAt: handoffAt,
        assignmentVersion: nextVersion,
      },
    });
    await transaction.conversationAssignment.create({
      data: {
        conversationId: input.conversationId,
        fromAgentId: input.expectedOwnerAgentId,
        toAgentId: selection.agent.agentId,
        assignmentType: AssignmentType.AUTO_REASSIGN,
        reason: 'REPLY_TIMEOUT',
        replyWaitStartedAt: input.replyWaitStartedAt,
        replyDeadlineAt: input.replyDeadlineAt,
        replyHandoffAt: handoffAt,
        replyTimeoutHours: input.replyTimeoutHours,
        assignmentVersion: input.expectedAssignmentVersion,
      },
    });
    await this.advanceCursor(
      transaction,
      conversation.pageId,
      selection.agent.agentId,
    );
    await insertRealtimeOutboxEvent(transaction, {
      eventName: 'conversation.reassigned',
      conversationId: input.conversationId,
      payload: {
        conversationId: input.conversationId,
        pageId: conversation.pageId,
        assignedAgentId: selection.agent.agentId,
        previousAgentId: input.expectedOwnerAgentId,
      },
    });
    return {
      status: 'assigned',
      conversationId: input.conversationId,
      pageId: conversation.pageId,
      fromAgentId: input.expectedOwnerAgentId,
      toAgentId: selection.agent.agentId,
      assignmentType: AssignmentType.AUTO_REASSIGN,
      assignmentVersion: nextVersion,
    };
  }

  manualAssign(input: {
    conversationId: string;
    agentId: string;
    actorUserId: string;
    reason?: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<AssignmentResult> {
    return this.prisma.$transaction(async (transaction) => {
      const target = await transaction.conversation.findUnique({
        where: { id: input.conversationId },
        select: { pageId: true },
      });
      if (!target)
        return {
          status: 'conversation_missing',
          conversationId: input.conversationId,
        };
      const page = await this.lockPage(transaction, target.pageId);
      if (!page)
        return {
          status: 'conversation_missing',
          conversationId: input.conversationId,
        };
      if (!page.isActive)
        return {
          status: 'inactive_page',
          conversationId: input.conversationId,
          pageId: target.pageId,
        };
      const conversation = await this.lockVisibleConversation(
        transaction,
        input.conversationId,
        target.pageId,
      );
      if (!conversation)
        return {
          status: 'conversation_missing',
          conversationId: input.conversationId,
        };
      if (!activeStatuses.includes(conversation.status)) {
        return {
          status: 'inactive_conversation',
          conversationId: input.conversationId,
          pageId: conversation.pageId,
        };
      }
      await transaction.$queryRaw<Array<{ agent_id: string }>>`
        SELECT agent_id FROM page_agents
        WHERE page_id = ${conversation.pageId}::uuid AND agent_id = ${input.agentId}::uuid
        FOR UPDATE
      `;
      const membership = await transaction.pageAgent.findUnique({
        where: {
          pageId_agentId: {
            pageId: conversation.pageId,
            agentId: input.agentId,
          },
        },
        include: {
          agent: {
            include: { user: { select: { isActive: true, role: true } } },
          },
        },
      });
      if (
        !membership?.isEnabled ||
        !membership.agent.user.isActive ||
        membership.agent.user.role !== 'AGENT'
      ) {
        return {
          status: 'invalid_agent',
          conversationId: input.conversationId,
          pageId: conversation.pageId,
        };
      }
      if (conversation.assignedAgentId === input.agentId) {
        return {
          status: 'unchanged',
          conversationId: input.conversationId,
          pageId: conversation.pageId,
          fromAgentId: input.agentId,
          toAgentId: input.agentId,
          assignmentVersion: conversation.assignmentVersion,
        };
      }

      const now = new Date();
      const nextVersion = conversation.assignmentVersion + 1;
      await transaction.conversation.update({
        where: { id: input.conversationId },
        data: {
          assignedAgentId: input.agentId,
          status:
            conversation.status === ConversationStatus.UNASSIGNED
              ? ConversationStatus.ASSIGNED
              : conversation.status,
          assignedAt: now,
          assignmentVersion: nextVersion,
        },
      });
      // Supervisor assignment intentionally overrides both workload ceilings;
      // the target must still be an active member of this active Page.
      await transaction.conversationAssignment.create({
        data: {
          conversationId: input.conversationId,
          fromAgentId: conversation.assignedAgentId,
          toAgentId: input.agentId,
          assignmentType: AssignmentType.MANUAL,
          assignedByUserId: input.actorUserId,
          reason: input.reason,
          assignmentVersion: nextVersion,
        },
      });
      await this.ensureReplyDeadlineInTransaction(transaction, {
        conversationId: input.conversationId,
        restart: true,
      });
      await transaction.auditLog.create({
        data: {
          actorUserId: input.actorUserId,
          action: 'conversation.manually_assigned',
          resourceType: 'conversation',
          resourceId: input.conversationId,
          ipAddress: input.ipAddress,
          userAgent: input.userAgent,
          metadata: {
            fromAgentId: conversation.assignedAgentId,
            toAgentId: input.agentId,
            reason: input.reason,
          } satisfies Prisma.InputJsonValue,
        },
      });
      await insertRealtimeOutboxEvent(transaction, {
        eventName: conversation.assignedAgentId
          ? 'conversation.reassigned'
          : 'conversation.assigned',
        conversationId: input.conversationId,
        payload: {
          conversationId: input.conversationId,
          pageId: conversation.pageId,
          assignedAgentId: input.agentId,
          previousAgentId: conversation.assignedAgentId,
          actorUserId: input.actorUserId,
        },
      });
      return {
        status: 'assigned',
        conversationId: input.conversationId,
        pageId: conversation.pageId,
        fromAgentId: conversation.assignedAgentId,
        toAgentId: input.agentId,
        assignmentType: AssignmentType.MANUAL,
        assignmentVersion: nextVersion,
      };
    });
  }

  private async requeueOwnedConversation(
    transaction: Prisma.TransactionClient,
    conversationId: string,
    previousAgentId: string,
    reason: 'PAGE_MEMBERSHIP_REVOKED' | 'AGENT_DISABLED',
  ): Promise<AssignmentChangeEvent | null> {
    const conversation = await transaction.conversation.findUnique({
      where: { id: conversationId },
      select: {
        id: true,
        pageId: true,
        status: true,
        assignedAgentId: true,
        assignmentVersion: true,
      },
    });
    if (
      !conversation ||
      conversation.assignedAgentId !== previousAgentId ||
      !activeStatuses.includes(conversation.status)
    ) {
      return null;
    }

    const page = await transaction.facebookPage.findUnique({
      where: { id: conversation.pageId },
      select: { isActive: true },
    });
    const selection = page?.isActive
      ? await this.selectEligibleAgent(
          transaction,
          conversation.pageId,
          previousAgentId,
        )
      : { agent: null, routingState: null };
    const nextVersion = conversation.assignmentVersion + 1;

    if (selection.agent) {
      await transaction.conversation.update({
        where: { id: conversationId },
        data: {
          assignedAgentId: selection.agent.agentId,
          assignedAt: new Date(),
          assignmentVersion: nextVersion,
        },
      });
      await transaction.conversationAssignment.create({
        data: {
          conversationId,
          fromAgentId: previousAgentId,
          toAgentId: selection.agent.agentId,
          assignmentType: AssignmentType.ROUND_ROBIN,
          reason,
          assignmentVersion: nextVersion,
        },
      });
      await this.ensureReplyDeadlineInTransaction(transaction, {
        conversationId,
        restart: true,
      });
      await this.advanceCursor(
        transaction,
        conversation.pageId,
        selection.agent.agentId,
      );
      await insertRealtimeOutboxEvent(transaction, {
        eventName: 'conversation.reassigned',
        conversationId,
        payload: {
          conversationId,
          pageId: conversation.pageId,
          assignedAgentId: selection.agent.agentId,
          previousAgentId,
        },
      });
      return {
        conversationId,
        pageId: conversation.pageId,
        assignedAgentId: selection.agent.agentId,
        previousAgentId,
        status: conversation.status,
      };
    }

    await this.cancelOpenDeadline(transaction, conversationId);
    await transaction.conversation.update({
      where: { id: conversationId },
      data: {
        assignedAgentId: null,
        status: ConversationStatus.UNASSIGNED,
        assignedAt: null,
        assignmentVersion: nextVersion,
      },
    });
    await transaction.auditLog.create({
      data: {
        action: 'conversation.assignment_revoked',
        resourceType: 'conversation',
        resourceId: conversationId,
        metadata: {
          agentId: previousAgentId,
          reason,
          result: 'unassigned',
        } satisfies Prisma.InputJsonValue,
      },
    });
    await insertRealtimeOutboxEvent(transaction, {
      eventName: 'conversation.reassigned',
      conversationId,
      payload: {
        conversationId,
        pageId: conversation.pageId,
        assignedAgentId: null,
        previousAgentId,
      },
    });
    return {
      conversationId,
      pageId: conversation.pageId,
      assignedAgentId: null,
      previousAgentId,
      status: ConversationStatus.UNASSIGNED,
    };
  }

  private async selectEligibleAgent(
    transaction: Prisma.TransactionClient,
    pageId: string,
    excludedAgentId: string | null,
    options: { onlyAgentId?: string } = {},
  ): Promise<{
    agent: RoundRobinCandidate | null;
    routingState: { lastAssignedAgentId: string | null };
  }> {
    await transaction.routingState.upsert({
      where: { pageId },
      create: { pageId },
      update: {},
    });
    await transaction.$queryRaw<Array<{ page_id: string }>>`
      SELECT page_id FROM routing_state WHERE page_id = ${pageId}::uuid FOR UPDATE
    `;
    const routingState = await transaction.routingState.findUniqueOrThrow({
      where: { pageId },
      select: { lastAssignedAgentId: true },
    });

    await transaction.$queryRaw`
      SELECT agent_id FROM page_agents
      WHERE page_id = ${pageId}::uuid
      ORDER BY agent_id FOR UPDATE
    `;
    // Shared profile locks serialize global capacity decisions across Pages.
    await transaction.$queryRaw`
      SELECT ap.user_id FROM agent_profiles ap
      JOIN page_agents pa ON pa.agent_id = ap.user_id
      WHERE pa.page_id = ${pageId}::uuid
      ORDER BY ap.user_id FOR UPDATE OF ap
    `;

    const [memberships, workloads, pageWorkloads] = await Promise.all([
      transaction.pageAgent.findMany({
        where: {
          pageId,
          ...(options.onlyAgentId ? { agentId: options.onlyAgentId } : {}),
        },
        include: {
          agent: {
            include: {
              user: { select: { id: true, role: true, isActive: true } },
            },
          },
        },
      }),
      transaction.conversation.groupBy({
        by: ['assignedAgentId'],
        where: {
          assignedAgentId: { not: null },
          status: { in: activeStatuses },
          page: { isActive: true },
        },
        _count: { _all: true },
      }),
      transaction.conversation.groupBy({
        by: ['assignedAgentId'],
        where: {
          pageId,
          assignedAgentId: { not: null },
          status: { in: activeStatuses },
        },
        _count: { _all: true },
      }),
    ]);
    const workloadByAgent = new Map(
      workloads.map((row) => [row.assignedAgentId, row._count._all]),
    );
    const pageWorkloadByAgent = new Map(
      pageWorkloads.map((row) => [row.assignedAgentId, row._count._all]),
    );
    const candidates: RoundRobinCandidate[] = memberships.map((membership) => ({
      agentId: membership.agent.user.id,
      isActive: membership.agent.user.isActive,
      isAgent: membership.agent.user.role === 'AGENT',
      isPageMember: true,
      membershipEnabled: membership.isEnabled,
      acceptingConversations: membership.agent.acceptingConversations,
      presenceStatus: membership.agent.presenceStatus,
      lastSeenAt: membership.agent.lastSeenAt,
      globalActiveWorkload: workloadByAgent.get(membership.agent.user.id) ?? 0,
      maxGlobalActiveConversations: membership.agent.maxActiveConversations,
      pageActiveWorkload:
        pageWorkloadByAgent.get(membership.agent.user.id) ?? 0,
      maxPageActiveConversations: membership.maxActiveConversations,
    }));
    return {
      routingState,
      agent: selectRoundRobinAgent(
        candidates,
        routingState.lastAssignedAgentId,
        {
          now: new Date(),
          presenceFreshnessMs: this.presenceFreshnessMs,
          excludeAgentId: excludedAgentId,
        },
      ),
    };
  }

  private async advanceCursor(
    transaction: Prisma.TransactionClient,
    pageId: string,
    agentId: string,
  ): Promise<void> {
    await transaction.routingState.update({
      where: { pageId },
      data: {
        lastAssignedAgentId: agentId,
        version: { increment: 1 },
      },
    });
  }

  private async lockPage(
    transaction: Prisma.TransactionClient,
    pageId: string,
  ): Promise<{ isActive: boolean; cutoffAt: Date | null } | null> {
    const rows = await transaction.$queryRaw<
      Array<{ is_active: boolean; cutoff_at: Date | null }>
    >`
      SELECT is_active, cutoff_at FROM facebook_pages
      WHERE id = ${pageId}::uuid FOR UPDATE
    `;
    const page = rows[0];
    return page ? { isActive: page.is_active, cutoffAt: page.cutoff_at } : null;
  }

  private async lockVisibleConversation(
    transaction: Prisma.TransactionClient,
    conversationId: string,
    pageId: string,
  ) {
    const rows = await transaction.$queryRaw<Array<{ id: string }>>`
      SELECT c.id FROM conversations c
      WHERE c.id = ${conversationId}::uuid
        AND c.page_id = ${pageId}::uuid
        AND EXISTS (
          SELECT 1 FROM facebook_pages p
          WHERE p.id = c.page_id AND p.is_active = TRUE
            AND (p.cutoff_at IS NULL OR EXISTS (
              SELECT 1 FROM messages m
              WHERE m.conversation_id = c.id AND m.sent_at >= p.cutoff_at
            ))
        )
      FOR UPDATE OF c
    `;
    if (!rows.length) return null;
    return transaction.conversation.findUniqueOrThrow({
      where: { id: conversationId },
      select: {
        id: true,
        pageId: true,
        assignedAgentId: true,
        status: true,
        assignmentVersion: true,
      },
    });
  }

  private async cancelOpenDeadline(
    transaction: Prisma.TransactionClient,
    conversationId: string,
  ): Promise<void> {
    await transaction.conversationReplyDeadline.updateMany({
      where: {
        conversationId,
        state: { in: REPLY_DEADLINE_OPEN_STATES },
      },
      data: { state: ReplyDeadlineState.CANCELLED },
    });
  }
}
