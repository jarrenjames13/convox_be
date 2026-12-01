import { Inject, Injectable } from '@nestjs/common';
import type { AuthenticatedUser } from '../../../core/security/current-user.decorator';
import { MESSAGES_REPOSITORY } from './messages-repository.port';
import type { MessagesRepository } from './messages-repository.port';

@Injectable()
export class MessagesService {
  constructor(
    @Inject(MESSAGES_REPOSITORY)
    private readonly repository: MessagesRepository,
  ) {}

  list(
    conversationId: string,
    actor: AuthenticatedUser,
    before: string | undefined,
    limit: number,
  ) {
    return this.repository.listMessages({
      conversationId,
      actor,
      before,
      limit,
    });
  }
}
