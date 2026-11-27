import { Injectable } from '@nestjs/common';
import { Prisma, WebhookReceiptStatus } from '@prisma/client';
import { PrismaService } from '../../../../core/database/prisma.service';
import type {
  NormalizedIncomingMessage,
  WebhookEventReceiptSummary,
  WebhookReceiptRepository,
} from '../../application/incoming-message-repository.port';

const RECEIPT_STALE_RECOVERY_MS = 10 * 60 * 1000;
const RECEIPT_STALE_RECOVERY_BATCH = 100;

@Injectable()
export class PrismaWebhookReceiptRepository implements WebhookReceiptRepository {
  constructor(private readonly prisma: PrismaService) {}

  async record(message: NormalizedIncomingMessage) {
    const eventTimestamp = new Date(message.timestamp);
    if (Number.isNaN(eventTimestamp.getTime())) {
      throw new Error('Normalized webhook timestamp is invalid.');
    }

    return this.prisma.$transaction(async (transaction) => {
      const lockedPages = await transaction.$queryRaw<
        Array<{ id: string; cutoff_at: Date | null; is_active: boolean }>
      >`
        SELECT id, cutoff_at, is_active
        FROM facebook_pages
        WHERE meta_page_id = ${message.pageMetaId}
        FOR SHARE
      `;
      const page = lockedPages[0];
      const beforeCutoff = Boolean(
        page?.cutoff_at && eventTimestamp < page.cutoff_at,
      );
      const pageUnavailable = !page || !page.is_active;
      const status = beforeCutoff
        ? WebhookReceiptStatus.IGNORED
        : pageUnavailable
          ? WebhookReceiptStatus.FAILED
          : WebhookReceiptStatus.PENDING;
      const payload = beforeCutoff
        ? Prisma.JsonNull
        : (message as unknown as Prisma.InputJsonValue);
      const errorCode = pageUnavailable ? 'FACEBOOK_PAGE_NOT_CONFIGURED' : null;

      const receipt = await transaction.webhookEventReceipt.upsert({
        where: {
          pageMetaId_metaMessageId: {
            pageMetaId: message.pageMetaId,
            metaMessageId: message.metaMessageId,
          },
        },
        create: {
          pageMetaId: message.pageMetaId,
          metaMessageId: message.metaMessageId,
          eventTimestamp,
          payload,
          status,
          lastErrorCode: errorCode,
        },
        update: {},
        select: { id: true, status: true, payload: true },
      });

      if (
        receipt.status === WebhookReceiptStatus.PROCESSED ||
        receipt.status === WebhookReceiptStatus.IGNORED
      ) {
        return { id: receipt.id, shouldQueue: false };
      }

      if (
        receipt.status === WebhookReceiptStatus.FAILED &&
        !pageUnavailable &&
        !beforeCutoff
      ) {
        await transaction.webhookEventReceipt.update({
          where: { id: receipt.id },
          data: {
            status: WebhookReceiptStatus.PENDING,
            payload: receipt.payload ?? payload,
            lastErrorCode: null,
          },
        });
        return { id: receipt.id, shouldQueue: true };
      }

      return {
        id: receipt.id,
        shouldQueue:
          !beforeCutoff && !pageUnavailable && receipt.payload !== null,
      };
    });
  }

  async listPending(limit: number): Promise<string[]> {
    const receipts = await this.prisma.webhookEventReceipt.findMany({
      where: {
        status: WebhookReceiptStatus.PENDING,
        payload: { not: Prisma.JsonNull },
      },
      orderBy: { receivedAt: 'asc' },
      take: limit,
      select: { id: true },
    });
    return receipts.map(({ id }) => id);
  }

  async recoverStale(): Promise<void> {
    const staleBefore = new Date(Date.now() - RECEIPT_STALE_RECOVERY_MS);
    const staleReceipts = await this.prisma.webhookEventReceipt.findMany({
      where: {
        status: {
          in: [WebhookReceiptStatus.QUEUED, WebhookReceiptStatus.PROCESSING],
        },
        updatedAt: { lt: staleBefore },
        payload: { not: Prisma.JsonNull },
      },
      orderBy: { updatedAt: 'asc' },
      take: RECEIPT_STALE_RECOVERY_BATCH,
      select: { id: true, status: true },
    });

    for (const receipt of staleReceipts) {
      await this.prisma.webhookEventReceipt.updateMany({
        where: {
          id: receipt.id,
          status: receipt.status,
          updatedAt: { lt: staleBefore },
        },
        data: { status: WebhookReceiptStatus.PENDING },
      });
    }
  }

  async getForProcessing(
    id: string,
  ): Promise<{ message: NormalizedIncomingMessage; attempt: number } | null> {
    return this.prisma.$transaction(async (transaction) => {
      const claim = await transaction.webhookEventReceipt.updateMany({
        where: {
          id,
          status: WebhookReceiptStatus.QUEUED,
          payload: { not: Prisma.JsonNull },
        },
        data: {
          status: WebhookReceiptStatus.PROCESSING,
          attempts: { increment: 1 },
        },
      });
      if (claim.count !== 1) return null;

      const receipt = await transaction.webhookEventReceipt.findUnique({
        where: { id },
        select: { status: true, payload: true, attempts: true },
      });
      if (
        !receipt ||
        !receipt.payload ||
        receipt.status !== WebhookReceiptStatus.PROCESSING
      ) {
        return null;
      }
      return {
        message: receipt.payload as unknown as NormalizedIncomingMessage,
        attempt: receipt.attempts,
      };
    });
  }

  async claimForQueue(id: string): Promise<boolean> {
    const result = await this.prisma.webhookEventReceipt.updateMany({
      where: {
        id,
        status: WebhookReceiptStatus.PENDING,
        payload: { not: Prisma.JsonNull },
      },
      data: { status: WebhookReceiptStatus.QUEUED },
    });
    return result.count > 0;
  }

  async markPending(id: string): Promise<void> {
    await this.prisma.webhookEventReceipt.updateMany({
      where: {
        id,
        status: WebhookReceiptStatus.QUEUED,
      },
      data: { status: WebhookReceiptStatus.PENDING },
    });
  }

  async markProcessed(input: { id: string; attempt: number }): Promise<void> {
    await this.prisma.webhookEventReceipt.updateMany({
      where: {
        id: input.id,
        status: WebhookReceiptStatus.PROCESSING,
        attempts: input.attempt,
      },
      data: {
        status: WebhookReceiptStatus.PROCESSED,
        payload: Prisma.DbNull,
        lastErrorCode: null,
        processedAt: new Date(),
      },
    });
  }

  async markFailure(input: {
    id: string;
    attempt: number;
    errorCode: string;
    terminal: boolean;
  }): Promise<void> {
    await this.prisma.webhookEventReceipt.updateMany({
      where: {
        id: input.id,
        status: WebhookReceiptStatus.PROCESSING,
        attempts: input.attempt,
      },
      data: {
        status: input.terminal
          ? WebhookReceiptStatus.FAILED
          : WebhookReceiptStatus.QUEUED,
        lastErrorCode: input.errorCode.slice(0, 120),
      },
    });
  }

  listFailed(pageMetaId: string): Promise<WebhookEventReceiptSummary[]> {
    return this.prisma.webhookEventReceipt.findMany({
      where: { pageMetaId, status: WebhookReceiptStatus.FAILED },
      orderBy: { receivedAt: 'desc' },
      take: 100,
      select: {
        id: true,
        metaMessageId: true,
        eventTimestamp: true,
        status: true,
        attempts: true,
        lastErrorCode: true,
        receivedAt: true,
      },
    });
  }

  async queueFailed(pageMetaId: string, id: string): Promise<boolean> {
    const result = await this.prisma.webhookEventReceipt.updateMany({
      where: {
        id,
        pageMetaId,
        status: WebhookReceiptStatus.FAILED,
        payload: { not: Prisma.JsonNull },
      },
      data: {
        status: WebhookReceiptStatus.QUEUED,
        attempts: 0,
        lastErrorCode: null,
      },
    });
    return result.count > 0;
  }
}
