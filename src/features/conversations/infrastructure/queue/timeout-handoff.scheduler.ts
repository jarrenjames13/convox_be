import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, OnModuleInit } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { TimeoutHandoffService } from '../../application/timeout-handoff.service';
import {
  TIMEOUT_HANDOFF_INTERVAL_MS,
  TIMEOUT_HANDOFF_QUEUE,
  TIMEOUT_HANDOFF_SCHEDULE_JOB,
} from '../../application/timeout-handoff.constants';

@Injectable()
export class TimeoutHandoffScheduler implements OnModuleInit {
  constructor(
    private readonly handoffs: TimeoutHandoffService,
    @InjectQueue(TIMEOUT_HANDOFF_QUEUE) private readonly queue: Queue,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.queue.upsertJobScheduler(
      'conversation-timeout-handoff-schedule',
      { every: TIMEOUT_HANDOFF_INTERVAL_MS },
      {
        name: TIMEOUT_HANDOFF_SCHEDULE_JOB,
        data: {},
        opts: { removeOnComplete: true, removeOnFail: 1000 },
      },
    );
  }

  async dispatch(): Promise<void> {
    await this.handoffs.processDueDeadlines();
  }
}
