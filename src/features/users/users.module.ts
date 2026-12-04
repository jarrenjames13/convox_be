import { AgentsModule } from '../agents/agents.module';
import { ManagedAccountsService } from './application/managed-accounts.service';
import { ManagedAccountsController } from './presentation/http/managed-accounts.controller';
import { Module } from '@nestjs/common';
import { USERS_REPOSITORY } from './application/users-repository.port';
import { UsersService } from './application/users.service';
import { PrismaUsersRepository } from './infrastructure/persistence/prisma-users.repository';
import { UsersController } from './presentation/http/users.controller';
@Module({
  imports: [AgentsModule],
  controllers: [UsersController, ManagedAccountsController],
  providers: [
    UsersService,
    ManagedAccountsService,
    PrismaUsersRepository,
    { provide: USERS_REPOSITORY, useExisting: PrismaUsersRepository },
  ],
})
export class UsersModule {}
