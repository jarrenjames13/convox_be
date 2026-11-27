import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { ApplicationException } from '../../../core/common/application.exception';
import { PrismaService } from '../../../core/database/prisma.service';
import type { AuthenticatedUser } from '../../../core/security/current-user.decorator';
import { WEBHOOK_RECEIPT_REPOSITORY } from './incoming-message-repository.port';
import type {
  WebhookEventReceiptSummary,
  WebhookReceiptRepository,
} from './incoming-message-repository.port';
import {
  META_INCOMING_MESSAGE_JOB,
  META_INCOMING_QUEUE,
} from './meta-webhook-queue';

@Injectable()
export class WebhookReceiptReviewService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(WEBHOOK_RECEIPT_REPOSITORY)
    private readonly receipts: WebhookReceiptRepository,
    @InjectQueue(META_INCOMING_QUEUE) private readonly queue: Queue,
  ) {}

  async listFailed(pageId: string): Promise<WebhookEventReceiptSummary[]> {
    const page = await this.prisma.facebookPage.findUnique({
      where: { id: pageId },
      select: { metaPageId: true },
    });
    if (!page) this.pageNotFound();
    return this.receipts.listFailed(page.metaPageId);
  }

  async replay(input: {
    pageId: string;
    receiptId: string;
    actor: AuthenticatedUser;
    ipAddress?: string;
    userAgent?: string;
  }) {
    const page = await this.prisma.facebookPage.findUnique({
      where: { id: input.pageId },
      select: { metaPageId: true, isActive: true },
    });
    if (!page) this.pageNotFound();
    if (!page.isActive) {
      throw new ApplicationException(
        'FACEBOOK_PAGE_NOT_ACTIVE',
        'The Facebook Page must be active before replaying webhook events.',
        HttpStatus.CONFLICT,
      );
    }
    const replayed = await this.receipts.queueFailed(
      page.metaPageId,
      input.receiptId,
    );
    if (!replayed) {
      throw new ApplicationException(
        'WEBHOOK_RECEIPT_NOT_REPLAYABLE',
        'The failed webhook event is not available for replay.',
        HttpStatus.CONFLICT,
      );
    }

    let queued = false;
    try {
      await this.queue.add(
        META_INCOMING_MESSAGE_JOB,
        { receiptId: input.receiptId },
        {
          jobId: `${input.receiptId}-replay-${randomUUID()}`,
          attempts: 8,
          backoff: { type: 'exponential', delay: 1000 },
          removeOnComplete: 1000,
          removeOnFail: 5000,
        },
      );
      queued = true;
    } catch {
      // The receipt stays pending, and the durable dispatcher will retry.
      await this.receipts.markPending(input.receiptId);
    }

    await this.prisma.auditLog.create({
      data: {
        actorUserId: input.actor.id,
        action: 'webhook.receipt_replayed',
        resourceType: 'webhook_event_receipt',
        resourceId: input.receiptId,
        ipAddress: input.ipAddress,
        userAgent: input.userAgent,
        metadata: { pageId: input.pageId },
      },
    });

    return { status: 'accepted' as const, queued };
  }

  private pageNotFound(): never {
    throw new ApplicationException(
      'FACEBOOK_PAGE_NOT_FOUND',
      'Facebook Page not found.',
      HttpStatus.NOT_FOUND,
    );
  }
}
