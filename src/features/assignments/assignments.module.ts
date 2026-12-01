import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { QueueModule } from '../../core/queue/queue.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { ASSIGNMENT_REPOSITORY } from './application/assignment-repository.port';
import { ASSIGNMENT_RECOVERY_QUEUE } from './application/assignment-recovery.constants';
import { AssignmentsService } from './application/assignments.service';
import { PrismaAssignmentRepository } from './infrastructure/persistence/prisma-assignment.repository';
import { AssignmentRecoveryScheduler } from './infrastructure/queue/assignment-recovery.scheduler';
import { AssignmentRecoveryWorker } from './infrastructure/queue/assignment-recovery.worker';

@Module({
  imports: [
    QueueModule,
    RealtimeModule,
    BullModule.registerQueue({ name: ASSIGNMENT_RECOVERY_QUEUE }),
  ],
  providers: [
    AssignmentsService,
    PrismaAssignmentRepository,
    AssignmentRecoveryScheduler,
    AssignmentRecoveryWorker,
    { provide: ASSIGNMENT_REPOSITORY, useExisting: PrismaAssignmentRepository },
  ],
  exports: [
    AssignmentsService,
    PrismaAssignmentRepository,
    ASSIGNMENT_REPOSITORY,
  ],
})
export class AssignmentsModule {}
