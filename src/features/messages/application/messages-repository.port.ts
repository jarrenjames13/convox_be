import type { AuthenticatedUser } from '../../../core/security/current-user.decorator';

export const MESSAGES_REPOSITORY = Symbol('MESSAGES_REPOSITORY');

export interface MessagesRepository {
  listMessages(input: {
    conversationId: string;
    actor: Pick<AuthenticatedUser, 'id' | 'role'>;
    before?: string;
    limit: number;
  }): Promise<{ items: unknown[]; nextCursor: string | null }>;
}
