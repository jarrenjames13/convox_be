import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { QueueModule } from '../../core/queue/queue.module';
import { WebhooksModule } from '../webhooks/webhooks.module';
import { AssignmentsModule } from '../assignments/assignments.module';
import {
  FACEBOOK_PAGE_CONNECTION_CHECKER,
  FACEBOOK_PAGE_CREDENTIAL_PROVIDER,
} from './application/facebook-page-credentials.port';
import { FacebookPagesService } from './application/facebook-pages.service';
import { PAGE_HISTORY_SYNC_QUEUE } from './application/page-history-sync.constants';
import { PageHistorySyncProcessor } from './application/page-history-sync.processor';
import { PageHistorySyncService } from './application/page-history-sync.service';
import { PAGES_REPOSITORY } from './application/pages-repository.port';
import { MetaPageHistoryClient } from './infrastructure/adapters/meta-page-history.client';
import { MetaPageConnectionChecker } from './infrastructure/adapters/meta-page-connection.checker';
import { PageCredentialCipher } from './infrastructure/adapters/page-credential-cipher';
import { PrismaFacebookPageCredentialProvider } from './infrastructure/adapters/prisma-facebook-page-credential.provider';
import { PrismaPagesRepository } from './infrastructure/persistence/prisma-pages.repository';
import { PageHistorySyncWorker } from './infrastructure/queue/page-history-sync.worker';
import { PageHistorySyncScheduler } from './infrastructure/queue/page-history-sync.scheduler';
import { FacebookPagesController } from './presentation/http/facebook-pages.controller';

@Module({
  imports: [
    QueueModule,
    AssignmentsModule,
    WebhooksModule,
    BullModule.registerQueue({ name: PAGE_HISTORY_SYNC_QUEUE }),
  ],
  controllers: [FacebookPagesController],
  providers: [
    FacebookPagesService,
    PageHistorySyncService,
    PageHistorySyncProcessor,
    PageHistorySyncWorker,
    PageHistorySyncScheduler,
    MetaPageHistoryClient,
    PrismaPagesRepository,
    PageCredentialCipher,
    PrismaFacebookPageCredentialProvider,
    MetaPageConnectionChecker,
    { provide: PAGES_REPOSITORY, useExisting: PrismaPagesRepository },
    {
      provide: FACEBOOK_PAGE_CREDENTIAL_PROVIDER,
      useExisting: PrismaFacebookPageCredentialProvider,
    },
    {
      provide: FACEBOOK_PAGE_CONNECTION_CHECKER,
      useExisting: MetaPageConnectionChecker,
    },
  ],
  exports: [
    FacebookPagesService,
    FACEBOOK_PAGE_CREDENTIAL_PROVIDER,
    PageHistorySyncService,
  ],
})
export class FacebookPagesModule {}
