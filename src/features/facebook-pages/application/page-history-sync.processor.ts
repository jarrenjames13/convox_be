import { replyOrigin } from '../../messages/domain/reply-origin';
import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import {
  MessageDirection,
  MessageSenderType,
  MessageType,
  PageSyncMode,
  PageSyncStatus,
  Prisma,
} from '@prisma/client';
import type { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { ApplicationException } from '../../../core/common/application.exception';
import { PrismaService } from '../../../core/database/prisma.service';
import { FACEBOOK_PAGE_CREDENTIAL_PROVIDER } from './facebook-page-credentials.port';
import type {
  FacebookPageCredentialProvider,
  FacebookPageCredentials,
} from './facebook-page-credentials.port';
import { IncomingMessageProcessor } from '../../webhooks/application/incoming-message.processor';
import type {
  JsonValue,
  NormalizedIncomingMessage,
} from '../../webhooks/application/incoming-message-repository.port';
import {
  PAGE_HISTORY_SYNC_JOB,
  PAGE_HISTORY_SYNC_MAX_ATTEMPTS,
  PAGE_HISTORY_SYNC_MAX_DELAY_MS,
  PAGE_HISTORY_SYNC_MESSAGE_PAGES_PER_RUN,
  PAGE_HISTORY_SYNC_QUEUE,
} from './page-history-sync.constants';
import {
  MetaPageHistoryClient,
  MetaPageHistoryError,
} from '../infrastructure/adapters/meta-page-history.client';
import type { MetaPageHistoryPage } from '../infrastructure/adapters/meta-page-history.client';

type HistoryConversation = {
  id: string;
  updatedAt: Date | null;
  customerPsid: string | null;
  customerName: string | null;
};

type HistoryMessage = {
  metaMessageId: string;
  senderPsid: string;
  sentAt: Date;
  direction: MessageDirection;
  senderType: MessageSenderType;
  messageType: MessageType;
  content: string | null;
  metadata?: Prisma.InputJsonValue;
};

type SafeJsonValue =
  | null
  | string
  | number
  | boolean
  | SafeJsonValue[]
  | { [key: string]: SafeJsonValue };

type PageLock = {
  id: string;
  isActive: boolean;
  cutoffAt: Date | null;
  liveCutoverAt: Date | null;
  backfillPending: boolean;
};

const SYNCABLE_STATUSES = [PageSyncStatus.QUEUED, PageSyncStatus.COOLDOWN];
const GRAPH_REQUEST_INTERVAL_MS = 500;
const RECONCILIATION_OVERLAP_MS = 15 * 60 * 1000;

@Injectable()
export class PageHistorySyncProcessor {
  private readonly lastGraphCallByPage = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    @Inject(FACEBOOK_PAGE_CREDENTIAL_PROVIDER)
    private readonly credentials: FacebookPageCredentialProvider,
    private readonly history: MetaPageHistoryClient,
    private readonly incomingMessages: IncomingMessageProcessor,
    @InjectQueue(PAGE_HISTORY_SYNC_QUEUE)
    private readonly queue: Queue<{ runId: string }>,
  ) {}

  async process(runId: string): Promise<void> {
    const claimed = await this.prisma.pageSyncRun.updateMany({
      where: { id: runId, status: { in: SYNCABLE_STATUSES } },
      data: {
        status: PageSyncStatus.RUNNING,
        attempts: { increment: 1 },
        startedAt: new Date(),
        completedAt: null,
        lastErrorCode: null,
      },
    });
    if (claimed.count !== 1) return;

    const run = await this.prisma.pageSyncRun.findUnique({
      where: { id: runId },
      include: {
        page: {
          select: {
            id: true,
            metaPageId: true,
            isActive: true,
            cutoffAt: true,
            liveCutoverAt: true,
          },
        },
      },
    });
    if (!run) return;

    try {
      if (!run.page.cutoffAt) {
        throw new ApplicationException(
          'FACEBOOK_PAGE_CONFIGURATION_NOT_READY',
          'A conversation start date is required before syncing history.',
          HttpStatus.CONFLICT,
        );
      }
      const credentials = await this.credentials.getCredentials(
        run.page.metaPageId,
      );
      const conversationPage = await this.listConversations(
        run.page.metaPageId,
        credentials,
        run.conversationCursor,
      );
      const previous =
        run.mode === PageSyncMode.RECONCILIATION
          ? await this.prisma.pageSyncRun.findFirst({
              where: {
                pageId: run.pageId,
                mode: PageSyncMode.RECONCILIATION,
                status: PageSyncStatus.COMPLETED,
                cutoffAtSnapshot: run.page.cutoffAt,
                createdAt: { lt: run.createdAt },
              },
              orderBy: { createdAt: 'desc' },
              select: { createdAt: true },
            })
          : null;
      const recentSince = previous
        ? new Date(previous.createdAt.getTime() - RECONCILIATION_OVERLAP_MS)
        : null;
      await this.processConversationPage(
        run,
        conversationPage,
        credentials,
        recentSince,
      );
    } catch (error) {
      await this.recordFailure(run.id, run.attempts, error);
    }
  }

  private async processConversationPage(
    run: {
      id: string;
      pageId: string;
      mode: PageSyncMode;
      conversationCursor: string | null;
      currentMetaConversationId: string | null;
      messagesCursor: string | null;
      attempts: number;
      page: {
        id: string;
        metaPageId: string;
        cutoffAt: Date | null;
        liveCutoverAt: Date | null;
      };
    },
    page: MetaPageHistoryPage,
    credentials: FacebookPageCredentials,
    recentSince: Date | null,
  ): Promise<void> {
    const conversations = page.items
      .map((item) => parseConversation(item, credentials.metaPageId))
      .filter((item): item is HistoryConversation => item !== null);

    let startAt = 0;
    let resumeMessagesAfter: string | undefined;
    if (run.currentMetaConversationId) {
      const currentIndex = conversations.findIndex(
        ({ id }) => id === run.currentMetaConversationId,
      );
      if (currentIndex >= 0) {
        if (run.messagesCursor) {
          startAt = currentIndex;
          resumeMessagesAfter = run.messagesCursor;
        } else {
          startAt = currentIndex + 1;
        }
      }
    }

    let messagePagesThisRun = 0;
    for (let index = startAt; index < conversations.length; index += 1) {
      const conversation = conversations[index];
      const skippedBeforeCutoff = await this.skipBeforeCutoff(
        run.id,
        run.pageId,
        conversations.slice(index),
        run.attempts,
        run.mode,
        recentSince,
      );
      if (skippedBeforeCutoff) {
        index += skippedBeforeCutoff - 1;
        resumeMessagesAfter = undefined;
        continue;
      }

      let after =
        conversation.id === run.currentMetaConversationId
          ? resumeMessagesAfter
          : undefined;
      let complete = false;
      while (!complete) {
        const messagesPage = await this.listMessages(
          run.page.metaPageId,
          conversation.id,
          credentials,
          after,
        );
        messagePagesThisRun += 1;
        const messageBoundary =
          run.mode === PageSyncMode.FULL_HISTORY_VERIFICATION
            ? run.page.cutoffAt
            : recentSince;
        const reachedMessageBoundary =
          messageBoundary !== null &&
          messagesPage.items.length > 0 &&
          messagesPage.items.every((message) => {
            const sentAt = parseDate(message.created_time);
            return sentAt !== null && sentAt < messageBoundary;
          });
        complete = messagesPage.nextCursor === null || reachedMessageBoundary;
        await this.persistMessagePage({
          runId: run.id,
          attempt: run.attempts,
          pageId: run.pageId,
          pageMetaId: credentials.metaPageId,
          conversation,
          messages: messagesPage.items,
          nextCursor: complete ? null : messagesPage.nextCursor,
          recentSince,
          complete,
          mode: run.mode,
          liveCutoverAt: run.page.liveCutoverAt,
        });

        if (
          !complete &&
          messagePagesThisRun >= PAGE_HISTORY_SYNC_MESSAGE_PAGES_PER_RUN
        ) {
          await this.markPartial(run.id, run.attempts);
          return;
        }
        after = messagesPage.nextCursor ?? undefined;
      }
      resumeMessagesAfter = undefined;
    }

    await this.finishConversationPage(
      run.id,
      run.pageId,
      run.mode,
      page,
      conversations,
      run.attempts,
      recentSince,
    );
  }

  private async listConversations(
    metaPageId: string,
    credentials: FacebookPageCredentials,
    after: string | null,
  ): Promise<MetaPageHistoryPage> {
    await this.waitForPageRateLimit(metaPageId);
    return this.history.listConversations({
      metaPageId,
      accessToken: credentials.accessToken,
      graphApiVersion: credentials.graphApiVersion,
      ...(after ? { after } : {}),
    });
  }

  private async listMessages(
    metaPageId: string,
    conversationId: string,
    credentials: FacebookPageCredentials,
    after?: string,
  ): Promise<MetaPageHistoryPage> {
    await this.waitForPageRateLimit(metaPageId);
    return this.history.listMessages({
      conversationId,
      accessToken: credentials.accessToken,
      graphApiVersion: credentials.graphApiVersion,
      ...(after ? { after } : {}),
    });
  }

  private async waitForPageRateLimit(metaPageId: string): Promise<void> {
    const previous = this.lastGraphCallByPage.get(metaPageId);
    const wait = previous
      ? GRAPH_REQUEST_INTERVAL_MS - (Date.now() - previous)
      : 0;
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    this.lastGraphCallByPage.set(metaPageId, Date.now());
  }

  private async skipBeforeCutoff(
    runId: string,
    pageId: string,
    conversations: HistoryConversation[],
    attempt: number,
    mode: PageSyncMode,
    recentSince: Date | null,
  ): Promise<number> {
    return this.prisma.$transaction(async (transaction) => {
      const page = await lockPage(transaction, pageId);
      if (!page.isActive) this.pageInactive();
      await assertRunLease(transaction, runId, attempt);
      const liveOnly =
        mode === PageSyncMode.RECONCILIATION && page.backfillPending;
      const skipped: string[] = [];
      for (const conversation of conversations) {
        if (!isBeforeHistoryWindow(conversation, page, liveOnly, recentSince))
          break;
        skipped.push(conversation.id);
      }
      const checkpoint = skipped.at(-1);
      await transaction.pageSyncRun.update({
        where: { id: runId },
        data: {
          cutoffAtSnapshot: page.cutoffAt,
          ...(checkpoint
            ? {
                currentMetaConversationId: checkpoint,
                messagesCursor: null,
                conversationsScanned: { increment: skipped.length },
              }
            : {}),
        },
      });
      if (checkpoint && !liveOnly && recentSince === null) {
        await transaction.pageConversationSync.updateMany({
          where: { pageId, metaConversationId: { in: skipped } },
          data: { historyComplete: true, syncedAt: new Date() },
        });
      }
      return skipped.length;
    });
  }

  private async persistMessagePage(input: {
    runId: string;
    attempt: number;
    pageId: string;
    pageMetaId: string;
    conversation: HistoryConversation;
    messages: Record<string, unknown>[];
    nextCursor: string | null;
    complete: boolean;
    mode: PageSyncMode;
    liveCutoverAt: Date | null;
    recentSince: Date | null;
  }): Promise<void> {
    const { recentSince, liveCutoverAt } = input;
    const messages = recentSince
      ? input.messages.filter((message) => {
          const sentAt = parseDate(message.created_time);
          return sentAt !== null && sentAt >= recentSince;
        })
      : input.messages;
    if (input.mode === PageSyncMode.RECONCILIATION && liveCutoverAt !== null) {
      await this.touchRunLease(input.runId, input.attempt);
      await this.routeMissedLiveMessages({ ...input, messages, liveCutoverAt });
    }
    await this.prisma.$transaction(async (transaction) => {
      const page = await lockPage(transaction, input.pageId);
      if (!page.isActive) this.pageInactive();
      await assertRunLease(transaction, input.runId, input.attempt);

      const mapped = messages
        .map((message) =>
          parseMessage(
            message,
            input.pageMetaId,
            input.conversation.customerPsid,
          ),
        )
        .filter((message): message is HistoryMessage => message !== null);
      const cutoffScoped = mapped.filter(
        (message) => !page.cutoffAt || message.sentAt >= page.cutoffAt,
      );
      const liveOnly =
        input.mode === PageSyncMode.RECONCILIATION && page.backfillPending;
      const historyProgress =
        liveOnly || recentSince !== null
          ? {}
          : {
              historyComplete: input.complete,
              syncedAt: input.complete ? new Date() : null,
            };
      const isNonRoutingImport =
        input.mode === PageSyncMode.INITIAL_BACKFILL ||
        input.mode === PageSyncMode.BACKFILL;
      const inScope =
        isNonRoutingImport && page.liveCutoverAt
          ? cutoffScoped.filter(
              (message) => message.sentAt < page.liveCutoverAt!,
            )
          : liveOnly
            ? cutoffScoped.filter(
                (message) =>
                  page.liveCutoverAt !== null &&
                  message.sentAt >= page.liveCutoverAt,
              )
            : cutoffScoped;
      const outOfScopeCount = input.messages.length - inScope.length;
      const customerPsid =
        input.conversation.customerPsid ??
        findCustomerPsid(input.messages, input.pageMetaId);

      if (inScope.length === 0) {
        const graphConversation = await transaction.conversation.findUnique({
          where: {
            pageId_metaConversationId: {
              pageId: input.pageId,
              metaConversationId: input.conversation.id,
            },
          },
          select: { id: true },
        });
        if (graphConversation) {
          const currentSync = await transaction.pageConversationSync.findUnique(
            {
              where: {
                pageId_metaConversationId: {
                  pageId: input.pageId,
                  metaConversationId: input.conversation.id,
                },
              },
              select: { metaUpdatedAt: true },
            },
          );
          const metaUpdatedAt = input.conversation.updatedAt
            ? currentSync?.metaUpdatedAt &&
              currentSync.metaUpdatedAt > input.conversation.updatedAt
              ? currentSync.metaUpdatedAt
              : input.conversation.updatedAt
            : (currentSync?.metaUpdatedAt ?? null);
          await transaction.pageConversationSync.upsert({
            where: {
              pageId_metaConversationId: {
                pageId: input.pageId,
                metaConversationId: input.conversation.id,
              },
            },
            create: {
              pageId: input.pageId,
              metaConversationId: input.conversation.id,
              conversationId: graphConversation.id,
              metaUpdatedAt,
              ...historyProgress,
              messageCount: 0,
            },
            update: {
              metaUpdatedAt,
              ...historyProgress,
            },
          });
        }
        await transaction.pageSyncRun.update({
          where: { id: input.runId },
          data: {
            cutoffAtSnapshot: page.cutoffAt,
            currentMetaConversationId: input.conversation.id,
            messagesCursor: input.nextCursor,
            messagesSkipped: { increment: outOfScopeCount },
            ...(input.complete
              ? { conversationsScanned: { increment: 1 } }
              : {}),
          },
        });
        return;
      }

      if (!customerPsid) {
        await transaction.pageSyncRun.update({
          where: { id: input.runId },
          data: {
            cutoffAtSnapshot: page.cutoffAt,
            currentMetaConversationId: input.conversation.id,
            messagesCursor: input.nextCursor,
            messagesSkipped: { increment: input.messages.length },
            ...(input.complete
              ? { conversationsScanned: { increment: 1 } }
              : {}),
          },
        });
        return;
      }

      const contactName =
        input.conversation.customerName ??
        findCustomerName(input.messages, customerPsid);
      const contact = await transaction.contact.upsert({
        where: {
          pageId_metaPsid: { pageId: input.pageId, metaPsid: customerPsid },
        },
        create: {
          pageId: input.pageId,
          metaPsid: customerPsid,
          ...(contactName ? { displayName: contactName.slice(0, 200) } : {}),
        },
        update: contactName ? { displayName: contactName.slice(0, 200) } : {},
        select: { id: true },
      });

      const conversationSelect = {
        id: true,
        pageId: true,
        contactId: true,
        metaConversationId: true,
        openedAt: true,
      } satisfies Prisma.ConversationSelect;
      const graphConversation = await transaction.conversation.findUnique({
        where: {
          pageId_metaConversationId: {
            pageId: input.pageId,
            metaConversationId: input.conversation.id,
          },
        },
        select: conversationSelect,
      });
      const existingMessages = await transaction.message.findMany({
        where: {
          metaMessageId: {
            in: inScope.map(({ metaMessageId }) => metaMessageId),
          },
        },
        select: {
          metaMessageId: true,
          conversation: { select: conversationSelect },
        },
      });
      const matchedConversations = existingMessages.map(
        ({ conversation }) => conversation,
      );
      if (
        (graphConversation && graphConversation.contactId !== contact.id) ||
        matchedConversations.some(
          (conversation) =>
            conversation.pageId !== input.pageId ||
            conversation.contactId !== contact.id ||
            (conversation.metaConversationId !== null &&
              conversation.metaConversationId !== input.conversation.id),
        )
      ) {
        this.threadConflict();
      }

      const byOpeningDate = (
        left: { id: string; openedAt: Date },
        right: { id: string; openedAt: Date },
      ) =>
        left.openedAt.getTime() - right.openedAt.getTime() ||
        left.id.localeCompare(right.id);
      const linkedConversation =
        graphConversation ?? matchedConversations.sort(byOpeningDate)[0];
      const earliestMessageAt = new Date(
        Math.min(...inScope.map(({ sentAt }) => sentAt.getTime())),
      );
      const latestMessageAt = new Date(
        Math.max(...inScope.map(({ sentAt }) => sentAt.getTime())),
      );
      const canonicalConversation = linkedConversation
        ? linkedConversation
        : await transaction.conversation.create({
            data: {
              pageId: input.pageId,
              contactId: contact.id,
              metaConversationId: input.conversation.id,
              status: 'RESOLVED',
              openedAt: earliestMessageAt,
              resolvedAt: latestMessageAt,
            },
            select: conversationSelect,
          });
      const conversationId = canonicalConversation.id;
      const createdConversation = !linkedConversation;
      if (linkedConversation?.metaConversationId === null) {
        await transaction.conversation.update({
          where: { id: conversationId },
          data: { metaConversationId: input.conversation.id },
        });
      }

      // Meta keeps one thread while Convox can open a new conversation after resolution.
      // Keep the established provider link and use the local openings to place new messages.
      const localConversations = await transaction.conversation.findMany({
        where: {
          pageId: input.pageId,
          contactId: contact.id,
          OR: [
            { metaConversationId: null },
            { metaConversationId: input.conversation.id },
          ],
        },
        select: conversationSelect,
      });
      const episodes = [
        ...new Map(
          [
            canonicalConversation,
            ...localConversations,
            ...matchedConversations,
          ].map((conversation) => [conversation.id, conversation]),
        ).values(),
      ].sort(byOpeningDate);
      const existingByMessage = new Map(
        existingMessages.map(({ metaMessageId, conversation }) => [
          metaMessageId,
          conversation,
        ]),
      );
      const fromEachConversation = new Map<
        string,
        { first: Date; last: Date }
      >();
      const toCreate: Prisma.MessageCreateManyInput[] = [];
      for (const message of inScope) {
        const stored = existingByMessage.get(message.metaMessageId);
        const destination =
          stored ??
          episodes.findLast(({ openedAt }) => openedAt <= message.sentAt) ??
          episodes[0];
        const range = fromEachConversation.get(destination.id);
        fromEachConversation.set(destination.id, {
          first:
            range && range.first < message.sentAt
              ? range.first
              : message.sentAt,
          last:
            range && range.last > message.sentAt ? range.last : message.sentAt,
        });
        if (!stored) {
          toCreate.push({
            conversationId: destination.id,
            metaMessageId: message.metaMessageId,
            direction: message.direction,
            senderType: message.senderType,
            messageType: message.messageType,
            content: message.content,
            metadata: message.metadata,
            sentAt: message.sentAt,
          });
        }
      }
      const inserted = toCreate.length
        ? await transaction.message.createMany({
            data: toCreate,
            skipDuplicates: true,
          })
        : { count: 0 };

      for (const episode of episodes) {
        const range = fromEachConversation.get(episode.id);
        if (!range) continue;
        await transaction.$executeRaw`
          UPDATE conversations
          SET opened_at = LEAST(opened_at, ${range.first}),
              last_message_at = GREATEST(last_message_at, ${range.last}),
              resolved_at = CASE
                WHEN status = 'RESOLVED' AND assigned_agent_id IS NULL
                  THEN GREATEST(resolved_at, ${range.last})
                ELSE resolved_at
              END
          WHERE id = ${episode.id}::uuid
        `;
      }

      const currentSync = await transaction.pageConversationSync.findUnique({
        where: {
          pageId_metaConversationId: {
            pageId: input.pageId,
            metaConversationId: input.conversation.id,
          },
        },
        select: { metaUpdatedAt: true },
      });
      const metaUpdatedAt = input.conversation.updatedAt
        ? currentSync?.metaUpdatedAt &&
          currentSync.metaUpdatedAt > input.conversation.updatedAt
          ? currentSync.metaUpdatedAt
          : input.conversation.updatedAt
        : (currentSync?.metaUpdatedAt ?? null);
      await transaction.pageConversationSync.upsert({
        where: {
          pageId_metaConversationId: {
            pageId: input.pageId,
            metaConversationId: input.conversation.id,
          },
        },
        create: {
          pageId: input.pageId,
          metaConversationId: input.conversation.id,
          conversationId,
          metaUpdatedAt,
          ...historyProgress,
          messageCount: inserted.count,
        },
        update: {
          conversationId,
          metaUpdatedAt,
          ...historyProgress,
          messageCount: { increment: inserted.count },
          lastErrorCode: null,
        },
      });

      const duplicateCount = inScope.length - inserted.count;
      await transaction.pageSyncRun.update({
        where: { id: input.runId },
        data: {
          cutoffAtSnapshot: page.cutoffAt,
          currentMetaConversationId: input.conversation.id,
          messagesCursor: input.nextCursor,
          messagesImported: { increment: inserted.count },
          messagesSkipped: { increment: outOfScopeCount + duplicateCount },
          ...(createdConversation
            ? { conversationsImported: { increment: 1 } }
            : {}),
          ...(input.complete ? { conversationsScanned: { increment: 1 } } : {}),
        },
      });
    });
  }

  private async routeMissedLiveMessages(input: {
    runId: string;
    attempt: number;
    pageId: string;
    pageMetaId: string;
    messages: Record<string, unknown>[];
    conversation: HistoryConversation;
    liveCutoverAt: Date;
  }): Promise<void> {
    const candidates = input.messages
      .map((message) =>
        parseMessage(
          message,
          input.pageMetaId,
          input.conversation.customerPsid,
        ),
      )
      .filter(
        (message): message is HistoryMessage =>
          message !== null &&
          message.direction === MessageDirection.INBOUND &&
          replyOrigin({
            ...message,
            metadata: (message.metadata ?? null) as Prisma.JsonValue,
          }) !== 'system' &&
          message.sentAt >= input.liveCutoverAt,
      )
      .sort(
        (left, right) =>
          left.sentAt.getTime() - right.sentAt.getTime() ||
          left.metaMessageId.localeCompare(right.metaMessageId),
      );

    for (const normalized of candidates) {
      await this.touchRunLease(input.runId, input.attempt);
      const window = await this.currentPageWindow(input.pageId);
      if (
        !window.liveCutoverAt ||
        normalized.sentAt < window.liveCutoverAt ||
        (window.cutoffAt !== null && normalized.sentAt < window.cutoffAt)
      ) {
        continue;
      }
      const incoming: NormalizedIncomingMessage = {
        pageMetaId: input.pageMetaId,
        metaMessageId: normalized.metaMessageId,
        senderPsid: normalized.senderPsid,
        timestamp: normalized.sentAt.toISOString(),
        direction: 'INBOUND',
        senderType: 'CUSTOMER',
        content: normalized.content,
        messageType: normalized.messageType,
        ...(normalized.metadata
          ? { metadata: normalized.metadata as JsonValue }
          : {}),
      };
      await this.incomingMessages.process(incoming);
    }
  }

  private async currentPageWindow(pageId: string): Promise<{
    cutoffAt: Date | null;
    liveCutoverAt: Date | null;
  }> {
    return this.prisma.$transaction(async (transaction) => {
      const locked = await transaction.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM facebook_pages WHERE id = ${pageId}::uuid FOR SHARE
      `;
      if (!locked.length) {
        throw new ApplicationException(
          'FACEBOOK_PAGE_NOT_FOUND',
          'Facebook Page not found.',
          HttpStatus.NOT_FOUND,
        );
      }
      const page = await transaction.facebookPage.findUniqueOrThrow({
        where: { id: pageId },
        select: { isActive: true, cutoffAt: true, liveCutoverAt: true },
      });
      if (!page.isActive) this.pageInactive();
      return {
        cutoffAt: page.cutoffAt,
        liveCutoverAt: page.liveCutoverAt,
      };
    });
  }

  private async touchRunLease(runId: string, attempt: number): Promise<void> {
    await this.prisma.$transaction((transaction) =>
      assertRunLease(transaction, runId, attempt),
    );
  }

  private async finishConversationPage(
    runId: string,
    pageId: string,
    mode: PageSyncMode,
    page: MetaPageHistoryPage,
    conversations: HistoryConversation[],
    attempt: number,
    recentSince: Date | null,
  ): Promise<void> {
    let continueRun = false;
    await this.prisma.$transaction(async (transaction) => {
      const currentPage = await lockPage(transaction, pageId);
      if (!currentPage.isActive) this.pageInactive();
      await assertRunLease(transaction, runId, attempt);
      const liveOnly =
        mode === PageSyncMode.RECONCILIATION && currentPage.backfillPending;
      // Meta can return mixed timestamps within a batch. Finish only after
      // checking a whole batch and confirming every thread is out of scope.
      const reachedCutoff =
        conversations.length > 0 &&
        conversations.length === page.items.length &&
        conversations.every((conversation) =>
          isBeforeHistoryWindow(
            conversation,
            currentPage,
            liveOnly,
            recentSince,
          ),
        );
      const complete = page.nextCursor === null || reachedCutoff;
      const now = new Date();
      await transaction.pageSyncRun.update({
        where: { id: runId },
        data: {
          cutoffAtSnapshot: currentPage.cutoffAt,
          conversationCursor: complete ? null : page.nextCursor,
          currentMetaConversationId: null,
          messagesCursor: null,
          pagesScanned: { increment: 1 },
          hasMore: !complete,
          status: complete ? PageSyncStatus.COMPLETED : PageSyncStatus.QUEUED,
          ...(complete
            ? { completedAt: now }
            : { attempts: 0, startedAt: null, completedAt: null }),
        },
      });
      if (complete) {
        await transaction.facebookPage.update({
          where: { id: pageId },
          data: {
            lastSyncAt: now,
            ...(mode === 'BACKFILL' ? { backfillPending: false } : {}),
          },
        });
      } else {
        continueRun = true;
      }
    });
    if (continueRun) await this.enqueueContinuation(runId);
  }

  private async markPartial(runId: string, attempt: number): Promise<void> {
    const updated = await this.prisma.pageSyncRun.updateMany({
      where: {
        id: runId,
        status: PageSyncStatus.RUNNING,
        attempts: attempt,
      },
      data: {
        status: PageSyncStatus.QUEUED,
        hasMore: true,
        attempts: 0,
        startedAt: null,
        completedAt: null,
      },
    });
    if (updated.count !== 1) return;
    await this.enqueueContinuation(runId);
  }

  private async enqueueContinuation(runId: string): Promise<void> {
    try {
      await this.queue.add(
        PAGE_HISTORY_SYNC_JOB,
        { runId },
        {
          attempts: 1,
          removeOnComplete: 1000,
          removeOnFail: 1000,
        },
      );
    } catch {
      await this.prisma.pageSyncRun.updateMany({
        where: { id: runId, status: PageSyncStatus.QUEUED },
        data: {
          status: PageSyncStatus.FAILED,
          lastErrorCode: 'SYNC_QUEUE_UNAVAILABLE',
          completedAt: new Date(),
        },
      });
    }
  }

  private async recordFailure(
    runId: string,
    attempt: number,
    error: unknown,
  ): Promise<void> {
    const run = await this.prisma.pageSyncRun.findUnique({
      where: { id: runId },
      select: { attempts: true },
    });
    if (!run || run.attempts !== attempt) return;

    const details = safeFailureDetails(error);
    if (details.isTransient && run.attempts < PAGE_HISTORY_SYNC_MAX_ATTEMPTS) {
      const delay = Math.min(
        PAGE_HISTORY_SYNC_MAX_DELAY_MS,
        Math.max(
          1000,
          details.retryAfterMs ?? 1000 * 2 ** Math.max(run.attempts - 1, 0),
        ),
      );
      const cooled = await this.prisma.pageSyncRun.updateMany({
        where: {
          id: runId,
          status: PageSyncStatus.RUNNING,
          attempts: attempt,
        },
        data: {
          status: PageSyncStatus.COOLDOWN,
          hasMore: true,
          lastErrorCode: details.errorCode,
          completedAt: null,
        },
      });
      if (cooled.count !== 1) return;
      try {
        await this.queue.add(
          PAGE_HISTORY_SYNC_JOB,
          { runId },
          {
            jobId: `${runId}-${run.attempts + 1}-${randomUUID()}`,
            delay,
            attempts: 1,
            removeOnComplete: 1000,
            removeOnFail: 1000,
          },
        );
        return;
      } catch {
        await this.prisma.pageSyncRun.updateMany({
          where: {
            id: runId,
            status: PageSyncStatus.COOLDOWN,
            attempts: attempt,
          },
          data: {
            status: PageSyncStatus.FAILED,
            hasMore: true,
            lastErrorCode: 'SYNC_QUEUE_UNAVAILABLE',
            completedAt: new Date(),
          },
        });
        return;
      }
    }

    await this.prisma.pageSyncRun.updateMany({
      where: {
        id: runId,
        status: PageSyncStatus.RUNNING,
        attempts: attempt,
      },
      data: {
        status: PageSyncStatus.FAILED,
        hasMore: true,
        lastErrorCode: details.errorCode,
        completedAt: new Date(),
      },
    });
  }

  private pageInactive(): never {
    throw new ApplicationException(
      'FACEBOOK_PAGE_NOT_ACTIVE',
      'The Facebook Page is not active.',
      HttpStatus.CONFLICT,
    );
  }

  private threadConflict(): never {
    throw new ApplicationException(
      'PAGE_HISTORY_THREAD_CONFLICT',
      'A provider conversation could not be matched to the stored Page history.',
      HttpStatus.CONFLICT,
    );
  }
}

function isBeforeHistoryWindow(
  conversation: HistoryConversation,
  page: { cutoffAt: Date | null; liveCutoverAt: Date | null },
  liveOnly: boolean,
  recentSince: Date | null,
): boolean {
  if (liveOnly && page.liveCutoverAt === null) return true;
  const updatedAt = conversation.updatedAt;
  if (!updatedAt) return false;
  return (
    (recentSince !== null && updatedAt < recentSince) ||
    (page.cutoffAt !== null && updatedAt < page.cutoffAt) ||
    (liveOnly && page.liveCutoverAt !== null && updatedAt < page.liveCutoverAt)
  );
}

async function lockPage(
  transaction: Prisma.TransactionClient,
  pageId: string,
): Promise<PageLock> {
  const locked = await transaction.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM facebook_pages WHERE id = ${pageId}::uuid FOR SHARE
  `;
  if (!locked.length) {
    throw new ApplicationException(
      'FACEBOOK_PAGE_NOT_FOUND',
      'Facebook Page not found.',
      HttpStatus.NOT_FOUND,
    );
  }
  return transaction.facebookPage.findUniqueOrThrow({
    where: { id: pageId },
    select: {
      id: true,
      isActive: true,
      cutoffAt: true,
      liveCutoverAt: true,
      backfillPending: true,
    },
  });
}

async function assertRunLease(
  transaction: Prisma.TransactionClient,
  runId: string,
  attempt: number,
): Promise<void> {
  const touched = await transaction.pageSyncRun.updateMany({
    where: {
      id: runId,
      status: PageSyncStatus.RUNNING,
      attempts: attempt,
    },
    data: { updatedAt: new Date() },
  });
  if (touched.count !== 1) {
    const error = new Error('Page history sync worker lost its lease.');
    Object.assign(error, { code: 'PAGE_SYNC_LEASE_LOST' });
    throw error;
  }
}

function parseConversation(
  value: Record<string, unknown>,
  pageMetaId: string,
): HistoryConversation | null {
  if (typeof value.id !== 'string' || !value.id || value.id.length > 160)
    return null;
  const participant = participants(value.participants).find(
    (item) => typeof item.id === 'string' && item.id !== pageMetaId,
  );
  return {
    id: value.id,
    updatedAt: parseDate(value.updated_time),
    customerPsid: participant?.id ?? null,
    customerName:
      typeof participant?.name === 'string' && participant.name.trim()
        ? participant.name.trim().slice(0, 200)
        : null,
  };
}

function parseMessage(
  value: Record<string, unknown>,
  pageMetaId: string,
  expectedPsid: string | null,
): HistoryMessage | null {
  if (
    typeof value.id !== 'string' ||
    !value.id ||
    value.id.length > 200 ||
    typeof value.from !== 'object' ||
    value.from === null ||
    Array.isArray(value.from)
  ) {
    return null;
  }
  const senderId = (value.from as Record<string, unknown>).id;
  if (typeof senderId !== 'string' || !senderId) return null;
  const isPage = senderId === pageMetaId;
  const senderPsid = isPage
    ? (expectedPsid ??
      recipientIds(value.to).find((id) => id !== pageMetaId) ??
      null)
    : senderId;
  if (!senderPsid || (!isPage && expectedPsid && senderId !== expectedPsid)) {
    return null;
  }
  const sentAt = parseDate(value.created_time);
  if (!sentAt) return null;

  const attachments = isRecord(value.attachments)
    ? value.attachments
    : undefined;
  const attachmentData: unknown = attachments?.data;
  const firstAttachment: unknown = Array.isArray(attachmentData)
    ? attachmentData[0]
    : undefined;
  const attachmentType =
    isRecord(firstAttachment) && typeof firstAttachment.type === 'string'
      ? firstAttachment.type.toLowerCase()
      : isRecord(firstAttachment)
        ? firstAttachment.image_data
          ? 'image'
          : firstAttachment.video_data
            ? 'video'
            : firstAttachment.file_url
              ? 'file'
              : ''
        : '';
  const messageType = mapMessageType(value, attachmentType);
  const metadata = sanitizeMetadata({
    ...(attachments ? { attachments } : {}),
    ...(value.sticker !== undefined ? { sticker: value.sticker } : {}),
    ...(value.tags !== undefined ? { tags: value.tags } : {}),
  });

  return {
    metaMessageId: value.id,
    senderPsid,
    sentAt,
    direction: isPage ? MessageDirection.OUTBOUND : MessageDirection.INBOUND,
    senderType: isPage ? MessageSenderType.PAGE : MessageSenderType.CUSTOMER,
    messageType,
    content: typeof value.message === 'string' ? value.message : null,
    ...(metadata ? { metadata } : {}),
  };
}

function findCustomerPsid(
  messages: Record<string, unknown>[],
  pageMetaId: string,
): string | null {
  for (const message of messages) {
    const senderId = isRecord(message.from) ? message.from.id : null;
    if (typeof senderId === 'string' && senderId !== pageMetaId)
      return senderId;
    const recipient = recipientIds(message.to).find((id) => id !== pageMetaId);
    if (recipient) return recipient;
  }
  return null;
}

function findCustomerName(
  messages: Record<string, unknown>[],
  customerPsid: string,
): string | null {
  for (const message of messages) {
    const from = isRecord(message.from) ? message.from : null;
    if (from?.id === customerPsid && typeof from.name === 'string') {
      return from.name.trim().slice(0, 200) || null;
    }
    for (const recipient of participants(message.to)) {
      if (recipient.id === customerPsid && typeof recipient.name === 'string') {
        return recipient.name.trim().slice(0, 200) || null;
      }
    }
  }
  return null;
}

function participants(value: unknown): Array<{ id?: string; name?: string }> {
  const items = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.data)
      ? value.data
      : [];
  return items.filter(isRecord).map((item) => ({
    ...(typeof item.id === 'string' ? { id: item.id } : {}),
    ...(typeof item.name === 'string' ? { name: item.name } : {}),
  }));
}

function recipientIds(value: unknown): string[] {
  return participants(value)
    .map(({ id }) => id)
    .filter((id): id is string => typeof id === 'string');
}

function mapMessageType(
  message: Record<string, unknown>,
  attachmentType: string,
): MessageType {
  if (typeof message.message === 'string') return MessageType.TEXT;
  if (message.sticker !== undefined) return MessageType.STICKER;
  switch (attachmentType) {
    case 'image':
      return MessageType.IMAGE;
    case 'video':
      return MessageType.VIDEO;
    case 'audio':
      return MessageType.AUDIO;
    case 'file':
      return MessageType.FILE;
    case 'sticker':
      return MessageType.STICKER;
    default:
      return MessageType.OTHER;
  }
}

function sanitizeMetadata(
  value: unknown,
  depth = 0,
): Prisma.InputJsonValue | undefined {
  if (depth > 6 || !isRecord(value)) return undefined;
  const sanitized = Object.fromEntries(
    Object.entries(value)
      .slice(0, 100)
      .map(([key, item]) => [key.slice(0, 100), sanitizeJson(item, depth + 1)]),
  );
  return Object.keys(sanitized).length ? sanitized : undefined;
}

function sanitizeJson(value: unknown, depth: number): SafeJsonValue {
  if (depth > 6) return null;
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => sanitizeJson(item, depth + 1));
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, 100)
        .map(([key, item]) => [
          key.slice(0, 100),
          sanitizeJson(item, depth + 1),
        ]),
    );
  }
  return null;
}

function parseDate(value: unknown): Date | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function safeFailureDetails(error: unknown): {
  errorCode: string;
  isTransient: boolean;
  retryAfterMs: number | null;
} {
  if (error instanceof MetaPageHistoryError) {
    const suffix = error.isCursorInvalid
      ? 'CURSOR_INVALID'
      : error.isRateLimited
        ? 'RATE_LIMITED'
        : error.graphCode !== null
          ? `GRAPH_${error.graphCode}`
          : error.httpStatus !== null
            ? `HTTP_${error.httpStatus}`
            : error.failureKind.toUpperCase();
    return {
      errorCode: `META_HISTORY_${suffix}`.slice(0, 120),
      isTransient: error.isTransient,
      retryAfterMs: error.retryAfterMs,
    };
  }
  if (error instanceof ApplicationException) {
    return {
      errorCode: error.code.replace(/[^A-Z0-9_]/gi, '_').slice(0, 120),
      isTransient: false,
      retryAfterMs: null,
    };
  }
  const code =
    isRecord(error) && typeof error.code === 'string' ? error.code : '';
  const temporaryDatabaseError = new Set([
    'P1001',
    'P1002',
    'P2024',
    'P2034',
  ]).has(code);
  return {
    errorCode: temporaryDatabaseError
      ? 'DATABASE_TEMPORARILY_UNAVAILABLE'
      : 'PAGE_HISTORY_SYNC_FAILED',
    isTransient: temporaryDatabaseError,
    retryAfterMs: null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
