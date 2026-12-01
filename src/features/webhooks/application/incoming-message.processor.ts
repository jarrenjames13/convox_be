import { Inject, Injectable } from '@nestjs/common';
import { REALTIME_PUBLISHER } from '../../../core/realtime/realtime-publisher.port';
import type { RealtimePublisher } from '../../../core/realtime/realtime-publisher.port';
import { INCOMING_MESSAGE_REPOSITORY } from './incoming-message-repository.port';
import type {
  IncomingMessageRepository,
  NormalizedIncomingMessage,
} from './incoming-message-repository.port';

@Injectable()
export class IncomingMessageProcessor {
  constructor(
    @Inject(INCOMING_MESSAGE_REPOSITORY)
    private readonly repository: IncomingMessageRepository,
    @Inject(REALTIME_PUBLISHER)
    private readonly realtime: RealtimePublisher,
  ) {}

  async process(message: NormalizedIncomingMessage): Promise<void> {
    const result =
      message.direction === 'OUTBOUND' || message.senderType === 'PAGE'
        ? await this.repository.processPageMessage(message)
        : await this.repository.processMessage(message);
    if (result.duplicate) return;

    const conversationEvent = {
      conversationId: result.conversationId,
      pageId: result.pageId,
      assignedAgentId: result.assignedAgentId,
      ...(result.actorUserId ? { actorUserId: result.actorUserId } : {}),
    };
    if (
      result.createdConversation &&
      !result.conversationCreatedEventPersisted
    ) {
      await this.realtime.publishConversationCreated(conversationEvent);
    }
    if (!result.assignmentEventPersisted) {
      if (result.previousAgentId) {
        await this.realtime.publishConversationReassigned({
          ...conversationEvent,
          previousAgentId: result.previousAgentId,
        });
      } else if (result.assigned) {
        await this.realtime.publishConversationAssigned(conversationEvent);
      }
    }
    if (result.statusChanged && !result.statusEventPersisted) {
      await this.realtime.publishConversationStatusChanged({
        ...conversationEvent,
        status: 'IN_PROGRESS',
      });
    }
    if (!result.messageEventPersisted) {
      if (result.reconciledSend || result.message.direction === 'OUTBOUND') {
        await this.realtime.publishMessageSent({
          ...conversationEvent,
          message: result.message,
        });
      } else {
        await this.realtime.publishMessageReceived({
          ...conversationEvent,
          message: result.message,
        });
      }
    }
    await this.realtime.wakeOutboxRelay?.();
  }
}
