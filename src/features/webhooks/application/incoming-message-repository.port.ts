import { MessageType } from '@prisma/client';

export const INCOMING_MESSAGE_REPOSITORY = Symbol(
  'INCOMING_MESSAGE_REPOSITORY',
);

export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export interface NormalizedIncomingMessage {
  pageMetaId: string;
  metaMessageId: string;
  senderPsid: string;
  timestamp: string;
  direction?: 'INBOUND' | 'OUTBOUND';
  senderType?: 'CUSTOMER' | 'PAGE';
  /** Present only when Meta identifies this as a Page echo from this app. */
  isMetaEcho?: boolean;
  metaAppId?: string;
  content: string | null;
  messageType: MessageType;
  metadata?: JsonValue;
}

export const WEBHOOK_RECEIPT_REPOSITORY = Symbol('WEBHOOK_RECEIPT_REPOSITORY');

export interface WebhookEventReceiptSummary {
  id: string;
  metaMessageId: string;
  eventTimestamp: Date;
  status: string;
  attempts: number;
  lastErrorCode: string | null;
  receivedAt: Date;
}

export interface ClaimedWebhookReceipt {
  message: NormalizedIncomingMessage;
  attempt: number;
}

export interface WebhookReceiptRepository {
  record(message: NormalizedIncomingMessage): Promise<{
    id: string;
    shouldQueue: boolean;
  }>;
  listPending(limit: number): Promise<string[]>;
  recoverStale(): Promise<void>;
  claimForQueue(id: string): Promise<boolean>;
  getForProcessing(id: string): Promise<ClaimedWebhookReceipt | null>;
  markPending(id: string): Promise<void>;
  markProcessed(input: { id: string; attempt: number }): Promise<void>;
  markFailure(input: {
    id: string;
    attempt: number;
    errorCode: string;
    terminal: boolean;
  }): Promise<void>;
  listFailed(pageMetaId: string): Promise<WebhookEventReceiptSummary[]>;
  queueFailed(pageMetaId: string, id: string): Promise<boolean>;
}

export type IncomingMessageResult =
  | { duplicate: true }
  | {
      duplicate: false;
      conversationId: string;
      pageId: string;
      assignedAgentId: string | null;
      previousAgentId?: string | null;
      message: {
        id: string;
        direction: 'INBOUND' | 'OUTBOUND';
        senderType: 'CUSTOMER' | 'AGENT' | 'PAGE';
        content: string | null;
        messageType: MessageType;
        sentAt: Date;
      };
      createdConversation: boolean;
      assigned: boolean;
      statusChanged?: boolean;
      actorUserId?: string;
      reconciledSend?: boolean;
      messageEventPersisted?: boolean;
      conversationCreatedEventPersisted?: boolean;
      assignmentEventPersisted?: boolean;
      statusEventPersisted?: boolean;
    };

export interface IncomingMessageRepository {
  processMessage(
    message: NormalizedIncomingMessage,
  ): Promise<IncomingMessageResult>;
  processPageMessage(
    message: NormalizedIncomingMessage,
  ): Promise<IncomingMessageResult>;
}
