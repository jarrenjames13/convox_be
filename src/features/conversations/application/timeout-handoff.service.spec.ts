import { ReplyDeadlineState } from '@prisma/client';
import { PrismaService } from '../../../core/database/prisma.service';
import type { RealtimePublisher } from '../../../core/realtime/realtime-publisher.port';
import { PrismaAssignmentRepository } from '../../assignments/infrastructure/persistence/prisma-assignment.repository';
import { TimeoutHandoffService } from './timeout-handoff.service';

describe('TimeoutHandoffService', () => {
  it('uses the due deadline ID and relies on the source transaction for events', async () => {
    const { service, assignments, deadlineRows, prismaMock } = makeHarness();
    assignments.reassignToNextEligibleInTransaction.mockResolvedValue({
      status: 'assigned',
      conversationId: 'conversation-1',
      pageId: 'page-1',
      fromAgentId: 'agent-a',
      toAgentId: 'agent-b',
    });

    await expect(service.processDueDeadlines()).resolves.toEqual({
      scanned: 1,
      handedOff: 1,
      overdue: 0,
      sendInProgress: 0,
      stale: 0,
    });
    expect(
      assignments.reassignToNextEligibleInTransaction,
    ).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        conversationId: 'conversation-1',
        expectedOwnerAgentId: 'agent-a',
        expectedAssignmentVersion: 7,
        deadlineId: 'deadline-1',
      }),
    );
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(deadlineRows.updateMany).not.toHaveBeenCalled();
  });

  it('marks a due deadline overdue when no eligible agent is available', async () => {
    const { service, assignments, deadlineRows } = makeHarness();
    assignments.reassignToNextEligibleInTransaction.mockResolvedValue({
      status: 'no_agent',
      conversationId: 'conversation-1',
    });

    await expect(service.processDueDeadlines()).resolves.toMatchObject({
      overdue: 1,
      handedOff: 0,
    });
    expect(deadlineRows.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'deadline-1',
        conversationId: 'conversation-1',
        currentOwnerAgentId: 'agent-a',
        assignmentVersion: 7,
        state: { in: [ReplyDeadlineState.ACTIVE, ReplyDeadlineState.OVERDUE] },
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        replyDeadlineAt: { lte: expect.any(Date) },
      },
      data: { state: ReplyDeadlineState.OVERDUE },
    });
  });

  it('leaves the deadline untouched while a human send is in progress', async () => {
    const { service, assignments, deadlineRows } = makeHarness();
    assignments.reassignToNextEligibleInTransaction.mockResolvedValue({
      status: 'send_in_progress',
      conversationId: 'conversation-1',
    });

    await expect(service.processDueDeadlines()).resolves.toMatchObject({
      sendInProgress: 1,
      handedOff: 0,
      overdue: 0,
    });
    expect(deadlineRows.updateMany).not.toHaveBeenCalled();
  });
});

function makeHarness() {
  const deadline = {
    id: 'deadline-1',
    conversationId: 'conversation-1',
    pageId: 'page-1',
    currentOwnerAgentId: 'agent-a',
    assignmentVersion: 7,
    replyWaitStartedAt: new Date('2026-11-26T00:00:00.000Z'),
    replyDeadlineAt: new Date('2026-11-27T00:00:00.000Z'),
    replyTimeoutHours: 24,
  };
  const deadlineRows = {
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  };
  const transaction = { conversationReplyDeadline: deadlineRows };
  const prismaMock = {
    conversationReplyDeadline: {
      findMany: jest.fn().mockResolvedValue([deadline]),
    },
    $transaction: jest.fn((callback: (tx: unknown) => unknown) =>
      callback(transaction),
    ),
  };
  const assignments = {
    reassignToNextEligibleInTransaction: jest.fn(),
  };
  const realtime = { wakeOutboxRelay: jest.fn().mockResolvedValue(undefined) };
  const service = new TimeoutHandoffService(
    prismaMock as unknown as PrismaService,
    assignments as unknown as PrismaAssignmentRepository,
    realtime as unknown as RealtimePublisher,
  );
  return {
    service,
    deadlineRows,
    assignments,
    prismaMock,
    realtime,
  };
}
