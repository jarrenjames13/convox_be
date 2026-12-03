import { ApplicationException } from '../../../core/common/application.exception';
import { PageSyncMode, PageSyncStatus } from '@prisma/client';
import { PrismaService } from '../../../core/database/prisma.service';
import { PageHistorySyncService } from './page-history-sync.service';

describe('PageHistorySyncService', () => {
  it('queues a bounded initial run and returns status without cursors', async () => {
    const run = makeRun();
    const { service, queue, transaction, pageSyncRun } = makeHarness({
      run,
      page: { liveCutoverAt: null, backfillPending: false },
    });

    const result = await service.requestRun({
      pageId: 'page-1',
      mode: PageSyncMode.INITIAL_BACKFILL,
      actorUserId: 'super-admin-1',
    });

    expect(result).toEqual(run);
    expect(result).not.toHaveProperty('conversationCursor');
    expect(result).not.toHaveProperty('messagesCursor');
    expect(result).not.toHaveProperty('currentMetaConversationId');
    expect(queue.add).toHaveBeenCalledWith(
      'facebook-page-history.sync',
      { runId: 'run-1' },
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      expect.objectContaining({ jobId: expect.any(String) }),
    );
    const requestJobOptions = (
      queue.add.mock.calls as unknown as Array<
        [string, { runId: string }, { jobId?: unknown }]
      >
    )[0]?.[2];
    expect(String(requestJobOptions?.jobId)).toMatch(/^run-1-/);
    expect(pageSyncRun.create).toHaveBeenCalledWith(
      expect.objectContaining({
        // Jest asymmetric matchers are intentionally typed as `any`.
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        data: expect.objectContaining({
          mode: PageSyncMode.INITIAL_BACKFILL,
          cutoffAtSnapshot: new Date('2026-01-01T00:00:00.000Z'),
        }),
      }),
    );
    expect(transaction.facebookPage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        data: { liveCutoverAt: expect.any(Date) },
      }),
    );
  });

  it('requires a confirmed backward cutoff before starting a backfill', async () => {
    const { service, queue } = makeHarness({
      page: { liveCutoverAt: new Date(), backfillPending: false },
    });

    await expect(
      service.requestRun({
        pageId: 'page-1',
        mode: PageSyncMode.BACKFILL,
        actorUserId: 'super-admin-1',
      }),
    ).rejects.toMatchObject({
      code: 'PAGE_BACKFILL_NOT_PENDING',
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      getStatus: expect.any(Function),
    } satisfies Partial<ApplicationException>);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('queues reconciliation while a confirmed history backfill is pending', async () => {
    const run = makeRun({ mode: PageSyncMode.RECONCILIATION });
    const { service, queue } = makeHarness({
      run,
      page: { liveCutoverAt: new Date(), backfillPending: true },
    });

    await expect(
      service.requestRun({
        pageId: 'page-1',
        mode: PageSyncMode.RECONCILIATION,
      }),
    ).resolves.toEqual(run);
    expect(queue.add).toHaveBeenCalledTimes(1);
  });

  it('replays only failed runs and queues only the run identifier', async () => {
    const failed = makeRun({ status: PageSyncStatus.QUEUED, attempts: 2 });
    const { service, queue, pageSyncRun } = makeHarness({
      page: { liveCutoverAt: new Date(), backfillPending: false },
      run: failed,
    });
    pageSyncRun.findFirst
      .mockResolvedValueOnce({
        id: 'run-1',
        mode: PageSyncMode.INITIAL_BACKFILL,
        status: PageSyncStatus.FAILED,
        cutoffAtSnapshot: new Date('2026-01-01T00:00:00.000Z'),
      })
      .mockResolvedValueOnce(null);
    pageSyncRun.update.mockResolvedValueOnce(failed);

    await service.replayFailedRun({
      pageId: 'page-1',
      runId: 'run-1',
      actorUserId: 'super-admin-1',
    });

    expect(queue.add).toHaveBeenCalledWith(
      'facebook-page-history.sync',
      { runId: 'run-1' },
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      expect.objectContaining({ jobId: expect.any(String) }),
    );
    const replayJobOptions = (
      queue.add.mock.calls as unknown as Array<
        [string, { runId: string }, { jobId?: unknown }]
      >
    )[0]?.[2];
    expect(String(replayJobOptions?.jobId)).toMatch(/^run-1-/);
    expect(pageSyncRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        data: expect.objectContaining({
          status: PageSyncStatus.QUEUED,
          attempts: 0,
          lastErrorCode: null,
          completedAt: null,
          cutoffAtSnapshot: new Date('2026-01-01T00:00:00.000Z'),
        }),
      }),
    );
  });

  it('resets invalid Graph cursors when replaying a failed run', async () => {
    const failed = makeRun({ status: PageSyncStatus.QUEUED, attempts: 2 });
    const { service, pageSyncRun } = makeHarness({ run: failed });
    pageSyncRun.findFirst
      .mockResolvedValueOnce({
        id: 'run-1',
        mode: PageSyncMode.INITIAL_BACKFILL,
        status: PageSyncStatus.FAILED,
        lastErrorCode: 'META_HISTORY_CURSOR_INVALID',
      })
      .mockResolvedValueOnce(null);
    pageSyncRun.update.mockResolvedValueOnce(failed);

    await service.replayFailedRun({
      pageId: 'page-1',
      runId: 'run-1',
      actorUserId: 'super-admin-1',
    });

    expect(pageSyncRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        data: expect.objectContaining({
          status: PageSyncStatus.QUEUED,
          conversationCursor: null,
          currentMetaConversationId: null,
          messagesCursor: null,
        }),
      }),
    );
  });

  it('restarts from the first page when a failed run has an outdated cutoff snapshot', async () => {
    const failed = makeRun({ attempts: 2 });
    const { service, pageSyncRun } = makeHarness({ run: failed });
    pageSyncRun.findFirst
      .mockResolvedValueOnce({
        id: 'run-1',
        mode: PageSyncMode.INITIAL_BACKFILL,
        status: PageSyncStatus.FAILED,
        lastErrorCode: null,
        cutoffAtSnapshot: new Date('2025-12-01T00:00:00.000Z'),
      })
      .mockResolvedValueOnce(null);
    pageSyncRun.update.mockResolvedValueOnce(failed);

    await service.replayFailedRun({
      pageId: 'page-1',
      runId: 'run-1',
      actorUserId: 'super-admin-1',
    });

    expect(pageSyncRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        data: expect.objectContaining({
          cutoffAtSnapshot: new Date('2026-01-01T00:00:00.000Z'),
          conversationCursor: null,
          currentMetaConversationId: null,
          messagesCursor: null,
        }),
      }),
    );
  });

  it('lists only the latest ten safe run projections', async () => {
    const run = makeRun();
    const { service, pageSyncRun } = makeHarness({ run });
    pageSyncRun.findMany.mockResolvedValue([run]);

    await expect(service.listRuns('page-1')).resolves.toEqual([run]);
    expect(pageSyncRun.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { pageId: 'page-1' },
        orderBy: { createdAt: 'desc' },
        take: 9,
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        select: expect.not.objectContaining({
          conversationCursor: true,
          messagesCursor: true,
          currentMetaConversationId: true,
        }),
      }),
    );
  });

  it('keeps the completed initial run visible when it is older than the newest nine', async () => {
    const latest = Array.from({ length: 9 }, (_, index) => ({
      ...baseRun(),
      id: `latest-${index}`,
      mode: PageSyncMode.RECONCILIATION,
      createdAt: new Date(
        `2026-01-${String(index + 10).padStart(2, '0')}T00:00:00Z`,
      ),
    }));
    const completedInitial = {
      ...baseRun(),
      id: 'old-initial',
      mode: PageSyncMode.INITIAL_BACKFILL,
      status: PageSyncStatus.COMPLETED,
      createdAt: new Date('2026-01-01T00:00:00Z'),
    };
    const { service, pageSyncRun } = makeHarness({});
    pageSyncRun.findMany.mockResolvedValue(latest);
    pageSyncRun.findFirst.mockResolvedValue(completedInitial);

    const runs = await service.listRuns('page-1');

    expect(runs).toHaveLength(10);
    expect(runs.map(({ id }) => id)).toContain('old-initial');
  });

  it('records scheduled runs with a null actor and explicit source metadata', async () => {
    const run = makeRun();
    const { service, transaction } = makeHarness({ run });

    await service.requestRun({
      pageId: 'page-1',
      mode: PageSyncMode.RECONCILIATION,
    });

    expect(transaction.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        data: expect.objectContaining({
          actorUserId: null,
          action: 'page.history_sync_requested',
          resourceId: run.id,
          metadata: {
            mode: PageSyncMode.RECONCILIATION,
            initiatedBy: 'scheduler',
          },
        }),
      }),
    );
  });

  it('requeues a stale running run after marking the worker interruption safely', async () => {
    const { service, queue, pageSyncRun } = makeHarness({});
    pageSyncRun.findMany.mockResolvedValue([
      {
        id: 'stale-run',
        status: PageSyncStatus.RUNNING,
        attempts: 2,
      },
    ]);
    pageSyncRun.updateMany.mockResolvedValue({ count: 1 });

    await service.recoverStaleRuns();

    expect(pageSyncRun.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        where: expect.objectContaining({
          id: 'stale-run',
          status: PageSyncStatus.RUNNING,
        }),
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        data: expect.objectContaining({
          status: PageSyncStatus.COOLDOWN,
          lastErrorCode: 'SYNC_WORKER_INTERRUPTED',
        }),
      }),
    );
    expect(queue.add).toHaveBeenCalledWith(
      'facebook-page-history.sync',
      { runId: 'stale-run' },
      expect.objectContaining({ attempts: 1 }),
    );
  });

  it('recovers a cooldown run if its delayed queue job was lost', async () => {
    const { service, queue, pageSyncRun } = makeHarness({});
    pageSyncRun.findMany.mockResolvedValue([
      {
        id: 'rate-limited-run',
        status: PageSyncStatus.COOLDOWN,
        attempts: 2,
        lastErrorCode: 'META_HISTORY_RATE_LIMITED',
      },
    ]);
    pageSyncRun.updateMany.mockResolvedValue({ count: 1 });

    await service.recoverStaleRuns();

    expect(pageSyncRun.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        where: expect.objectContaining({
          id: 'rate-limited-run',
          status: PageSyncStatus.COOLDOWN,
          lastErrorCode: 'META_HISTORY_RATE_LIMITED',
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          updatedAt: expect.objectContaining({ lt: expect.any(Date) }),
        }),
      }),
    );
    expect(queue.add).toHaveBeenCalledWith(
      'facebook-page-history.sync',
      { runId: 'rate-limited-run' },
      expect.objectContaining({ attempts: 1 }),
    );
  });
});

function makeHarness(input: {
  run?: ReturnType<typeof makeRun>;
  page?: {
    liveCutoverAt: Date | null;
    backfillPending: boolean;
    credentialRef?: string | null;
  };
}) {
  const run = input.run ?? makeRun();
  const page = {
    id: 'page-1',
    isActive: true,
    cutoffAt: new Date('2026-01-01T00:00:00.000Z'),
    liveCutoverAt: input.page?.liveCutoverAt ?? null,
    backfillPending: input.page?.backfillPending ?? false,
    credentialRef: input.page?.credentialRef ?? 'credential-1',
  };
  const pageSyncRun = {
    findFirst: jest.fn().mockResolvedValue(null),
    create: jest.fn().mockResolvedValue(run),
    update: jest.fn().mockResolvedValue(run),
    findMany: jest.fn().mockResolvedValue([]),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  };
  const transaction = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: 'page-1' }]),
    facebookPage: {
      findUniqueOrThrow: jest.fn().mockResolvedValue(page),
      update: jest.fn().mockResolvedValue(undefined),
    },
    pageSyncRun,
    auditLog: { create: jest.fn().mockResolvedValue(undefined) },
  };
  const prisma = {
    $transaction: jest.fn((callback: (tx: typeof transaction) => unknown) =>
      callback(transaction),
    ),
    pageSyncRun: {
      findFirst: pageSyncRun.findFirst,
      updateMany: pageSyncRun.updateMany,
      findMany: pageSyncRun.findMany,
    },
    facebookPage: {
      findUnique: jest.fn().mockResolvedValue({ id: 'page-1' }),
    },
  } as unknown as PrismaService;
  const queue = { add: jest.fn().mockResolvedValue(undefined) };
  const service = new PageHistorySyncService(prisma, queue as never);
  return { service, queue, transaction, pageSyncRun, prisma };
}

function makeRun(overrides: Partial<ReturnType<typeof baseRun>> = {}) {
  return { ...baseRun(), ...overrides };
}

function baseRun() {
  return {
    id: 'run-1',
    pageId: 'page-1',
    mode: PageSyncMode.INITIAL_BACKFILL as PageSyncMode,
    status: PageSyncStatus.QUEUED,
    cutoffAtSnapshot: new Date('2026-01-01T00:00:00.000Z'),
    pagesScanned: 0,
    conversationsScanned: 0,
    conversationsImported: 0,
    messagesImported: 0,
    messagesSkipped: 0,
    hasMore: false,
    attempts: 0,
    lastErrorCode: null,
    startedAt: null,
    completedAt: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  };
}
