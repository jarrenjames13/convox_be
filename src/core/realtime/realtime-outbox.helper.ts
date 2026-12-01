import { Prisma } from '@prisma/client';

export type RealtimeOutboxEventName =
  | 'conversation.created'
  | 'conversation.assigned'
  | 'conversation.reassigned'
  | 'conversation.status_changed'
  | 'message.received'
  | 'message.sent'
  | 'agent.presence_changed';

export interface RealtimeOutboxEventInput {
  eventName: RealtimeOutboxEventName;
  conversationId: string | null;
  payload: object;
}

/**
 * Inserts a durable realtime event in the caller's source transaction.
 * The transaction advisory lock makes outbox IDs follow commit order, so a
 * relay's high-water cursor cannot skip a lower ID that commits later.
 */
export async function insertRealtimeOutboxEvent(
  transaction: Prisma.TransactionClient,
  input: RealtimeOutboxEventInput,
): Promise<void> {
  await transaction.$queryRaw<Array<{ locked: number }>>`
    WITH outbox_lock AS MATERIALIZED (
      SELECT pg_advisory_xact_lock(
        hashtextextended('convox-realtime-event-outbox', 0)
      ) AS acquired
    )
    SELECT 1 AS locked FROM outbox_lock
  `;
  await transaction.realtimeEventOutbox.create({
    data: {
      eventName: input.eventName,
      conversationId: input.conversationId,
      payload: toInputJson(input.payload),
    },
  });
}

function toInputJson(value: object): Prisma.InputJsonValue {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined),
  );
}
