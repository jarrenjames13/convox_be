import { Module } from '@nestjs/common';
import { BootstrapService } from './application/bootstrap.service';
import { BOOTSTRAP_REPOSITORY } from './application/bootstrap-repository.port';
import { PrismaBootstrapRepository } from './infrastructure/persistence/prisma-bootstrap.repository';
import { BootstrapController } from './presentation/http/bootstrap.controller';

@Module({
  controllers: [BootstrapController],
  providers: [
    BootstrapService,
    PrismaBootstrapRepository,
    { provide: BOOTSTRAP_REPOSITORY, useExisting: PrismaBootstrapRepository },
  ],
})
export class BootstrapModule {}
