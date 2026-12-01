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
    const publishMessageSent = jest.fn().mockResolvedValue(undefined);
    const realtime = {
      publishConversationCreated,
      publishConversationAssigned,
      publishMessageReceived,
      publishMessageSent,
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
    expect(publishMessageSent).toHaveBeenCalledWith({
      conversationId: 'conversation-1',
      pageId: 'page-1',
      assignedAgentId: null,
      message: result.message,
    });
    expect(publishMessageReceived).not.toHaveBeenCalled();
  });

  it('publishes an app echo that reconciled an attempt as an agent send', async () => {
    const processPageMessage = jest.fn().mockResolvedValue({
      duplicate: false,
      conversationId: 'conversation-1',
      pageId: 'page-1',
      assignedAgentId: 'agent-1',
      actorUserId: 'agent-1',
      reconciledSend: true,
      createdConversation: false,
      assigned: false,
      message: {
        id: 'message-1',
        direction: 'OUTBOUND',
        senderType: 'AGENT',
        content: 'Hello',
        messageType: 'TEXT',
        sentAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    });
    const repository = {
      processMessage: jest.fn(),
      processPageMessage,
    } as unknown as IncomingMessageRepository;
    const publishMessageSent = jest.fn().mockResolvedValue(undefined);
    const publishMessageReceived = jest.fn().mockResolvedValue(undefined);
    const realtime = {
      publishConversationCreated: jest.fn().mockResolvedValue(undefined),
      publishConversationAssigned: jest.fn().mockResolvedValue(undefined),
      publishConversationReassigned: jest.fn().mockResolvedValue(undefined),
      publishConversationStatusChanged: jest.fn().mockResolvedValue(undefined),
      publishMessageReceived,
      publishMessageSent,
    } as unknown as RealtimePublisher;
    const processor = new IncomingMessageProcessor(repository, realtime);

    await processor.process({
      pageMetaId: 'meta-page-1',
      metaMessageId: 'meta-echo-1',
      senderPsid: 'customer-1',
      timestamp: '2026-01-01T00:00:00.000Z',
      direction: 'OUTBOUND',
      senderType: 'PAGE',
      isMetaEcho: true,
      metaAppId: '123456789',
      content: 'Hello',
      messageType: 'TEXT',
    });

    expect(publishMessageSent).toHaveBeenCalledWith({
      conversationId: 'conversation-1',
      pageId: 'page-1',
      assignedAgentId: 'agent-1',
      actorUserId: 'agent-1',
      message: {
        id: 'message-1',
        direction: 'OUTBOUND',
        senderType: 'AGENT',
        content: 'Hello',
        messageType: 'TEXT',
        sentAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    });
    expect(publishMessageReceived).not.toHaveBeenCalled();
  });

  it('does not enqueue a second message event after the repository committed it', async () => {
    const processMessage = jest.fn().mockResolvedValue({
      duplicate: false,
      conversationId: 'conversation-1',
      pageId: 'page-1',
      assignedAgentId: 'agent-1',
      previousAgentId: 'agent-old',
      createdConversation: true,
      assigned: true,
      statusChanged: true,
      messageEventPersisted: true,
      conversationCreatedEventPersisted: true,
      assignmentEventPersisted: true,
      statusEventPersisted: true,
      message: {
        id: 'message-1',
        direction: 'INBOUND',
        senderType: 'CUSTOMER',
        content: 'Hello',
        messageType: 'TEXT',
        sentAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    });
    const repository = {
      processMessage,
      processPageMessage: jest.fn(),
    } as unknown as IncomingMessageRepository;
    const publishConversationCreated = jest.fn().mockResolvedValue(undefined);
    const publishConversationAssigned = jest.fn().mockResolvedValue(undefined);
    const publishConversationReassigned = jest
      .fn()
      .mockResolvedValue(undefined);
    const publishConversationStatusChanged = jest
      .fn()
      .mockResolvedValue(undefined);
    const publishMessageReceived = jest.fn().mockResolvedValue(undefined);
    const realtime = {
      publishConversationCreated,
      publishConversationAssigned,
      publishConversationReassigned,
      publishConversationStatusChanged,
      publishMessageReceived,
      publishMessageSent: jest.fn().mockResolvedValue(undefined),
    } as unknown as RealtimePublisher;
    const processor = new IncomingMessageProcessor(repository, realtime);

    await processor.process({
      pageMetaId: 'meta-page-1',
      metaMessageId: 'meta-message-1',
      senderPsid: 'customer-1',
      timestamp: '2026-01-01T00:00:00.000Z',
      direction: 'INBOUND',
      senderType: 'CUSTOMER',
      content: 'Hello',
      messageType: 'TEXT',
    });

    expect(publishConversationCreated).not.toHaveBeenCalled();
    expect(publishConversationAssigned).not.toHaveBeenCalled();
    expect(publishConversationReassigned).not.toHaveBeenCalled();
    expect(publishConversationStatusChanged).not.toHaveBeenCalled();
    expect(publishMessageReceived).not.toHaveBeenCalled();
  });
});
