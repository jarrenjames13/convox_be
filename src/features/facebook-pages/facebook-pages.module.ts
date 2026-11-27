import { Module } from '@nestjs/common';
import {
  FACEBOOK_PAGE_CONNECTION_CHECKER,
  FACEBOOK_PAGE_CREDENTIAL_PROVIDER,
} from './application/facebook-page-credentials.port';
import { FacebookPagesService } from './application/facebook-pages.service';
import { PAGES_REPOSITORY } from './application/pages-repository.port';
import { MetaPageConnectionChecker } from './infrastructure/adapters/meta-page-connection.checker';
import { PageCredentialCipher } from './infrastructure/adapters/page-credential-cipher';
import { PrismaFacebookPageCredentialProvider } from './infrastructure/adapters/prisma-facebook-page-credential.provider';
import { PrismaPagesRepository } from './infrastructure/persistence/prisma-pages.repository';
import { FacebookPagesController } from './presentation/http/facebook-pages.controller';

@Module({
  controllers: [FacebookPagesController],
  providers: [
    FacebookPagesService,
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
  exports: [FacebookPagesService, FACEBOOK_PAGE_CREDENTIAL_PROVIDER],
})
export class FacebookPagesModule {}
