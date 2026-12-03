import type { ConversationOutcome } from '../domain/status-transition';
import { ConversationStatus, UserRole } from '@prisma/client';

export const CONVERSATIONS_REPOSITORY = Symbol('CONVERSATIONS_REPOSITORY');

export interface ConversationActor {
  id: string;
  role: UserRole;
}

export interface ConversationFilters {
  page?: number;
  limit?: number;
  status?: ConversationStatus;
  assignedAgentId?: string;
  pageId?: string;
  pageIds?: string[];
  search?: string;
  unreadOnly?: boolean;
  needsReplyOnly?: boolean;
  unverifiedPageRepliesOnly?: boolean;
  overdueOnly?: boolean;
}

export interface ConversationView {
  id: string;
  replyReviewMessageId?: string;
  pageId: string;
  contactId: string;
  assignedAgentId: string | null;
  status: ConversationStatus;
  assignedAt: Date | null;
  openedAt: Date;
  firstResponseAt: Date | null;
  lastMessageAt: Date | null;
  lastInboundAt: Date | null;
  lastHumanReplyAt: Date | null;
  replyWaitStartedAt: Date | null;
  replyDeadlineAt: Date | null;
  replyTimeoutHours: number | null;
  replyDeadlineState: string | null;
  isReplyOverdue: boolean;
  needsReply: boolean;
  isUnread: boolean;
  resolvedAt: Date | null;
  closedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  contact: {
    id: string;
    displayName: string | null;
    profilePictureUrl: string | null;
  };
  page: { id: string; name: string };
  assignedAgent: { id: string; fullName: string | null; role: UserRole } | null;
  messages?: Array<{
    id: string;
    direction: string;
    messageType: string;
    content: string | null;
    sentAt: Date;
  }>;
  assignments?: unknown[];
}

export type StatusChangeResult =
  | { status: 'updated'; conversation: ConversationView; reopened: boolean }
  | {
      status:
        | 'missing'
        | 'not_assigned'
        | 'invalid_transition'
        | 'active_conversation_exists'
        | 'outcome_required';
    };

export interface ConversationsRepository {
  list(
    actor: ConversationActor,
    filters: ConversationFilters,
  ): Promise<{
    items: ConversationView[];
    total: number;
    page: number;
    limit: number;
  }>;
  findById(
    id: string,
    actor: ConversationActor,
  ): Promise<ConversationView | null>;
  confirmHumanReply(input: {
    conversationId: string;
    messageId: string;
    decision?: 'human' | 'automated' | 'undo';
    bulk?: boolean;
    actor: ConversationActor;
  }): Promise<ConversationView>;
  changeStatus(input: {
    conversationId: string;
    status: ConversationStatus;
    outcome?: ConversationOutcome;
    actor: ConversationActor;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<StatusChangeResult>;
}
