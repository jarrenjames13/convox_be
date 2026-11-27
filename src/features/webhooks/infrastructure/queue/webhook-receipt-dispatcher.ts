import {
  Inject,
  Injectable,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { WEBHOOK_RECEIPT_REPOSITORY } from '../../application/incoming-message-repository.port';
import type { WebhookReceiptRepository } from '../../application/incoming-message-repository.port';
import {
  META_INCOMING_MESSAGE_JOB,
  META_INCOMING_QUEUE,
} from '../../application/meta-webhook-queue';

@Injectable()
export class WebhookReceiptDispatcher implements OnModuleInit, OnModuleDestroy {
  private timer: ReturnType<typeof setInterval> | undefined;
  private running = false;

  constructor(
    @Inject(WEBHOOK_RECEIPT_REPOSITORY)
    private readonly receipts: WebhookReceiptRepository,
    @InjectQueue(META_INCOMING_QUEUE) private readonly queue: Queue,
  ) {}

  onModuleInit(): void {
    void this.dispatchPending();
    this.timer = setInterval(() => void this.dispatchPending(), 5_000);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async dispatchPending(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.receipts.recoverStale();
      const ids = await this.receipts.listPending(100);
      for (const receiptId of ids) {
        if (!(await this.receipts.claimForQueue(receiptId))) continue;
        try {
          await this.queue.add(
            META_INCOMING_MESSAGE_JOB,
            { receiptId },
            {
              jobId: `${receiptId}-${randomUUID()}`,
              attempts: 8,
              backoff: { type: 'exponential', delay: 1000 },
              removeOnComplete: 1000,
              removeOnFail: 5000,
            },
          );
        } catch {
          await this.receipts.markPending(receiptId);
          // Leave the durable receipt pending; the next pass will try again.
          return;
        }
      }
    } catch {
      // The DB remains authoritative and a later pass will retry the scan.
    } finally {
      this.running = false;
    }
  }
}
