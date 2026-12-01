import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import {
  TIMEOUT_HANDOFF_QUEUE,
  TIMEOUT_HANDOFF_SCHEDULE_JOB,
} from '../../application/timeout-handoff.constants';
import { TimeoutHandoffScheduler } from './timeout-handoff.scheduler';

@Processor(TIMEOUT_HANDOFF_QUEUE)
export class TimeoutHandoffWorker extends WorkerHost {
  constructor(private readonly scheduler: TimeoutHandoffScheduler) {
    super();
  }

  async process(job: Job): Promise<void> {
    if (job.name === TIMEOUT_HANDOFF_SCHEDULE_JOB) {
      await this.scheduler.dispatch();
    }
  }
}
