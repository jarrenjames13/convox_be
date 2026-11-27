import { ApplicationException } from '../../../../core/common/application.exception';
import { PrismaService } from '../../../../core/database/prisma.service';
import { PageSyncMode } from '@prisma/client';
import { PageHistorySyncService } from '../../application/page-history-sync.service';
import {
  PAGE_HISTORY_SYNC_RECONCILIATION_SCHEDULE_EVERY_MS,
  PAGE_HISTORY_SYNC_RECONCILIATION_SCHEDULE_JOB,
} from '../../application/page-history-sync.constants';
import { PageHistorySyncScheduler } from './page-history-sync.scheduler';

describe('PageHistorySyncScheduler', () => {
  it('registers a stable repeatable job so scheduling survives restarts', async () => {
    const { scheduler, queue } = makeHarness();

    await scheduler.onModuleInit();

    expect(queue.upsertJobScheduler).toHaveBeenCalledWith(
      'page-history-reconciliation-schedule',
      { every: PAGE_HISTORY_SYNC_RECONCILIATION_SCHEDULE_EVERY_MS },
      expect.objectContaining({
        name: PAGE_HISTORY_SYNC_RECONCILIATION_SCHEDULE_JOB,
        data: {},
      }),
    );
  });

  it('requests one bounded reconciliation per active configured Page', async () => {
    const { scheduler, syncs, prisma } = makeHarness({
      pages: [{ id: 'page-1' }, { id: 'page-2' }],
    });

    await scheduler.dispatch();

    expect(syncs.requestRun.mock.calls).toEqual([
      [{ pageId: 'page-1', mode: PageSyncMode.RECONCILIATION }],
      [{ pageId: 'page-2', mode: PageSyncMode.RECONCILIATION }],
    ]);
    expect(prisma.facebookPage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          isActive: true,
          credentialRef: { not: null },
          cutoffAt: { not: null },
          backfillPending: false,
        },
      }),
    );
  });

  it('continues past Pages that already have an active run', async () => {
    const { scheduler, syncs } = makeHarness({
      pages: [{ id: 'page-1' }, { id: 'page-2' }],
    });
    syncs.requestRun
      .mockRejectedValueOnce(
        new ApplicationException(
          'PAGE_SYNC_ALREADY_ACTIVE',
          'A history sync is already active for this Page.',
          409,
        ),
      )
      .mockResolvedValueOnce({});

    await expect(scheduler.dispatch()).resolves.toBeUndefined();
    expect(syncs.requestRun.mock.calls).toHaveLength(2);
  });
});

function makeHarness(input: { pages?: Array<{ id: string }> } = {}) {
  const queue = {
    add: jest.fn().mockResolvedValue(undefined),
    upsertJobScheduler: jest.fn().mockResolvedValue(undefined),
  };
  const prismaMock = {
    facebookPage: {
      findMany: jest.fn().mockResolvedValue(input.pages ?? []),
    },
  };
  const prisma = prismaMock as unknown as PrismaService;
  const syncs = {
    requestRun: jest.fn().mockResolvedValue({}),
    recoverStaleRuns: jest.fn().mockResolvedValue(undefined),
  } as unknown as PageHistorySyncService & {
    requestRun: jest.Mock;
  };
  const scheduler = new PageHistorySyncScheduler(prisma, syncs, queue as never);
  return { scheduler, queue, syncs, prisma: prismaMock };
}
