import { Inject, Injectable } from '@nestjs/common';
import { ConversationStatus, ReplyDeadlineState } from '@prisma/client';
import { PrismaService } from '../../../core/database/prisma.service';
import { REALTIME_PUBLISHER } from '../../../core/realtime/realtime-publisher.port';
import type { RealtimePublisher } from '../../../core/realtime/realtime-publisher.port';
import { PrismaAssignmentRepository } from '../../assignments/infrastructure/persistence/prisma-assignment.repository';

const activeConversationStatuses = [
  ConversationStatus.UNASSIGNED,
  ConversationStatus.ASSIGNED,
  ConversationStatus.IN_PROGRESS,
  ConversationStatus.WAITING_CUSTOMER,
];
const openDeadlineStates = [
  ReplyDeadlineState.ACTIVE,
  ReplyDeadlineState.OVERDUE,
];

@Injectable()
export class TimeoutHandoffService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly assignments: PrismaAssignmentRepository,
    @Inject(REALTIME_PUBLISHER) private readonly realtime: RealtimePublisher,
  ) {}

  processDueDeadlines(limit?: number) {
    return this.reconcileDueDeadlines(limit);
  }

  async reconcileDueDeadlines(
    limit = 100,
    now = new Date(),
  ): Promise<{
    scanned: number;
    handedOff: number;
    overdue: number;
    sendInProgress: number;
    stale: number;
  }> {
    const due = await this.prisma.conversationReplyDeadline.findMany({
      where: {
        state: { in: openDeadlineStates },
        replyDeadlineAt: { lte: now },
        page: { isActive: true },
        conversation: { status: { in: activeConversationStatuses } },
      },
      orderBy: [{ replyDeadlineAt: 'asc' }, { id: 'asc' }],
      take: Math.max(1, Math.min(limit, 500)),
      select: {
        id: true,
        conversationId: true,
        pageId: true,
        currentOwnerAgentId: true,
        assignmentVersion: true,
        replyWaitStartedAt: true,
        replyDeadlineAt: true,
        replyTimeoutHours: true,
      },
    });

    const totals = {
      scanned: due.length,
      handedOff: 0,
      overdue: 0,
      sendInProgress: 0,
      stale: 0,
    };
    for (const deadline of due) {
      const result = await this.prisma.$transaction(async (transaction) => {
        const outcome =
          await this.assignments.reassignToNextEligibleInTransaction(
            transaction,
            {
              conversationId: deadline.conversationId,
              expectedOwnerAgentId: deadline.currentOwnerAgentId,
              expectedAssignmentVersion: deadline.assignmentVersion,
              deadlineId: deadline.id,
              replyWaitStartedAt: deadline.replyWaitStartedAt,
              replyDeadlineAt: deadline.replyDeadlineAt,
              replyTimeoutHours: deadline.replyTimeoutHours,
              replyHandoffAt: now,
            },
          );
        if (outcome.status === 'no_agent') {
          await transaction.conversationReplyDeadline.updateMany({
            where: {
              id: deadline.id,
              conversationId: deadline.conversationId,
              currentOwnerAgentId: deadline.currentOwnerAgentId,
              assignmentVersion: deadline.assignmentVersion,
              state: { in: openDeadlineStates },
              replyDeadlineAt: { lte: now },
            },
            data: { state: ReplyDeadlineState.OVERDUE },
          });
        }
        return outcome;
      });

      if (result.status === 'assigned' && result.pageId && result.toAgentId) {
        totals.handedOff += 1;
      } else if (result.status === 'no_agent') {
        totals.overdue += 1;
      } else if (result.status === 'send_in_progress') {
        totals.sendInProgress += 1;
      } else {
        totals.stale += 1;
      }
    }
    await this.realtime.wakeOutboxRelay?.();
    return totals;
  }
}
