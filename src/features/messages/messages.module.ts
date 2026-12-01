import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { QueueModule } from '../../core/queue/queue.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { FacebookPagesModule } from '../facebook-pages/facebook-pages.module';
import { MESSAGES_REPOSITORY } from './application/messages-repository.port';
import { MessagesService } from './application/messages.service';
import { ReplyAttemptService } from './application/reply-attempt.service';
import { MESSAGE_REPLY_QUEUE } from './application/reply-attempt-queue';
import { MESSENGER_CLIENT } from './application/messenger-client.port';
import { MetaMessengerClient } from './infrastructure/adapters/meta-messenger.client';
import { PrismaMessagesRepository } from './infrastructure/persistence/prisma-messages.repository';
import { ReplyAttemptWorker } from './infrastructure/queue/reply-attempt.worker';
import { ReplyAttemptScheduler } from './infrastructure/queue/reply-attempt.scheduler';

@Module({
  imports: [
    FacebookPagesModule,
    RealtimeModule,
    QueueModule,
    BullModule.registerQueue({ name: MESSAGE_REPLY_QUEUE }),
  ],
  providers: [
    MessagesService,
    ReplyAttemptService,
    ReplyAttemptWorker,
    ReplyAttemptScheduler,
    PrismaMessagesRepository,
    MetaMessengerClient,
    { provide: MESSAGES_REPOSITORY, useExisting: PrismaMessagesRepository },
    { provide: MESSENGER_CLIENT, useExisting: MetaMessengerClient },
  ],
  exports: [MessagesService, ReplyAttemptService],
})
export class MessagesModule {}
