import type { ConversationOutcome } from '../domain/status-transition';
import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { ConversationStatus } from '@prisma/client';
import { ApplicationException } from '../../../core/common/application.exception';
import { REALTIME_PUBLISHER } from '../../../core/realtime/realtime-publisher.port';
import type { RealtimePublisher } from '../../../core/realtime/realtime-publisher.port';
import type { AuthenticatedUser } from '../../../core/security/current-user.decorator';
import {
  Permission,
  ROLE_PERMISSIONS,
} from '../../../core/security/permissions';
import { AssignmentsService } from '../../assignments/application/assignments.service';
import { MessagesService } from '../../messages/application/messages.service';
import { CONVERSATIONS_REPOSITORY } from './conversations-repository.port';
import type {
  ConversationFilters,
  ConversationView,
  ConversationsRepository,
} from './conversations-repository.port';

@Injectable()
export class ConversationsService {
  constructor(
    @Inject(CONVERSATIONS_REPOSITORY)
    private readonly repository: ConversationsRepository,
    private readonly messages: MessagesService,
    private readonly assignments: AssignmentsService,
    @Inject(REALTIME_PUBLISHER) private readonly realtime: RealtimePublisher,
  ) {}

  list(user: AuthenticatedUser, filters: ConversationFilters) {
    const page = Math.max(1, filters.page ?? 1);
    const limit = Math.min(100, Math.max(1, filters.limit ?? 50));
    const search = filters.search?.trim().slice(0, 200);
    const pageIds = filters.pageIds
      ? [...new Set(filters.pageIds)].slice(0, 100)
      : undefined;
    if (
      filters.overdueOnly &&
      !ROLE_PERMISSIONS[user.role].has(Permission.ConversationsViewAll)
    ) {
      throw new ApplicationException(
        'CONVERSATION_OVERDUE_FILTER_FORBIDDEN',
        'Only supervisors can filter the inbox by overdue replies.',
        HttpStatus.FORBIDDEN,
      );
    }
    return this.repository.list(user, {
      ...filters,
      ...(pageIds ? { pageIds } : {}),
      page,
      limit,
      search,
    });
  }

  async get(
    conversationId: string,
    user: AuthenticatedUser,
  ): Promise<ConversationView> {
    const conversation = await this.repository.findById(conversationId, user);
    if (!conversation) {
      throw new ApplicationException(
        'CONVERSATION_NOT_FOUND',
        'Conversation not found.',
        HttpStatus.NOT_FOUND,
      );
    }
    this.assertCanView(conversation, user);
    return conversation;
  }

  async getMessages(
    conversationId: string,
    user: AuthenticatedUser,
    before?: string,
    limit = 50,
  ) {
    await this.get(conversationId, user);
    return this.messages.list(
      conversationId,
      user,
      before,
      Math.min(100, Math.max(1, limit)),
    );
  }

  async assign(input: {
    conversationId: string;
    agentId: string;
    reason?: string;
    actor: AuthenticatedUser;
    ipAddress?: string;
    userAgent?: string;
  }) {
    const result = await this.assignments.manuallyAssign({
      conversationId: input.conversationId,
      agentId: input.agentId,
      actorUserId: input.actor.id,
      reason: input.reason,
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
    });
    return result;
  }

  async confirmHumanReply(
    conversationId: string,
    messageId: string,
    actor: AuthenticatedUser,
    decision?: 'human' | 'automated' | 'undo',
    bulk?: boolean,
  ) {
    const result = await this.repository.confirmHumanReply({
      conversationId,
      messageId,
      decision,
      bulk,
      actor,
    });
    await this.realtime.wakeOutboxRelay?.();
    return result;
  }

  async bulkReplyReview(
    targets: Array<{ conversationId: string; messageId: string }>,
    decision: 'human' | 'automated' | 'undo',
    actor: AuthenticatedUser,
  ) {
    const succeeded: typeof targets = [];
    for (const target of targets) {
      try {
        await this.repository.confirmHumanReply({
          ...target,
          decision,
          actor,
          bulk: true,
        });
        succeeded.push(target);
      } catch (error) {
        if (!(error instanceof ApplicationException)) throw error;
      }
    }
    if (succeeded.length) await this.realtime.wakeOutboxRelay?.();
    return { succeeded };
  }

  async changeStatus(input: {
    conversationId: string;
    status: ConversationStatus;
    outcome?: ConversationOutcome;
    actor: AuthenticatedUser;
    ipAddress?: string;
    userAgent?: string;
  }) {
    const result = await this.repository.changeStatus({
      conversationId: input.conversationId,
      status: input.status,
      outcome: input.outcome,
      actor: input.actor,
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
    });
    switch (result.status) {
      case 'missing':
        throw new ApplicationException(
          'CONVERSATION_NOT_FOUND',
          'Conversation not found.',
          HttpStatus.NOT_FOUND,
        );
      case 'not_assigned':
        throw new ApplicationException(
          'CONVERSATION_NOT_ASSIGNED',
          'This conversation is assigned to another agent.',
          HttpStatus.FORBIDDEN,
        );
      case 'invalid_transition':
        throw new ApplicationException(
          'INVALID_CONVERSATION_STATUS_TRANSITION',
          'The requested conversation status transition is not allowed.',
          HttpStatus.CONFLICT,
        );
      case 'active_conversation_exists':
        throw new ApplicationException(
          'ACTIVE_CONVERSATION_ALREADY_EXISTS',
          'This contact already has an active conversation on this Page.',
          HttpStatus.CONFLICT,
        );
      case 'outcome_required':
        throw new ApplicationException(
          'CONVERSATION_OUTCOME_REQUIRED',
          'Choose an outcome before resolving an inquiry that needs a reply.',
          HttpStatus.BAD_REQUEST,
        );
      case 'updated':
        break;
    }
    await this.realtime.wakeOutboxRelay?.();
    if (result.reopened) {
      await this.assignments.assignNewConversation(input.conversationId);
      return this.get(input.conversationId, input.actor);
    }
    // Closing a resolved conversation does not free another routing slot.
    if (
      result.conversation.status === ConversationStatus.RESOLVED &&
      result.conversation.assignedAgentId
    ) {
      await this.assignments.recoverAgentBacklogs(
        result.conversation.assignedAgentId,
      );
    }
    return result.conversation;
  }

  private assertCanView(
    conversation: ConversationView,
    user: AuthenticatedUser,
  ): void {
    if (user.role === 'AGENT' && conversation.assignedAgentId !== user.id) {
      throw new ApplicationException(
        'CONVERSATION_NOT_ASSIGNED',
        'This conversation is assigned to another agent.',
        HttpStatus.FORBIDDEN,
      );
    }
  }
}
