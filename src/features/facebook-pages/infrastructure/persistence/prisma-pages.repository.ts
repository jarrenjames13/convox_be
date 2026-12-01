import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  MessageDirection,
  PageConnectionStatus,
  PageSyncStatus,
  ReplyDeadlineState,
  UserRole,
} from '@prisma/client';
import { PrismaService } from '../../../../core/database/prisma.service';
import { PrismaAssignmentRepository } from '../../../assignments/infrastructure/persistence/prisma-assignment.repository';
import {
  PageConfiguration,
  PageCredentialRecord,
  PageAgentInput,
  PageSummary,
  PagesRepository,
} from '../../application/pages-repository.port';

const pageConfigurationSelection = {
  id: true,
  metaPageId: true,
  name: true,
  category: true,
  isActive: true,
  humanAgentEnabled: true,
  conversationStartDate: true,
  timeZone: true,
  cutoffAt: true,
  credentialRef: true,
  connectionStatus: true,
  lastConnectionCheckAt: true,
  lastSyncAt: true,
  backfillPending: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.FacebookPageSelect;

@Injectable()
export class PrismaPagesRepository implements PagesRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly assignments: PrismaAssignmentRepository,
  ) {}

  listPageConfigurations(): Promise<PageConfiguration[]> {
    return this.prisma.facebookPage.findMany({
      select: pageConfigurationSelection,
      orderBy: { name: 'asc' },
    });
  }

  findPageConfiguration(id: string): Promise<PageConfiguration | null> {
    return this.prisma.facebookPage.findUnique({
      where: { id },
      select: pageConfigurationSelection,
    });
  }

  findPageCredential(secretRef: string): Promise<PageCredentialRecord | null> {
    return this.prisma.pageCredential.findUnique({
      where: { secretRef },
      select: {
        secretRef: true,
        keyId: true,
        encryptedToken: true,
        nonce: true,
        authTag: true,
      },
    });
  }

  createPageConfiguration(input: {
    metaPageId: string;
    name: string;
    category?: string | null;
    humanAgentEnabled?: boolean;
    conversationStartDate: Date;
    timeZone: string;
    cutoffAt: Date;
    credential: PageCredentialRecord;
    actorUserId: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<PageConfiguration> {
    return this.prisma.$transaction(async (transaction) => {
      await transaction.pageCredential.create({ data: input.credential });
      const page = await transaction.facebookPage.create({
        data: {
          metaPageId: input.metaPageId,
          name: input.name,
          category: input.category,
          isActive: false,
          humanAgentEnabled: input.humanAgentEnabled ?? false,
          credentialRef: input.credential.secretRef,
          conversationStartDate: input.conversationStartDate,
          timeZone: input.timeZone,
          cutoffAt: input.cutoffAt,
          connectionStatus: PageConnectionStatus.UNCHECKED,
        },
        select: pageConfigurationSelection,
      });
      await transaction.auditLog.create({
        data: {
          actorUserId: input.actorUserId,
          action: 'page.created',
          resourceType: 'facebook_page',
          resourceId: page.id,
          ipAddress: input.ipAddress,
          userAgent: input.userAgent,
          metadata: {
            metaPageId: page.metaPageId,
            timeZone: page.timeZone,
            humanAgentEnabled: page.humanAgentEnabled,
            conversationStartDate: input.conversationStartDate
              .toISOString()
              .slice(0, 10),
            credentialConfigured: true,
          } satisfies Prisma.InputJsonValue,
        },
      });
      return page;
    });
  }

  updatePageConfiguration(input: {
    id: string;
    name?: string;
    category?: string | null;
    humanAgentEnabled?: boolean;
    conversationStartDate?: Date;
    timeZone?: string;
    cutoffAt?: Date;
    confirmBackfill?: boolean;
    credential?: PageCredentialRecord;
    actorUserId: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<
    | { status: 'updated'; page: PageConfiguration }
    | { status: 'missing' }
    | { status: 'backfill_confirmation_required' }
    | { status: 'sync_active' }
  > {
    return this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM facebook_pages WHERE id = ${input.id}::uuid FOR UPDATE
      `;
      const current = await transaction.facebookPage.findUnique({
        where: { id: input.id },
        select: {
          id: true,
          credentialRef: true,
          cutoffAt: true,
          backfillPending: true,
          name: true,
          category: true,
          conversationStartDate: true,
          timeZone: true,
        },
      });
      if (!current) return { status: 'missing' };
      const changesCutoff =
        input.cutoffAt !== undefined &&
        input.cutoffAt.getTime() !== current.cutoffAt?.getTime();
      if (changesCutoff) {
        const activeSync = await transaction.pageSyncRun.findFirst({
          where: {
            pageId: input.id,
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
        if (activeSync) return { status: 'sync_active' };
      }
      const movesCutoffBackwards =
        input.cutoffAt !== undefined &&
        current.cutoffAt !== null &&
        input.cutoffAt < current.cutoffAt;
      const movesCutoffForward =
        input.cutoffAt !== undefined &&
        (current.cutoffAt === null || input.cutoffAt > current.cutoffAt);
      if (movesCutoffBackwards && !input.confirmBackfill) {
        return { status: 'backfill_confirmation_required' };
      }

      if (input.credential) {
        await transaction.pageCredential.create({ data: input.credential });
      }
      const page = await transaction.facebookPage.update({
        where: { id: input.id },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.category !== undefined ? { category: input.category } : {}),
          ...(input.humanAgentEnabled !== undefined
            ? { humanAgentEnabled: input.humanAgentEnabled }
            : {}),
          ...(input.conversationStartDate !== undefined
            ? { conversationStartDate: input.conversationStartDate }
            : {}),
          ...(input.timeZone !== undefined ? { timeZone: input.timeZone } : {}),
          ...(input.cutoffAt !== undefined ? { cutoffAt: input.cutoffAt } : {}),
          ...(movesCutoffBackwards ? { backfillPending: true } : {}),
          ...(input.credential
            ? {
                credentialRef: input.credential.secretRef,
                connectionStatus: PageConnectionStatus.UNCHECKED,
                lastConnectionCheckAt: null,
                isActive: false,
              }
            : {}),
        },
        select: pageConfigurationSelection,
      });

      if (movesCutoffForward && input.cutoffAt !== undefined) {
        await this.cancelDeadlinesOutsideForwardCutoff(
          transaction,
          input.id,
          input.cutoffAt,
        );
      }

      if (input.credential && current.credentialRef) {
        await transaction.pageCredential.deleteMany({
          where: { secretRef: current.credentialRef },
        });
      }

      const changedFields = [
        ...(input.name !== undefined ? ['name'] : []),
        ...(input.category !== undefined ? ['category'] : []),
        ...(input.humanAgentEnabled !== undefined ? ['humanAgentEnabled'] : []),
        ...(input.conversationStartDate !== undefined
          ? ['conversationStartDate']
          : []),
        ...(input.timeZone !== undefined ? ['timeZone'] : []),
        ...(input.cutoffAt !== undefined ? ['cutoffAt'] : []),
      ];
      await transaction.auditLog.create({
        data: {
          actorUserId: input.actorUserId,
          action: 'page.updated',
          resourceType: 'facebook_page',
          resourceId: input.id,
          ipAddress: input.ipAddress,
          userAgent: input.userAgent,
          metadata: {
            changedFields,
            humanAgentEnabled: page.humanAgentEnabled,
            credentialRotated: Boolean(input.credential),
            cutoffMovedBackwards: movesCutoffBackwards,
            backfillPending: page.backfillPending,
          } satisfies Prisma.InputJsonValue,
        },
      });
      return { status: 'updated', page };
    });
  }

  private async cancelDeadlinesOutsideForwardCutoff(
    transaction: Prisma.TransactionClient,
    pageId: string,
    cutoffAt: Date,
  ): Promise<void> {
    // Deadlines keep their audit timestamps but no trigger-message ID, so
    // retain only those with an in-scope inbound message still awaiting reply.
    const pendingDeadlines =
      await transaction.conversationReplyDeadline.findMany({
        where: {
          pageId,
          state: {
            in: [ReplyDeadlineState.ACTIVE, ReplyDeadlineState.OVERDUE],
          },
        },
        select: {
          id: true,
          conversation: {
            select: {
              lastHumanReplyAt: true,
              messages: {
                where: {
                  direction: MessageDirection.INBOUND,
                  sentAt: { gte: cutoffAt },
                },
                orderBy: [{ sentAt: 'desc' }, { id: 'desc' }],
                take: 1,
                select: { sentAt: true },
              },
            },
          },
        },
      });
    const invalidDeadlineIds = pendingDeadlines
      .filter(({ conversation }) => {
        const latestInbound = conversation.messages[0];
        return (
          !latestInbound ||
          (conversation.lastHumanReplyAt !== null &&
            latestInbound.sentAt <= conversation.lastHumanReplyAt)
        );
      })
      .map(({ id }) => id);
    if (!invalidDeadlineIds.length) return;

    await transaction.conversationReplyDeadline.updateMany({
      where: {
        id: { in: invalidDeadlineIds },
        pageId,
        state: {
          in: [ReplyDeadlineState.ACTIVE, ReplyDeadlineState.OVERDUE],
        },
      },
      data: { state: ReplyDeadlineState.CANCELLED },
    });
  }

  updatePageConnectionCheck(input: {
    id: string;
    isHealthy: boolean;
    name?: string;
    category?: string | null;
    actorUserId: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<PageConfiguration | null> {
    return this.prisma.$transaction(async (transaction) => {
      const existing = await transaction.facebookPage.findUnique({
        where: { id: input.id },
        select: { id: true },
      });
      if (!existing) return null;
      const page = await transaction.facebookPage.update({
        where: { id: input.id },
        data: {
          connectionStatus: input.isHealthy
            ? PageConnectionStatus.HEALTHY
            : PageConnectionStatus.UNHEALTHY,
          lastConnectionCheckAt: new Date(),
          ...(!input.isHealthy ? { isActive: false } : {}),
          ...(input.isHealthy && input.name ? { name: input.name } : {}),
          ...(input.isHealthy && input.category !== undefined
            ? { category: input.category }
            : {}),
        },
        select: pageConfigurationSelection,
      });
      await transaction.auditLog.create({
        data: {
          actorUserId: input.actorUserId,
          action: 'page.connection_checked',
          resourceType: 'facebook_page',
          resourceId: input.id,
          ipAddress: input.ipAddress,
          userAgent: input.userAgent,
          metadata: {
            connectionStatus: page.connectionStatus,
          } satisfies Prisma.InputJsonValue,
        },
      });
      return page;
    });
  }

  setPageActive(input: {
    id: string;
    isActive: boolean;
    actorUserId: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<
    | { status: 'updated'; page: PageConfiguration }
    | { status: 'missing' }
    | { status: 'not_ready' }
  > {
    return this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM facebook_pages WHERE id = ${input.id}::uuid FOR UPDATE
      `;
      const current = await transaction.facebookPage.findUnique({
        where: { id: input.id },
        select: {
          isActive: true,
          credentialRef: true,
          conversationStartDate: true,
          cutoffAt: true,
          connectionStatus: true,
          liveCutoverAt: true,
        },
      });
      if (!current) return { status: 'missing' };
      if (
        input.isActive &&
        (!current.credentialRef ||
          !current.conversationStartDate ||
          !current.cutoffAt ||
          current.connectionStatus !== PageConnectionStatus.HEALTHY)
      ) {
        return { status: 'not_ready' };
      }
      const page = await transaction.facebookPage.update({
        where: { id: input.id },
        data: {
          isActive: input.isActive,
          ...(!current.isActive &&
          input.isActive &&
          current.liveCutoverAt === null
            ? { liveCutoverAt: new Date() }
            : {}),
        },
        select: pageConfigurationSelection,
      });
      if (current.isActive !== input.isActive) {
        await transaction.auditLog.create({
          data: {
            actorUserId: input.actorUserId,
            action: input.isActive ? 'page.activated' : 'page.deactivated',
            resourceType: 'facebook_page',
            resourceId: input.id,
            ipAddress: input.ipAddress,
            userAgent: input.userAgent,
          },
        });
      }
      return { status: 'updated', page };
    });
  }

  listPages(actor: { id: string; role: UserRole }): Promise<PageSummary[]> {
    return this.prisma.facebookPage.findMany({
      where:
        actor.role === UserRole.AGENT
          ? {
              isActive: true,
              agents: {
                some: { agentId: actor.id, isEnabled: true },
              },
            }
          : undefined,
      select: {
        id: true,
        metaPageId: true,
        name: true,
        category: true,
        isActive: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: { name: 'asc' },
    });
  }

  async listPageAgents(pageId: string): Promise<unknown[] | null> {
    const page = await this.prisma.facebookPage.findUnique({
      where: { id: pageId },
      select: { id: true },
    });
    if (!page) return null;
    return this.prisma.pageAgent.findMany({
      where: { pageId },
      include: {
        agent: {
          select: {
            presenceStatus: true,
            acceptingConversations: true,
            maxActiveConversations: true,
            user: {
              select: { id: true, email: true, fullName: true, isActive: true },
            },
          },
        },
      },
      orderBy: { agent: { user: { fullName: 'asc' } } },
    });
  }

  async upsertConfiguredPage(metaPageId: string): Promise<void> {
    await this.prisma.facebookPage.upsert({
      where: { metaPageId },
      create: { metaPageId, name: 'Development Facebook Page' },
      update: {},
    });
  }

  assignAgent(
    input: PageAgentInput,
  ): Promise<'ok' | 'page_missing' | 'agent_missing'> {
    return this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM facebook_pages WHERE id = ${input.pageId}::uuid FOR UPDATE
      `;
      const page = await transaction.facebookPage.findUnique({
        where: { id: input.pageId },
        select: { id: true },
      });
      if (!page) return 'page_missing';
      const agent = await transaction.user.findFirst({
        where: {
          id: input.agentId,
          role: 'AGENT',
          isActive: true,
          agentProfile: { isNot: null },
        },
        select: { id: true },
      });
      if (!agent) return 'agent_missing';

      await transaction.pageAgent.upsert({
        where: {
          pageId_agentId: { pageId: input.pageId, agentId: input.agentId },
        },
        create: {
          pageId: input.pageId,
          agentId: input.agentId,
          maxActiveConversations: input.maxActiveConversations,
        },
        update: {
          isEnabled: true,
          maxActiveConversations: input.maxActiveConversations,
        },
      });
      await transaction.auditLog.create({
        data: {
          actorUserId: input.actorUserId,
          action: 'page.agent_assigned',
          resourceType: 'facebook_page',
          resourceId: input.pageId,
          ipAddress: input.ipAddress,
          userAgent: input.userAgent,
          metadata: { agentId: input.agentId } satisfies Prisma.InputJsonValue,
        },
      });
      return 'ok';
    });
  }

  removeAgent(
    input: Omit<PageAgentInput, 'maxActiveConversations'>,
  ): Promise<
    import('../../../assignments/application/assignment-repository.port').PageMembershipRemovalResult
  > {
    return this.prisma.$transaction(async (transaction) => {
      return this.assignments.removePageMemberInTransaction(transaction, {
        pageId: input.pageId,
        agentId: input.agentId,
        actorUserId: input.actorUserId,
        ipAddress: input.ipAddress,
        userAgent: input.userAgent,
      });
    });
  }
}
