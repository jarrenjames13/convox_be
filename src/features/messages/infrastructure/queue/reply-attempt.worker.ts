import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { ReplyAttemptService } from '../../application/reply-attempt.service';
import {
  MESSAGE_REPLY_ATTEMPT_JOB,
  MESSAGE_REPLY_QUEUE,
  MESSAGE_REPLY_RECOVERY_JOB,
} from '../../application/reply-attempt-queue';

type ReplyAttemptJob = { attemptId?: string };

@Processor(MESSAGE_REPLY_QUEUE)
export class ReplyAttemptWorker extends WorkerHost {
  constructor(private readonly attempts: ReplyAttemptService) {
    super();
  }

  async process(job: Job<ReplyAttemptJob>): Promise<void> {
    if (job.name === MESSAGE_REPLY_RECOVERY_JOB) {
      await this.attempts.dispatchPending();
      return;
    }
    if (job.name === MESSAGE_REPLY_ATTEMPT_JOB && job.data.attemptId) {
      await this.attempts.processAttempt(job.data.attemptId);
    }
  }
}
