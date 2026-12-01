import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import {
  ASSIGNMENT_RECOVERY_QUEUE,
  ASSIGNMENT_RECOVERY_SCHEDULE_JOB,
} from '../../application/assignment-recovery.constants';
import { AssignmentRecoveryScheduler } from './assignment-recovery.scheduler';

@Processor(ASSIGNMENT_RECOVERY_QUEUE)
export class AssignmentRecoveryWorker extends WorkerHost {
  constructor(private readonly scheduler: AssignmentRecoveryScheduler) {
    super();
  }

  async process(job: Job): Promise<void> {
    if (job.name === ASSIGNMENT_RECOVERY_SCHEDULE_JOB) {
      await this.scheduler.dispatch();
    }
  }
}
