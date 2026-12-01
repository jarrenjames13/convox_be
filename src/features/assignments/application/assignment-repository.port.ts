import { AssignmentType, ConversationStatus, Prisma } from '@prisma/client';

export const ASSIGNMENT_REPOSITORY = Symbol('ASSIGNMENT_REPOSITORY');

export interface AssignmentResult {
  status:
    | 'assigned'
    | 'unchanged'
    | 'no_agent'
    | 'conversation_missing'
    | 'invalid_agent'
    | 'inactive_conversation'
    | 'inactive_page'
    | 'stale_assignment'
    | 'send_in_progress';
  conversationId: string;
  pageId?: string;
  fromAgentId?: string | null;
  toAgentId?: string | null;
  assignmentType?: AssignmentType;
  assignmentVersion?: number;
}

export interface AssignmentChangeEvent {
  conversationId: string;
  pageId: string;
  assignedAgentId: string | null;
  previousAgentId: string | null;
  status: ConversationStatus;
}

export interface PageMembershipRemovalResult {
  removed: boolean;
  changes: AssignmentChangeEvent[];
}

export interface TimeoutReassignmentInput {
  conversationId: string;
  expectedOwnerAgentId: string;
  expectedAssignmentVersion: number;
  deadlineId: string;
  replyWaitStartedAt: Date;
  replyDeadlineAt: Date;
  replyTimeoutHours: number;
  replyHandoffAt?: Date;
}

export interface AssignmentRepository {
  assignRoundRobin(conversationId: string): Promise<AssignmentResult>;
  recoverPageBacklog(
    pageId: string,
    limit?: number,
  ): Promise<AssignmentChangeEvent[]>;
  recoverAllPageBacklogs(
    limitPerPage?: number,
  ): Promise<AssignmentChangeEvent[]>;
  recoverAgentBacklogs(agentId: string): Promise<AssignmentChangeEvent[]>;
  removePageMemberInTransaction(
    transaction: Prisma.TransactionClient,
    input: {
      pageId: string;
      agentId: string;
      actorUserId: string;
      ipAddress?: string;
      userAgent?: string;
    },
  ): Promise<PageMembershipRemovalResult>;
  revokeAgentInTransaction(
    transaction: Prisma.TransactionClient,
    agentId: string,
  ): Promise<AssignmentChangeEvent[]>;
  isEligibleForConversationRetentionInTransaction(
    transaction: Prisma.TransactionClient,
    input: { pageId: string; agentId: string; pageReadLockHeld?: boolean },
  ): Promise<boolean>;
  reassignReopenedConversationInTransaction(
    transaction: Prisma.TransactionClient,
    input: {
      conversationId: string;
      previousAgentId: string;
      expectedAssignmentVersion: number;
      assignedAt: Date;
    },
  ): Promise<AssignmentResult>;
  ensureReplyDeadlineInTransaction(
    transaction: Prisma.TransactionClient,
    input: { conversationId: string; restart?: boolean },
  ): Promise<void>;
  reassignToNextEligibleInTransaction(
    transaction: Prisma.TransactionClient,
    input: TimeoutReassignmentInput,
  ): Promise<AssignmentResult>;
  manualAssign(input: {
    conversationId: string;
    agentId: string;
    actorUserId: string;
    reason?: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<AssignmentResult>;
}
