import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import {
  PAGE_HISTORY_SYNC_JOB,
  PAGE_HISTORY_SYNC_QUEUE,
  PAGE_HISTORY_SYNC_RECONCILIATION_SCHEDULE_JOB,
  PAGE_HISTORY_SYNC_RECOVERY_SCHEDULE_JOB,
} from '../../application/page-history-sync.constants';
import { PageHistorySyncProcessor } from '../../application/page-history-sync.processor';
import { PageHistorySyncScheduler } from './page-history-sync.scheduler';

@Processor(PAGE_HISTORY_SYNC_QUEUE)
export class PageHistorySyncWorker extends WorkerHost {
  constructor(
    private readonly processor: PageHistorySyncProcessor,
    private readonly scheduler: PageHistorySyncScheduler,
  ) {
    super();
  }

  async process(job: Job<{ runId?: string }>): Promise<void> {
    if (job.name === PAGE_HISTORY_SYNC_JOB && job.data.runId) {
      await this.processor.process(job.data.runId);
      return;
    }
    if (job.name === PAGE_HISTORY_SYNC_RECONCILIATION_SCHEDULE_JOB) {
      await this.scheduler.dispatch();
    } else if (job.name === PAGE_HISTORY_SYNC_RECOVERY_SCHEDULE_JOB) {
      await this.scheduler.recover();
    }
  }
}
