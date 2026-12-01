import type { Prisma } from '@prisma/client';
import { insertRealtimeOutboxEvent } from './realtime-outbox.helper';

describe('insertRealtimeOutboxEvent', () => {
  it('takes the transaction lock before inserting a non-message event', async () => {
    const queryRaw = jest.fn().mockResolvedValue([{ locked: 1 }]);
    const create = jest.fn().mockResolvedValue({ id: 1n });
    const transaction = {
      $queryRaw: queryRaw,
      realtimeEventOutbox: { create },
    } as unknown as Prisma.TransactionClient;

    await insertRealtimeOutboxEvent(transaction, {
      eventName: 'conversation.reassigned',
      conversationId: 'conversation-1',
      payload: {
        conversationId: 'conversation-1',
        pageId: 'page-1',
        assignedAgentId: 'agent-new',
        previousAgentId: 'agent-old',
        optional: undefined,
      },
    });

    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith({
      data: {
        eventName: 'conversation.reassigned',
        conversationId: 'conversation-1',
        payload: {
          conversationId: 'conversation-1',
          pageId: 'page-1',
          assignedAgentId: 'agent-new',
          previousAgentId: 'agent-old',
        },
      },
    });
  });

  it('does not insert if the transaction lock query fails', async () => {
    const create = jest.fn();
    const transaction = {
      $queryRaw: jest.fn().mockRejectedValue(new Error('lock failed')),
      realtimeEventOutbox: { create },
    } as unknown as Prisma.TransactionClient;

    await expect(
      insertRealtimeOutboxEvent(transaction, {
        eventName: 'conversation.assigned',
        conversationId: 'conversation-1',
        payload: { conversationId: 'conversation-1' },
      }),
    ).rejects.toThrow('lock failed');
    expect(create).not.toHaveBeenCalled();
  });
});
