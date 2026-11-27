import type { Queue } from 'bullmq';
import { PrismaService } from '../../../core/database/prisma.service';
import type { AuthenticatedUser } from '../../../core/security/current-user.decorator';
import type { WebhookReceiptRepository } from './incoming-message-repository.port';
import { WebhookReceiptReviewService } from './webhook-receipt-review.service';

describe('WebhookReceiptReviewService', () => {
  it('lists failed receipts by configured Page without exposing their payload', async () => {
    const listFailed = jest.fn().mockResolvedValue([
      {
        id: 'receipt-1',
        metaMessageId: 'meta-mid-1',
        eventTimestamp: new Date('2026-01-01T00:00:00.000Z'),
        status: 'FAILED',
        attempts: 8,
        lastErrorCode: 'DATABASE_UNAVAILABLE',
        receivedAt: new Date('2026-01-01T00:00:01.000Z'),
      },
    ]);
    const { service } = createService({ listFailed });

    await expect(service.listFailed('page-1')).resolves.toMatchObject([
      { id: 'receipt-1', status: 'FAILED' },
    ]);
    expect(listFailed).toHaveBeenCalledWith('meta-page-1');
  });

  it('claims a failed receipt before queueing a replay', async () => {
    const queueFailed = jest.fn().mockResolvedValue(true);
    const add = jest.fn().mockResolvedValue(undefined);
    const markPending = jest.fn();
    const { service, prisma } = createService(
      { queueFailed, markPending },
      add,
    );

    await expect(service.replay(replayInput())).resolves.toEqual({
      status: 'accepted',
      queued: true,
    });
    expect(queueFailed).toHaveBeenCalledWith('meta-page-1', 'receipt-1');
    expect(add).toHaveBeenCalledWith(
      'meta.incoming-message',
      { receiptId: 'receipt-1' },
      expect.objectContaining({ attempts: 8 }),
    );
    expect(markPending).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        data: expect.objectContaining({
          actorUserId: 'admin-1',
          action: 'webhook.receipt_replayed',
          resourceId: 'receipt-1',
        }),
      }),
    );
  });

  it('returns a claimed receipt to pending when Redis is unavailable', async () => {
    const markPending = jest.fn().mockResolvedValue(undefined);
    const { service } = createService(
      { queueFailed: jest.fn().mockResolvedValue(true), markPending },
      jest.fn().mockRejectedValue(new Error('Redis down')),
    );

    await expect(service.replay(replayInput())).resolves.toEqual({
      status: 'accepted',
      queued: false,
    });
    expect(markPending).toHaveBeenCalledWith('receipt-1');
  });

  it('does not queue a webhook replay while the Page is inactive', async () => {
    const queueFailed = jest.fn();
    const { service } = createService({ queueFailed }, jest.fn(), false);

    await expect(service.replay(replayInput())).rejects.toMatchObject({
      code: 'FACEBOOK_PAGE_NOT_ACTIVE',
    });
    expect(queueFailed).not.toHaveBeenCalled();
  });
});

function createService(
  overrides: Partial<WebhookReceiptRepository> = {},
  add = jest.fn().mockResolvedValue(undefined),
  isActive = true,
) {
  const prismaMock = {
    facebookPage: {
      findUnique: jest.fn().mockResolvedValue({
        metaPageId: 'meta-page-1',
        isActive,
      }),
    },
    auditLog: { create: jest.fn().mockResolvedValue(undefined) },
  };
  const prisma = prismaMock as unknown as PrismaService;
  const receipts = {
    listFailed: jest.fn().mockResolvedValue([]),
    queueFailed: jest.fn().mockResolvedValue(false),
    markPending: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as WebhookReceiptRepository;
  const queue = { add } as unknown as Queue;
  const service = new WebhookReceiptReviewService(prisma, receipts, queue);
  return { service, prisma: prismaMock };
}

function replayInput() {
  return {
    pageId: 'page-1',
    receiptId: 'receipt-1',
    actor: { id: 'admin-1' } as AuthenticatedUser,
  };
}
