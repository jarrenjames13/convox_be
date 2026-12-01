import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { QueueModule } from '../../core/queue/queue.module';
import { AssignmentsModule } from '../assignments/assignments.module';
import { MessagesModule } from '../messages/messages.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { CONVERSATIONS_REPOSITORY } from './application/conversations-repository.port';
import { ConversationsService } from './application/conversations.service';
import { PrismaConversationsRepository } from './infrastructure/persistence/prisma-conversations.repository';
import { ConversationsController } from './presentation/http/conversations.controller';
import { TIMEOUT_HANDOFF_QUEUE } from './application/timeout-handoff.constants';
import { TimeoutHandoffService } from './application/timeout-handoff.service';
import { TimeoutHandoffScheduler } from './infrastructure/queue/timeout-handoff.scheduler';
import { TimeoutHandoffWorker } from './infrastructure/queue/timeout-handoff.worker';

@Module({
  imports: [
    AssignmentsModule,
    MessagesModule,
    RealtimeModule,
    QueueModule,
    BullModule.registerQueue({ name: TIMEOUT_HANDOFF_QUEUE }),
  ],
  controllers: [ConversationsController],
  providers: [
    ConversationsService,
    TimeoutHandoffService,
    TimeoutHandoffScheduler,
    TimeoutHandoffWorker,
    PrismaConversationsRepository,
    {
      provide: CONVERSATIONS_REPOSITORY,
      useExisting: PrismaConversationsRepository,
    },
  ],
  exports: [TimeoutHandoffService],
})
export class ConversationsModule {}
