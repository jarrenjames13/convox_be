import { HttpStatus, Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { PageSyncMode, PageSyncStatus, Prisma } from '@prisma/client';
import type { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { ApplicationException } from '../../../core/common/application.exception';
import { PrismaService } from '../../../core/database/prisma.service';
import {
  PAGE_HISTORY_SYNC_JOB,
  PAGE_HISTORY_SYNC_MAX_DELAY_MS,
  PAGE_HISTORY_SYNC_QUEUE,
  PAGE_HISTORY_SYNC_STALE_RUN_RECOVERY_MS,
} from './page-history-sync.constants';

const SAFE_RUN_SELECT = {
  id: true,
  pageId: true,
  mode: true,
  status: true,
  cutoffAtSnapshot: true,
  pagesScanned: true,
  conversationsScanned: true,
  conversationsImported: true,
  messagesImported: true,
  messagesSkipped: true,
  hasMore: true,
  attempts: true,
  lastErrorCode: true,
  startedAt: true,
  completedAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.PageSyncRunSelect;

export type SafePageSyncRun = Prisma.PageSyncRunGetPayload<{
  select: typeof SAFE_RUN_SELECT;
}>;

@Injectable()
export class PageHistorySyncService {
  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(PAGE_HISTORY_SYNC_QUEUE)
    private readonly queue: Queue<{ runId: string }>,
  ) {}

  async requestRun(input: {
    pageId: string;
    mode: PageSyncMode;
    actorUserId?: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<SafePageSyncRun> {
    const run = await this.prisma.$transaction(async (transaction) => {
      const locked = await transaction.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM facebook_pages WHERE id = ${input.pageId}::uuid FOR UPDATE
      `;
      if (!locked.length) this.pageNotFound();

      const page = await transaction.facebookPage.findUniqueOrThrow({
        where: { id: input.pageId },
        select: {
          id: true,
          isActive: true,
          cutoffAt: true,
          backfillPending: true,
          liveCutoverAt: true,
          credentialRef: true,
        },
      });
      if (!page.isActive) {
        throw new ApplicationException(
          'FACEBOOK_PAGE_NOT_ACTIVE',
          'The Facebook Page must be active before history can sync.',
          HttpStatus.CONFLICT,
        );
      }
      if (!page.cutoffAt) {
        throw new ApplicationException(
          'FACEBOOK_PAGE_CONFIGURATION_NOT_READY',
          'Set a conversation start date before syncing Page history.',
          HttpStatus.CONFLICT,
        );
      }
      if (!page.credentialRef) {
        throw new ApplicationException(
          'FACEBOOK_PAGE_CREDENTIAL_MISSING',
          'A Page access token is required before syncing history.',
          HttpStatus.CONFLICT,
        );
      }

      const active = await transaction.pageSyncRun.findFirst({
        where: {
          pageId: input.pageId,
          status: {
            in: [
              PageSyncStatus.QUEUED,
              PageSyncStatus.RUNNING,
              PageSyncStatus.COOLDOWN,
            ],
          },
        },
        select: { id: true },
      });
      if (active) {
        throw new ApplicationException(
          'PAGE_SYNC_ALREADY_ACTIVE',
          'A history sync is already active for this Page.',
          HttpStatus.CONFLICT,
        );
      }

      if (input.mode === PageSyncMode.BACKFILL && !page.backfillPending) {
        throw new ApplicationException(
          'PAGE_BACKFILL_NOT_PENDING',
          'This Page does not have a confirmed history backfill pending.',
          HttpStatus.CONFLICT,
        );
      }
      if (input.mode === PageSyncMode.RECONCILIATION && page.backfillPending) {
        throw new ApplicationException(
          'PAGE_BACKFILL_PENDING',
          'Complete the confirmed history backfill before reconciling live events.',
          HttpStatus.CONFLICT,
        );
      }
      if (input.mode === PageSyncMode.INITIAL_BACKFILL) {
        const completedInitial = await transaction.pageSyncRun.findFirst({
          where: {
            pageId: input.pageId,
            mode: PageSyncMode.INITIAL_BACKFILL,
            status: PageSyncStatus.COMPLETED,
          },
          select: { id: true },
        });
        if (completedInitial) {
          throw new ApplicationException(
            'PAGE_INITIAL_SYNC_ALREADY_COMPLETED',
            'The initial history sync has already completed for this Page.',
            HttpStatus.CONFLICT,
          );
        }
      }

      const previousPartial = await transaction.pageSyncRun.findFirst({
        where: {
          pageId: input.pageId,
          mode: input.mode,
          status: PageSyncStatus.PARTIAL,
          hasMore: true,
          cutoffAtSnapshot: page.cutoffAt,
        },
        orderBy: { createdAt: 'desc' },
        select: {
          conversationCursor: true,
          currentMetaConversationId: true,
          messagesCursor: true,
        },
      });

      const created = await transaction.pageSyncRun.create({
        data: {
          pageId: input.pageId,
          mode: input.mode,
          status: PageSyncStatus.QUEUED,
          cutoffAtSnapshot: page.cutoffAt,
          ...(previousPartial
            ? {
                conversationCursor: previousPartial.conversationCursor,
                currentMetaConversationId:
                  previousPartial.currentMetaConversationId,
                messagesCursor: previousPartial.messagesCursor,
                hasMore: true,
              }
            : {}),
          ...(input.actorUserId
            ? { requestedByUserId: input.actorUserId }
            : {}),
        },
        select: SAFE_RUN_SELECT,
      });

      if (
        input.mode === PageSyncMode.INITIAL_BACKFILL &&
        page.liveCutoverAt === null
      ) {
        await transaction.facebookPage.update({
          where: { id: page.id },
          data: { liveCutoverAt: new Date() },
        });
      }

      await transaction.auditLog.create({
        data: {
          actorUserId: input.actorUserId ?? null,
          action: 'page.history_sync_requested',
          resourceType: 'facebook_page_sync_run',
          resourceId: created.id,
          ipAddress: input.ipAddress,
          userAgent: input.userAgent,
          metadata: {
            mode: input.mode,
            initiatedBy: input.actorUserId ? 'user' : 'scheduler',
          },
        },
      });
      return created;
    });

    await this.enqueue(run.id);
    return run;
  }

  async getRun(pageId: string, runId: string): Promise<SafePageSyncRun> {
    const run = await this.prisma.pageSyncRun.findFirst({
      where: { id: runId, pageId },
      select: SAFE_RUN_SELECT,
    });
    if (!run) this.runNotFound();
    return run;
  }

  async listRuns(pageId: string): Promise<SafePageSyncRun[]> {
    const page = await this.prisma.facebookPage.findUnique({
      where: { id: pageId },
      select: { id: true },
    });
    if (!page) this.pageNotFound();
    const [latest, latestCompletedInitial] = await Promise.all([
      this.prisma.pageSyncRun.findMany({
        where: { pageId },
        orderBy: { createdAt: 'desc' },
        take: 9,
        select: SAFE_RUN_SELECT,
      }),
      this.prisma.pageSyncRun.findFirst({
        where: {
          pageId,
          mode: PageSyncMode.INITIAL_BACKFILL,
          status: PageSyncStatus.COMPLETED,
        },
        orderBy: { createdAt: 'desc' },
        select: SAFE_RUN_SELECT,
      }),
    ]);
    const byId = new Map(latest.map((run) => [run.id, run]));
    if (latestCompletedInitial) {
      byId.set(latestCompletedInitial.id, latestCompletedInitial);
    }
    return [...byId.values()]
      .sort(
        (left, right) => right.createdAt.getTime() - left.createdAt.getTime(),
      )
      .slice(0, 10);
  }

  async recoverStaleRuns(): Promise<void> {
    const now = new Date();
    const staleBefore = new Date(
      now.getTime() - PAGE_HISTORY_SYNC_STALE_RUN_RECOVERY_MS,
    );
    const delayedRetryStaleBefore = new Date(
      now.getTime() -
        PAGE_HISTORY_SYNC_MAX_DELAY_MS -
        PAGE_HISTORY_SYNC_STALE_RUN_RECOVERY_MS,
    );
    const staleRuns = await this.prisma.pageSyncRun.findMany({
      where: {
        OR: [
          { status: PageSyncStatus.RUNNING, updatedAt: { lt: staleBefore } },
          { status: PageSyncStatus.QUEUED, updatedAt: { lt: staleBefore } },
          {
            status: PageSyncStatus.COOLDOWN,
            lastErrorCode: 'SYNC_WORKER_INTERRUPTED',
            updatedAt: { lt: staleBefore },
          },
          {
            status: PageSyncStatus.COOLDOWN,
            lastErrorCode: { not: 'SYNC_WORKER_INTERRUPTED' },
            updatedAt: { lt: delayedRetryStaleBefore },
          },
        ],
      },
      select: { id: true, status: true, attempts: true, lastErrorCode: true },
    });

    for (const run of staleRuns) {
      const staleWhere =
        run.status === PageSyncStatus.RUNNING
          ? {
              id: run.id,
              status: PageSyncStatus.RUNNING,
              updatedAt: { lt: staleBefore },
            }
          : run.status === PageSyncStatus.QUEUED
            ? {
                id: run.id,
                status: PageSyncStatus.QUEUED,
                updatedAt: { lt: staleBefore },
              }
            : {
                id: run.id,
                status: PageSyncStatus.COOLDOWN,
                lastErrorCode: run.lastErrorCode,
                updatedAt: {
                  lt:
                    run.lastErrorCode === 'SYNC_WORKER_INTERRUPTED'
                      ? staleBefore
                      : delayedRetryStaleBefore,
                },
              };
      const claimed =
        run.status === PageSyncStatus.RUNNING
          ? await this.prisma.pageSyncRun.updateMany({
              where: staleWhere,
              data: {
                status: PageSyncStatus.COOLDOWN,
                hasMore: true,
                lastErrorCode: 'SYNC_WORKER_INTERRUPTED',
                completedAt: null,
              },
            })
          : await this.prisma.pageSyncRun.updateMany({
              where: staleWhere,
              data: { updatedAt: now },
            });
      if (claimed.count !== 1) continue;

      try {
        await this.queue.add(
          PAGE_HISTORY_SYNC_JOB,
          { runId: run.id },
          {
            jobId: `${run.id}-recovery-${now.getTime()}`,
            attempts: 1,
            removeOnComplete: 1000,
            removeOnFail: 1000,
          },
        );
      } catch {
        await this.prisma.pageSyncRun.updateMany({
          where: {
            id: run.id,
            status: { in: [PageSyncStatus.QUEUED, PageSyncStatus.COOLDOWN] },
          },
          data: {
            status: PageSyncStatus.FAILED,
            lastErrorCode: 'SYNC_QUEUE_UNAVAILABLE',
            completedAt: new Date(),
          },
        });
      }
    }
  }

  async replayFailedRun(input: {
    pageId: string;
    runId: string;
    actorUserId: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<SafePageSyncRun> {
    const run = await this.prisma.$transaction(async (transaction) => {
      const locked = await transaction.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM facebook_pages WHERE id = ${input.pageId}::uuid FOR UPDATE
      `;
      if (!locked.length) this.pageNotFound();

      const page = await transaction.facebookPage.findUniqueOrThrow({
        where: { id: input.pageId },
        select: {
          isActive: true,
          cutoffAt: true,
          credentialRef: true,
          backfillPending: true,
        },
      });
      if (!page.isActive) {
        throw new ApplicationException(
          'FACEBOOK_PAGE_NOT_ACTIVE',
          'The Facebook Page must be active before replaying history sync.',
          HttpStatus.CONFLICT,
        );
      }
      if (!page.cutoffAt || !page.credentialRef) {
        throw new ApplicationException(
          'FACEBOOK_PAGE_CONFIGURATION_NOT_READY',
          'A start date and Page access token are required before replaying history sync.',
          HttpStatus.CONFLICT,
        );
      }

      const current = await transaction.pageSyncRun.findFirst({
        where: { id: input.runId, pageId: input.pageId },
        select: {
          id: true,
          mode: true,
          status: true,
          lastErrorCode: true,
          cutoffAtSnapshot: true,
        },
      });
      if (!current) this.runNotFound();
      if (current.status !== PageSyncStatus.FAILED) {
        throw new ApplicationException(
          'PAGE_SYNC_RUN_NOT_FAILED',
          'Only failed history sync runs can be replayed.',
          HttpStatus.CONFLICT,
        );
      }
      if (current.mode === PageSyncMode.BACKFILL && !page.backfillPending) {
        throw new ApplicationException(
          'PAGE_BACKFILL_NOT_PENDING',
          'This Page no longer has a confirmed history backfill pending.',
          HttpStatus.CONFLICT,
        );
      }

      const active = await transaction.pageSyncRun.findFirst({
        where: {
          pageId: input.pageId,
          status: {
            in: [
              PageSyncStatus.QUEUED,
              PageSyncStatus.RUNNING,
              PageSyncStatus.COOLDOWN,
            ],
          },
        },
        select: { id: true },
      });
      if (active) {
        throw new ApplicationException(
          'PAGE_SYNC_ALREADY_ACTIVE',
          'A history sync is already active for this Page.',
          HttpStatus.CONFLICT,
        );
      }

      const resetCursor =
        current.cutoffAtSnapshot?.getTime() !== page.cutoffAt.getTime() ||
        current.lastErrorCode === 'META_HISTORY_CURSOR_INVALID';
      const replayed = await transaction.pageSyncRun.update({
        where: { id: current.id },
        data: {
          status: PageSyncStatus.QUEUED,
          attempts: 0,
          lastErrorCode: null,
          completedAt: null,
          cutoffAtSnapshot: page.cutoffAt,
          ...(resetCursor
            ? {
                conversationCursor: null,
                currentMetaConversationId: null,
                messagesCursor: null,
              }
            : {}),
        },
        select: SAFE_RUN_SELECT,
      });
      await transaction.auditLog.create({
        data: {
          actorUserId: input.actorUserId,
          action: 'page.history_sync_replayed',
          resourceType: 'facebook_page_sync_run',
          resourceId: replayed.id,
          ipAddress: input.ipAddress,
          userAgent: input.userAgent,
          metadata: { mode: replayed.mode },
        },
      });
      return replayed;
    });

    await this.enqueue(run.id);
    return run;
  }

  private async enqueue(runId: string): Promise<void> {
    try {
      await this.queue.add(
        PAGE_HISTORY_SYNC_JOB,
        { runId },
        {
          jobId: `${runId}-${randomUUID()}`,
          attempts: 1,
          removeOnComplete: 1000,
          removeOnFail: 1000,
        },
      );
    } catch {
      await this.prisma.pageSyncRun.updateMany({
        where: {
          id: runId,
          status: PageSyncStatus.QUEUED,
        },
        data: {
          status: PageSyncStatus.FAILED,
          lastErrorCode: 'SYNC_QUEUE_UNAVAILABLE',
          completedAt: new Date(),
        },
      });
      throw new ApplicationException(
        'PAGE_SYNC_QUEUE_UNAVAILABLE',
        'The Page history sync could not be queued. Try again later.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
  }

  private pageNotFound(): never {
    throw new ApplicationException(
      'FACEBOOK_PAGE_NOT_FOUND',
      'Facebook Page not found.',
      HttpStatus.NOT_FOUND,
    );
  }

  private runNotFound(): never {
    throw new ApplicationException(
      'PAGE_SYNC_RUN_NOT_FOUND',
      'Page history sync run not found.',
      HttpStatus.NOT_FOUND,
    );
  }
}
