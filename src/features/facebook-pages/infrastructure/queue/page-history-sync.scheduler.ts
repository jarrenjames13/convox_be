import { Injectable, OnModuleInit } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { PageSyncMode } from '@prisma/client';
import type { Queue } from 'bullmq';
import { ApplicationException } from '../../../../core/common/application.exception';
import { PrismaService } from '../../../../core/database/prisma.service';
import {
  PAGE_HISTORY_SYNC_QUEUE,
  PAGE_HISTORY_SYNC_RECONCILIATION_SCHEDULE_EVERY_MS,
  PAGE_HISTORY_SYNC_RECONCILIATION_SCHEDULE_JOB,
  PAGE_HISTORY_SYNC_RECOVERY_SCHEDULE_EVERY_MS,
  PAGE_HISTORY_SYNC_RECOVERY_SCHEDULE_JOB,
} from '../../application/page-history-sync.constants';
import { PageHistorySyncService } from '../../application/page-history-sync.service';

@Injectable()
export class PageHistorySyncScheduler implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly syncs: PageHistorySyncService,
    @InjectQueue(PAGE_HISTORY_SYNC_QUEUE)
    private readonly queue: Queue,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.queue.upsertJobScheduler(
      'page-history-reconciliation-schedule',
      { every: PAGE_HISTORY_SYNC_RECONCILIATION_SCHEDULE_EVERY_MS },
      {
        name: PAGE_HISTORY_SYNC_RECONCILIATION_SCHEDULE_JOB,
        data: {},
        opts: { removeOnComplete: true, removeOnFail: 1000 },
      },
    );
    await this.queue.upsertJobScheduler(
      'page-history-recovery-schedule',
      { every: PAGE_HISTORY_SYNC_RECOVERY_SCHEDULE_EVERY_MS },
      {
        name: PAGE_HISTORY_SYNC_RECOVERY_SCHEDULE_JOB,
        data: {},
        opts: { removeOnComplete: true, removeOnFail: 1000 },
      },
    );
    await this.recover();
  }

  recover(): Promise<void> {
    return this.syncs.recoverStaleRuns();
  }

  async dispatch(): Promise<void> {
    const pages = await this.prisma.facebookPage.findMany({
      where: {
        isActive: true,
        credentialRef: { not: null },
        cutoffAt: { not: null },
      },
      select: { id: true },
      orderBy: { id: 'asc' },
    });

    for (const page of pages) {
      try {
        await this.syncs.requestRun({
          pageId: page.id,
          mode: PageSyncMode.RECONCILIATION,
        });
      } catch (error) {
        if (!isExpectedSkip(error)) throw error;
      }
    }
  }
}

function isExpectedSkip(error: unknown): boolean {
  return (
    error instanceof ApplicationException &&
    [
      'PAGE_SYNC_ALREADY_ACTIVE',
      'FACEBOOK_PAGE_CREDENTIAL_MISSING',
      'FACEBOOK_PAGE_NOT_ACTIVE',
      'FACEBOOK_PAGE_CONFIGURATION_NOT_READY',
    ].includes(error.code)
  );
}
