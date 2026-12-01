import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, OnModuleInit } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { AssignmentsService } from '../../application/assignments.service';
import {
  ASSIGNMENT_RECOVERY_INTERVAL_MS,
  ASSIGNMENT_RECOVERY_QUEUE,
  ASSIGNMENT_RECOVERY_SCHEDULE_JOB,
} from '../../application/assignment-recovery.constants';

@Injectable()
export class AssignmentRecoveryScheduler implements OnModuleInit {
  constructor(
    private readonly assignments: AssignmentsService,
    @InjectQueue(ASSIGNMENT_RECOVERY_QUEUE) private readonly queue: Queue,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.queue.upsertJobScheduler(
      'conversation-assignment-recovery-schedule',
      { every: ASSIGNMENT_RECOVERY_INTERVAL_MS },
      {
        name: ASSIGNMENT_RECOVERY_SCHEDULE_JOB,
        data: {},
        opts: { removeOnComplete: true, removeOnFail: 1000 },
      },
    );
  }

  async dispatch(): Promise<void> {
    await this.assignments.recoverAllPageBacklogs();
  }
}
