import { IncomingMessageProcessor } from './incoming-message.processor';
import type { IncomingMessageRepository } from './incoming-message-repository.port';
import type { RealtimePublisher } from '../../../core/realtime/realtime-publisher.port';

describe('IncomingMessageProcessor', () => {
  it('stores Page echoes on the outbound timeline without routing them as customer messages', async () => {
    const result = {
      duplicate: false as const,
      conversationId: 'conversation-1',
      pageId: 'page-1',
      assignedAgentId: null,
      message: {
        id: 'message-1',
        direction: 'OUTBOUND' as const,
        senderType: 'PAGE' as const,
        content: 'Hello',
        messageType: 'TEXT' as const,
        sentAt: new Date('2026-01-01T00:00:00.000Z'),
      },
      createdConversation: true,
      assigned: false,
    };
    const processMessage = jest.fn();
    const processPageMessage = jest.fn().mockResolvedValue(result);
    const repository = {
      processMessage,
      processPageMessage,
    } as unknown as IncomingMessageRepository;
    const publishConversationCreated = jest.fn().mockResolvedValue(undefined);
    const publishConversationAssigned = jest.fn().mockResolvedValue(undefined);
    const publishMessageReceived = jest.fn().mockResolvedValue(undefined);
    const realtime = {
      publishConversationCreated,
      publishConversationAssigned,
      publishMessageReceived,
    } as unknown as RealtimePublisher;
    const processor = new IncomingMessageProcessor(repository, realtime);

    await processor.process({
      pageMetaId: 'meta-page-1',
      metaMessageId: 'meta-message-1',
      senderPsid: 'customer-1',
      timestamp: '2026-01-01T00:00:00.000Z',
      direction: 'OUTBOUND',
      senderType: 'PAGE',
      content: 'Hello',
      messageType: 'TEXT',
    });

    expect(processPageMessage).toHaveBeenCalledTimes(1);
    expect(processMessage).not.toHaveBeenCalled();
    expect(publishConversationAssigned).not.toHaveBeenCalled();
    expect(publishMessageReceived).toHaveBeenCalledWith({
      conversationId: 'conversation-1',
      pageId: 'page-1',
      assignedAgentId: null,
      message: result.message,
    });
  });
});
