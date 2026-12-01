import { Injectable, OnModuleInit } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import {
  MESSAGE_REPLY_QUEUE,
  MESSAGE_REPLY_RECOVERY_EVERY_MS,
  MESSAGE_REPLY_RECOVERY_JOB,
} from '../../application/reply-attempt-queue';

@Injectable()
export class ReplyAttemptScheduler implements OnModuleInit {
  constructor(
    @InjectQueue(MESSAGE_REPLY_QUEUE) private readonly queue: Queue,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.queue.upsertJobScheduler(
      'message-reply-attempt-recovery',
      { every: MESSAGE_REPLY_RECOVERY_EVERY_MS },
      {
        name: MESSAGE_REPLY_RECOVERY_JOB,
        data: {},
        opts: { removeOnComplete: true, removeOnFail: 1000 },
      },
    );
  }
}
