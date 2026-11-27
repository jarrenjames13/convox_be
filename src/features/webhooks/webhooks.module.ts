import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { AssignmentsModule } from '../assignments/assignments.module';
import { QueueModule } from '../../core/queue/queue.module';
import { RealtimeModule } from '../realtime/realtime.module';
import {
  INCOMING_MESSAGE_REPOSITORY,
  WEBHOOK_RECEIPT_REPOSITORY,
} from './application/incoming-message-repository.port';
import { IncomingMessageProcessor } from './application/incoming-message.processor';
import { META_INCOMING_QUEUE } from './application/meta-webhook-queue';
import { MetaWebhookService } from './application/meta-webhook.service';
import { WebhookReceiptReviewService } from './application/webhook-receipt-review.service';
import { PrismaIncomingMessageRepository } from './infrastructure/persistence/prisma-incoming-message.repository';
import { MetaIncomingMessageWorker } from './infrastructure/queue/meta-incoming-message.worker';
import { WebhookReceiptDispatcher } from './infrastructure/queue/webhook-receipt-dispatcher';
import { PrismaWebhookReceiptRepository } from './infrastructure/persistence/prisma-webhook-receipt.repository';
import { MetaWebhookController } from './presentation/http/meta-webhook.controller';
import { WebhookReceiptReviewController } from './presentation/http/webhook-receipt-review.controller';

@Module({
  imports: [
    QueueModule,
    RealtimeModule,
    AssignmentsModule,
    BullModule.registerQueue({ name: META_INCOMING_QUEUE }),
  ],
  controllers: [MetaWebhookController, WebhookReceiptReviewController],
  providers: [
    MetaWebhookService,
    IncomingMessageProcessor,
    PrismaIncomingMessageRepository,
    MetaIncomingMessageWorker,
    PrismaWebhookReceiptRepository,
    WebhookReceiptDispatcher,
    WebhookReceiptReviewService,
    {
      provide: INCOMING_MESSAGE_REPOSITORY,
      useExisting: PrismaIncomingMessageRepository,
    },
    {
      provide: WEBHOOK_RECEIPT_REPOSITORY,
      useExisting: PrismaWebhookReceiptRepository,
    },
  ],
  exports: [IncomingMessageProcessor],
})
export class WebhooksModule {}
