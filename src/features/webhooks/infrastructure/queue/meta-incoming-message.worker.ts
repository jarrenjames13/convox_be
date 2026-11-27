import { Inject } from '@nestjs/common';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { UnrecoverableError } from 'bullmq';
import { HttpException } from '@nestjs/common';
import { META_INCOMING_QUEUE } from '../../application/meta-webhook-queue';
import { IncomingMessageProcessor } from '../../application/incoming-message.processor';
import { WEBHOOK_RECEIPT_REPOSITORY } from '../../application/incoming-message-repository.port';
import type { WebhookReceiptRepository } from '../../application/incoming-message-repository.port';
import { META_INCOMING_MESSAGE_JOB } from '../../application/meta-webhook-queue';

type IncomingMessageJob = { receiptId: string };

@Processor(META_INCOMING_QUEUE)
export class MetaIncomingMessageWorker extends WorkerHost {
  constructor(
    private readonly processor: IncomingMessageProcessor,
    @Inject(WEBHOOK_RECEIPT_REPOSITORY)
    private readonly receipts: WebhookReceiptRepository,
  ) {
    super();
  }

  async process(job: Job<IncomingMessageJob>): Promise<void> {
    if (job.name !== META_INCOMING_MESSAGE_JOB) return;
    const { receiptId } = job.data;
    const claim = await this.receipts.getForProcessing(receiptId);
    if (!claim) return;
    try {
      await this.processor.process(claim.message);
      await this.receipts.markProcessed({
        id: receiptId,
        attempt: claim.attempt,
      });
    } catch (error) {
      const code = safeErrorCode(error);
      const terminal =
        isPermanentApplicationError(error) ||
        job.attemptsMade + 1 >= Number(job.opts.attempts ?? 1);
      await this.receipts.markFailure({
        id: receiptId,
        attempt: claim.attempt,
        errorCode: code,
        terminal,
      });
      if (terminal)
        throw new UnrecoverableError('Webhook event processing failed.');
      throw new Error('Webhook event processing failed.');
    }
  }
}

function safeErrorCode(error: unknown): string {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
  ) {
    return error.code.slice(0, 120);
  }
  return 'WEBHOOK_PROCESSING_FAILED';
}

function isPermanentApplicationError(error: unknown): boolean {
  return error instanceof HttpException && error.getStatus() < 500;
}
