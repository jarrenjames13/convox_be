import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../../core/database/prisma.service';
import type {
  AgentAnalytics,
  AgentHandoffItem,
  AgentHandoffsReport,
  AnalyticsOverview,
  AnalyticsRepository,
  DashboardOverview,
  OverdueHandoffItem,
  PageMetricRow,
  PageTelemetryReport,
  ReportPeriod,
  ResponseMeasures,
} from '../../application/analytics-repository.port';
import type { ReportFilters } from '../../application/report-period';
import {
  countResponseRanges,
  isFirstResponseSample,
  summarizeResponseTimes,
} from '../../application/report-metrics';
import { PAGE_REPLY_SOURCE_METADATA } from '../../application/report-source';

type PageScopeRow = {
  id: string;
  name: string;
  category: string | null;
  connectionStatus: string;
  lastSyncAt: Date | null;
  backfillPending: boolean;
  conversationStartDate: Date | null;
  cutoffAt: Date | null;
};

type PageCoverageRow = {
  pageId: string;
  totalConversations: number;
  completeConversations: number;
};

type PeriodCountRow = {
  pageId: string;
  activeConversations: number;
  customers: number;
  inboundMessages: number;
  humanReplies: number;
  convoxReplies: number;
  externalReplies: number;
  unknownPageReplies: number;
  automatedReplies: number;
  conversationsReplied: number;
};

type DailyCountRow = {
  pageId: string;
  date: string;
  inboundMessages: number;
  humanReplies: number;
};

type HourlyCountRow = {
  pageId: string;
  hour: number;
  inboundMessages: number;
  humanReplies: number;
};

type CustomerConversationRow = { pageId: string; conversationId: string };
type ReplySampleRow = {
  pageId: string;
  agentId: string | null;
  seconds: number;
  isFirst: boolean;
};
type ReplySampleDatabaseRow = Omit<ReplySampleRow, 'isFirst'> & {
  responseGroup: number;
  historyComplete: boolean;
};
type QueueRow = {
  conversationId: string;
  pageId: string;
  contactName: string;
  assignedAgentId: string | null;
  lastInboundAt: Date;
  waitStartedAt: Date;
};
type ActivePageCountRow = {
  pageId: string;
  assignedAgentId: string | null;
  count: number;
};
type PeriodReplyRow = { agentId: string | null; count: number };

const HUMAN_PAGE_MARKER = Prisma.sql`(
  m.sender_type = 'PAGE'
  AND COALESCE(m.metadata->>${PAGE_REPLY_SOURCE_METADATA.verifiedHuman}, 'false') = 'true'
  AND COALESCE(m.metadata->>${PAGE_REPLY_SOURCE_METADATA.automated}, 'false') <> 'true'
  AND upper(COALESCE(m.metadata->>${PAGE_REPLY_SOURCE_METADATA.classification}, '')) <> 'AUTOMATED'
)`;
const AUTOMATED_MARKER = Prisma.sql`(
  m.sender_type = 'PAGE'
  AND (
    COALESCE(m.metadata->>${PAGE_REPLY_SOURCE_METADATA.automated}, 'false') = 'true'
    OR upper(COALESCE(m.metadata->>${PAGE_REPLY_SOURCE_METADATA.classification}, '')) = 'AUTOMATED'
  )
)`;

// A completed Meta scan can cover multiple local conversations. Only inherit
// coverage for an unlinked conversation when its provider thread is unambiguous
// and the scan reached activity at or after the local conversation opened.
const CONVERSATION_HISTORY_COMPLETE = Prisma.sql`(
  EXISTS (
    SELECT 1 FROM page_conversation_syncs direct_sync
    WHERE direct_sync.conversation_id = c.id
      AND direct_sync.history_complete
  )
  OR (
    c.meta_conversation_id IS NULL
    AND EXISTS (
      SELECT 1 FROM conversations linked
      JOIN page_conversation_syncs thread_sync ON thread_sync.conversation_id = linked.id
      WHERE linked.page_id = c.page_id
        AND linked.contact_id = c.contact_id
        AND linked.meta_conversation_id = thread_sync.meta_conversation_id
        AND thread_sync.history_complete
        AND thread_sync.synced_at >= c.opened_at
        AND thread_sync.meta_updated_at >= c.opened_at
        AND NOT EXISTS (
          SELECT 1 FROM conversations other_thread
          WHERE other_thread.page_id = c.page_id
            AND other_thread.contact_id = c.contact_id
            AND other_thread.meta_conversation_id <> linked.meta_conversation_id
        )
    )
  )
)`;

function uuidList(values: string[]): Prisma.Sql {
  return Prisma.join(values.map((value) => Prisma.sql`${value}::uuid`));
}

@Injectable()
export class PrismaAnalyticsRepository implements AnalyticsRepository {
  constructor(private readonly prisma: PrismaService) {}

  async overview(filters: ReportFilters): Promise<DashboardOverview> {
    const pages = await this.loadPageScope(filters);
    const periodContext = await this.loadPeriod(filters, pages);
    const period = periodContext.period;
    const legacy = await this.loadLegacyOverview(pages.map((page) => page.id));
    if (pages.length === 0) return emptyDashboard(period, legacy);

    const pageIds = pages.map((page) => page.id);
    const [counts, daily, samples, queue, active, replies, handoffs] =
      await Promise.all([
        this.loadPeriodCounts(filters, pageIds),
        this.loadDailyCounts(filters, pageIds),
        this.loadReplySamples(filters, pageIds),
        this.loadCurrentQueue(pageIds),
        this.loadActiveCounts(pageIds),
        this.loadPeriodAgentReplies(filters, pageIds),
        this.handoffs(filters),
      ]);

    const pageCounts = new Map(counts.map((row) => [row.pageId, row]));
    const queueByPage = groupBy(queue, (row) => row.pageId);
    const activeByPage = groupBy(active, (row) => row.pageId);
    const samplesByPage = groupBy(samples, (row) => row.pageId);
    const samplesByAgent = groupBy(
      samples.filter((row) => row.agentId !== null),
      (row) => row.agentId!,
    );
    const countsByPage = new Map<string, PeriodCountRow>();
    for (const page of pages) {
      countsByPage.set(
        page.id,
        pageCounts.get(page.id) ?? emptyPeriodCount(page.id),
      );
    }

    const now = new Date();
    const waiting24h = queue.filter(
      (row) => now.getTime() - row.waitStartedAt.getTime() >= 86_400_000,
    ).length;
    const outsideReplyWindow = queue.filter(
      (row) => now.getTime() - row.lastInboundAt.getTime() >= 86_400_000,
    ).length;
    const totalSamples = samples.map((row) => row.seconds);
    const firstSamples = samples
      .filter((row) => row.isFirst)
      .map((row) => row.seconds);
    const response = summarizeResponseTimes(totalSamples);
    const firstResponse = summarizeResponseTimes(firstSamples);
    const messageTotals = addPeriodCounts([...countsByPage.values()]);
    const activeConversationTotal = sum(
      [...countsByPage.values()].map((row) => row.activeConversations),
    );
    const queueOldestSeconds = maxWaitSeconds(queue, now);
    const unassignedConversations = sum(
      [...activeByPage.values()]
        .flat()
        .filter((row) => row.assignedAgentId === null)
        .map((row) => row.count),
    );

    const byPage = pages.map((page) => {
      const count = countsByPage.get(page.id)!;
      const pageSamples = samplesByPage.get(page.id) ?? [];
      const pageFirst = pageSamples.filter((sample) => sample.isFirst);
      const pageQueue = queueByPage.get(page.id) ?? [];
      return {
        pageId: page.id,
        pageName: page.name,
        activeConversations: count.activeConversations,
        inboundMessages: count.inboundMessages,
        humanReplies: count.humanReplies,
        unknownPageReplies: count.unknownPageReplies,
        externalReplies: count.externalReplies,
        avgFirstResponseSeconds: summarizeResponseTimes(
          pageFirst.map((sample) => sample.seconds),
        ).avgSeconds,
        medianFirstResponseSeconds: summarizeResponseTimes(
          pageFirst.map((sample) => sample.seconds),
        ).medianSeconds,
        firstResponseCount: pageFirst.length,
        avgResponseSeconds: summarizeResponseTimes(
          pageSamples.map((sample) => sample.seconds),
        ).avgSeconds,
        medianResponseSeconds: summarizeResponseTimes(
          pageSamples.map((sample) => sample.seconds),
        ).medianSeconds,
        responseCount: pageSamples.length,
        maxResponseSeconds: summarizeResponseTimes(
          pageSamples.map((sample) => sample.seconds),
        ).maxSeconds,
        queueCount: pageQueue.length,
        queueOldestSeconds: maxWaitSeconds(pageQueue, now),
        unassignedConversations: (activeByPage.get(page.id) ?? [])
          .filter((row) => row.assignedAgentId === null)
          .reduce((total, row) => total + row.count, 0),
        connectionStatus: page.connectionStatus,
        lastSyncAt: page.lastSyncAt,
        backfillPending: page.backfillPending,
      };
    });

    const dailyTotals = new Map<
      string,
      { inboundMessages: number; humanReplies: number }
    >();
    for (const row of daily) {
      const current = dailyTotals.get(row.date) ?? {
        inboundMessages: 0,
        humanReplies: 0,
      };
      current.inboundMessages += row.inboundMessages;
      current.humanReplies += row.humanReplies;
      dailyTotals.set(row.date, current);
    }
    const dailySeries = dateRange(filters.from, filters.to).map((date) => ({
      date,
      ...(dailyTotals.get(date) ?? { inboundMessages: 0, humanReplies: 0 }),
    }));

    const agentReplyCounts = new Map(
      replies
        .filter((row): row is PeriodReplyRow & { agentId: string } =>
          Boolean(row.agentId),
        )
        .map((row) => [row.agentId, row.count]),
    );
    const activeByAgent = new Map<string, number>();
    for (const row of active) {
      if (!row.assignedAgentId) continue;
      activeByAgent.set(
        row.assignedAgentId,
        (activeByAgent.get(row.assignedAgentId) ?? 0) + row.count,
      );
    }
    const agentIds = new Set([
      ...activeByAgent.keys(),
      ...agentReplyCounts.keys(),
    ]);
    const agentNames = await this.loadAgentNames([...agentIds]);
    const workload = [...agentIds]
      .map((agentId) => {
        const agentSamples = samplesByAgent.get(agentId) ?? [];
        const metrics = summarizeResponseTimes(
          agentSamples.map((sample) => sample.seconds),
        );
        return {
          agentId,
          agentName: agentNames.get(agentId) ?? 'Unknown agent',
          currentAssigned: activeByAgent.get(agentId) ?? 0,
          periodReplies: agentReplyCounts.get(agentId) ?? 0,
          avgResponseSeconds: metrics.avgSeconds,
          medianResponseSeconds: metrics.medianSeconds,
          responseCount: metrics.count,
        };
      })
      .sort((left, right) => left.agentName.localeCompare(right.agentName));

    return {
      period,
      totals: {
        activeConversations: activeConversationTotal,
        inboundMessages: messageTotals.inboundMessages,
        humanReplies: messageTotals.humanReplies,
        convoxReplies: messageTotals.convoxReplies,
        externalReplies: messageTotals.externalReplies,
        automatedReplies: messageTotals.automatedReplies,
        avgFirstResponseSeconds: firstResponse.avgSeconds,
        medianFirstResponseSeconds: firstResponse.medianSeconds,
        firstResponseCount: firstResponse.count,
        avgResponseSeconds: response.avgSeconds,
        medianResponseSeconds: response.medianSeconds,
        p90ResponseSeconds: response.p90Seconds,
        responseCount: response.count,
        maxResponseSeconds: response.maxSeconds,
        sla: slaCounts(totalSamples),
        needsHumanReply: queue.length,
        waiting24h,
        oldestWaitingSeconds: queueOldestSeconds,
        outsideReplyWindow,
        unassignedConversations,
        timeoutHandoffs: handoffs.total,
      },
      responseRanges: countResponseRanges(totalSamples),
      daily: dailySeries,
      byPage,
      workload,
      ...legacy,
    };
  }

  async pages(filters: ReportFilters): Promise<PageTelemetryReport> {
    const pages = await this.loadPageScope(filters);
    const periodContext = await this.loadPeriod(filters, pages);
    const period = periodContext.period;
    if (pages.length === 0) return emptyPageReport(period);

    const pageIds = pages.map((page) => page.id);
    const [counts, daily, customerRows, samples, queue, active] =
      await Promise.all([
        this.loadPeriodCounts(filters, pageIds),
        this.loadHourlyCounts(filters, pageIds),
        this.loadCustomerConversations(filters, pageIds),
        this.loadReplySamples(filters, pageIds),
        this.loadCurrentQueue(pageIds),
        this.loadActiveCounts(pageIds),
      ]);

    const pageCounts = new Map(counts.map((row) => [row.pageId, row]));
    const customersByPage = groupBy(customerRows, (row) => row.pageId);
    const samplesByPage = groupBy(samples, (row) => row.pageId);
    const queueByPage = groupBy(queue, (row) => row.pageId);
    const activeByPage = groupBy(active, (row) => row.pageId);
    const hourlyByPage = groupBy(daily, (row) => row.pageId);
    const now = new Date();

    const items: PageMetricRow[] = pages.map((page) => {
      const count = pageCounts.get(page.id) ?? emptyPeriodCount(page.id);
      const pageCustomers = customersByPage.get(page.id) ?? [];
      const customerConversationIds = new Set(
        pageCustomers.map((row) => row.conversationId),
      );
      const pageQueue = queueByPage.get(page.id) ?? [];
      const waitingFromPeriod = pageQueue.filter((row) =>
        customerConversationIds.has(row.conversationId),
      ).length;
      const pageSamples = samplesByPage.get(page.id) ?? [];
      const firstSamples = pageSamples
        .filter((sample) => sample.isFirst)
        .map((sample) => sample.seconds);
      const response = summarizeResponseTimes(
        pageSamples.map((sample) => sample.seconds),
      );
      const pageActive = activeByPage.get(page.id) ?? [];
      const pageHourly = hourlyByPage.get(page.id) ?? [];
      const completeCount = periodContext.completeByPage.get(page.id) ?? 0;
      const totalCount = periodContext.totalByPage.get(page.id) ?? 0;
      return {
        pageId: page.id,
        pageName: page.name,
        category: page.category,
        activeConversations: count.activeConversations,
        customers: pageCustomers.length,
        inboundMessages: count.inboundMessages,
        humanReplies: count.humanReplies,
        convoxReplies: count.convoxReplies,
        externalReplies: count.externalReplies,
        unknownPageReplies: count.unknownPageReplies,
        automatedReplies: count.automatedReplies,
        conversationsReplied: count.conversationsReplied,
        responseRate: pageCustomers.length
          ? (pageCustomers.length -
              Math.min(waitingFromPeriod, pageCustomers.length)) /
            pageCustomers.length
          : null,
        waitingFromPeriod,
        waiting: {
          count: pageQueue.length,
          over24h: pageQueue.filter(
            (row) => now.getTime() - row.waitStartedAt.getTime() >= 86_400_000,
          ).length,
          oldestSeconds: maxWaitSeconds(pageQueue, now),
        },
        firstResponse: summarizeResponseTimes(firstSamples),
        response,
        sla: slaCounts(pageSamples.map((sample) => sample.seconds)),
        hourly: Array.from({ length: 24 }, (_, hour) => {
          const row = pageHourly.find((item) => item.hour === hour);
          return {
            hour,
            inboundMessages: row?.inboundMessages ?? 0,
            humanReplies: row?.humanReplies ?? 0,
          };
        }),
        unassignedConversations: pageActive
          .filter((row) => row.assignedAgentId === null)
          .reduce((total, row) => total + row.count, 0),
        connectionStatus: page.connectionStatus,
        lastSyncAt: page.lastSyncAt,
        backfillPending: page.backfillPending,
        historyComplete:
          totalCount > 0 &&
          completeCount === totalCount &&
          !page.backfillPending,
      };
    });

    const allSamples = samples.map((sample) => sample.seconds);
    const allCustomers = customerRows.length;
    const allQueueWaitingFromPeriod = queue.filter((row) =>
      customerRows.some(
        (customer) => customer.conversationId === row.conversationId,
      ),
    ).length;
    const totalHourly = Array.from({ length: 24 }, (_, hour) => {
      const matches = daily.filter((row) => row.hour === hour);
      return {
        hour,
        inboundMessages: sum(matches.map((row) => row.inboundMessages)),
        humanReplies: sum(matches.map((row) => row.humanReplies)),
      };
    });
    const overallCounts = addPeriodCounts([...pageCounts.values()]);
    const overall: PageTelemetryReport['overall'] = {
      activeConversations: sum(
        [...pageCounts.values()].map((row) => row.activeConversations),
      ),
      customers: allCustomers,
      inboundMessages: overallCounts.inboundMessages,
      humanReplies: overallCounts.humanReplies,
      convoxReplies: overallCounts.convoxReplies,
      externalReplies: overallCounts.externalReplies,
      unknownPageReplies: overallCounts.unknownPageReplies,
      automatedReplies: overallCounts.automatedReplies,
      conversationsReplied: overallCounts.conversationsReplied,
      responseRate: allCustomers
        ? (allCustomers - Math.min(allQueueWaitingFromPeriod, allCustomers)) /
          allCustomers
        : null,
      waitingFromPeriod: allQueueWaitingFromPeriod,
      waiting: {
        count: queue.length,
        over24h: queue.filter(
          (row) => now.getTime() - row.waitStartedAt.getTime() >= 86_400_000,
        ).length,
        oldestSeconds: maxWaitSeconds(queue, now),
      },
      firstResponse: summarizeResponseTimes(
        samples
          .filter((sample) => sample.isFirst)
          .map((sample) => sample.seconds),
      ),
      response: summarizeResponseTimes(allSamples),
      sla: slaCounts(allSamples),
      hourly: totalHourly,
      unassignedConversations: active
        .filter((row) => row.assignedAgentId === null)
        .reduce((total, row) => total + row.count, 0),
    };

    const categoryPages = groupBy(
      items,
      (item) => item.category ?? 'Uncategorized',
    );
    const categories = new Set([
      'Central Pages',
      'Big 5 Campuses',
      'Local Campus Pages',
      ...categoryPages.keys(),
    ]);
    const categoryTotals = [...categories]
      .map((category) => {
        const categoryRows = categoryPages.get(category) ?? [];
        const customers = sum(categoryRows.map((row) => row.customers));
        const pendingFromPeriod = sum(
          categoryRows.map((row) => row.waitingFromPeriod),
        );
        return {
          category,
          customers,
          inboundMessages: sum(categoryRows.map((row) => row.inboundMessages)),
          humanReplies: sum(categoryRows.map((row) => row.humanReplies)),
          responseRate: customers
            ? (customers - Math.min(pendingFromPeriod, customers)) / customers
            : null,
        };
      })
      .sort((left, right) => left.category.localeCompare(right.category));

    return { period, overall, items, categoryTotals };
  }

  async handoffs(
    filters: ReportFilters & { agentId?: string },
  ): Promise<AgentHandoffsReport> {
    const pages = await this.loadPageScope(filters);
    const period = (await this.loadPeriod(filters, pages)).period;
    if (pages.length === 0) {
      return { period, byAgent: [], items: [], overdueItems: [], total: 0 };
    }

    const pageIds = pages.map((page) => page.id);
    const pageScope = Prisma.sql`p.id IN (${uuidList(pageIds)})`;
    const agentClause = filters.agentId
      ? Prisma.sql`AND a.from_agent_id = ${filters.agentId}::uuid`
      : Prisma.empty;
    const handoffRows = await this.prisma.$queryRaw<
      AgentHandoffItem[]
    >(Prisma.sql`
      SELECT a.id AS "assignmentId", c.id AS "conversationId",
        COALESCE(contact.display_name, contact.meta_psid) AS "contactName",
        p.id AS "pageId", p.name AS "pageName",
        a.from_agent_id AS "originalAgentId",
        COALESCE(concat_ws(' ', original.first_name, original.last_name), original.full_name, original.username) AS "originalAgentName",
        a.to_agent_id AS "replacementAgentId",
        COALESCE(concat_ws(' ', replacement.first_name, replacement.last_name), replacement.full_name, replacement.username) AS "replacementAgentName",
        a.reply_wait_started_at AS "replyWaitStartedAt",
        a.reply_deadline_at AS "replyDeadlineAt",
        a.reply_handoff_at AS "actualHandoffAt",
        a.reply_timeout_hours AS "thresholdHours"
      FROM conversation_assignments a
      JOIN conversations c ON c.id = a.conversation_id
      JOIN facebook_pages p ON p.id = c.page_id
      JOIN contacts contact ON contact.id = c.contact_id
      JOIN users original ON original.id = a.from_agent_id
      JOIN users replacement ON replacement.id = a.to_agent_id
      WHERE ${pageScope}
        AND p.is_active = TRUE
        AND (p.cutoff_at IS NULL OR EXISTS (
          SELECT 1 FROM messages visible_message
          WHERE visible_message.conversation_id = c.id
            AND visible_message.sent_at >= p.cutoff_at
        ))
        AND a.assignment_type = 'AUTO_REASSIGN'
        AND a.reason = 'REPLY_TIMEOUT'
        AND a.reply_wait_started_at IS NOT NULL
        AND a.reply_deadline_at IS NOT NULL
        AND a.reply_handoff_at >= ${filters.since}
        AND a.reply_handoff_at < ${filters.until}
        ${agentClause}
      ORDER BY a.reply_handoff_at DESC, a.id DESC
    `);

    const overdueAgentClause = filters.agentId
      ? Prisma.sql`AND d.current_owner_agent_id = ${filters.agentId}::uuid`
      : Prisma.empty;
    const overdueRows = await this.prisma.$queryRaw<
      OverdueHandoffItem[]
    >(Prisma.sql`
      SELECT c.id AS "conversationId",
        COALESCE(contact.display_name, contact.meta_psid) AS "contactName",
        p.id AS "pageId", p.name AS "pageName",
        d.current_owner_agent_id AS "originalAgentId",
        COALESCE(concat_ws(' ', original.first_name, original.last_name), original.full_name, original.username) AS "originalAgentName",
        d.reply_wait_started_at AS "replyWaitStartedAt",
        d.reply_deadline_at AS "replyDeadlineAt",
        d.reply_timeout_hours AS "thresholdHours"
      FROM conversation_reply_deadlines d
      JOIN conversations c ON c.id = d.conversation_id
      JOIN facebook_pages p ON p.id = c.page_id
      JOIN contacts contact ON contact.id = c.contact_id
      JOIN users original ON original.id = d.current_owner_agent_id
      WHERE ${pageScope}
        AND p.is_active = TRUE
        AND (p.cutoff_at IS NULL OR EXISTS (
          SELECT 1 FROM messages visible_message
          WHERE visible_message.conversation_id = c.id
            AND visible_message.sent_at >= p.cutoff_at
        ))
        AND c.status IN ('UNASSIGNED','ASSIGNED','IN_PROGRESS','WAITING_CUSTOMER')
        AND (c.last_human_reply_at IS NULL OR c.last_inbound_at > c.last_human_reply_at)
        AND d.state = 'OVERDUE'
        AND d.reply_deadline_at >= ${filters.since}
        AND d.reply_deadline_at < ${filters.until}
        ${overdueAgentClause}
      ORDER BY d.reply_deadline_at ASC, d.id ASC
    `);

    const grouped = groupBy(handoffRows, (item) => item.originalAgentId);
    const byAgent = [...grouped.entries()]
      .map(([agentId, items]) => ({
        agentId,
        agentName: items[0]?.originalAgentName ?? 'Unknown agent',
        count: items.length,
      }))
      .sort(
        (left, right) =>
          right.count - left.count ||
          left.agentName.localeCompare(right.agentName),
      );
    return {
      period,
      byAgent,
      items: handoffRows,
      overdueItems: overdueRows,
      total: handoffRows.length,
    };
  }

  agents(): Promise<AgentAnalytics[]> {
    return this.prisma.$queryRaw<AgentAnalytics[]>`
      SELECT u.id AS "agentId",
        COALESCE(concat_ws(' ', u.first_name, u.last_name), u.full_name, u.username) AS "fullName",
        count(c.id)::int AS "totalConversations",
        count(c.id) FILTER (WHERE c.status IN ('UNASSIGNED','ASSIGNED','IN_PROGRESS','WAITING_CUSTOMER'))::int AS "activeConversations",
        avg(EXTRACT(EPOCH FROM c.first_response_at - c.opened_at))::float8 AS "averageFirstResponseSeconds",
        avg(EXTRACT(EPOCH FROM c.resolved_at - c.opened_at))::float8 AS "averageResolutionSeconds"
      FROM users u LEFT JOIN conversations c ON c.assigned_agent_id = u.id
        AND EXISTS (
          SELECT 1 FROM facebook_pages p WHERE p.id = c.page_id AND p.is_active
            AND (p.cutoff_at IS NULL OR EXISTS (
              SELECT 1 FROM messages visible_message
              WHERE visible_message.conversation_id = c.id
                AND visible_message.sent_at >= p.cutoff_at
            ))
        )
      WHERE u.role = 'AGENT' GROUP BY u.id, u.first_name, u.last_name, u.full_name, u.username
      ORDER BY "fullName"
    `;
  }

  private loadPageScope(filters: ReportFilters): Promise<PageScopeRow[]> {
    return this.prisma.facebookPage.findMany({
      where: {
        isActive: true,
        ...(filters.pageIds === undefined
          ? {}
          : { id: { in: filters.pageIds } }),
      },
      select: {
        id: true,
        name: true,
        category: true,
        connectionStatus: true,
        lastSyncAt: true,
        backfillPending: true,
        conversationStartDate: true,
        cutoffAt: true,
      },
      orderBy: { name: 'asc' },
    });
  }

  private async loadPeriod(
    filters: ReportFilters,
    pages: PageScopeRow[],
  ): Promise<{
    period: ReportPeriod;
    completeByPage: Map<string, number>;
    totalByPage: Map<string, number>;
  }> {
    const pageIds = pages.map((page) => page.id);
    const coverage = pageIds.length
      ? await this.prisma.$queryRaw<PageCoverageRow[]>`
          SELECT p.id AS "pageId",
            count(DISTINCT c.id)::int AS "totalConversations",
            count(DISTINCT c.id) FILTER (WHERE ${CONVERSATION_HISTORY_COMPLETE})::int AS "completeConversations"
          FROM facebook_pages p
          LEFT JOIN conversations c ON c.page_id = p.id AND (
            p.cutoff_at IS NULL OR EXISTS (
              SELECT 1 FROM messages visible_message
              WHERE visible_message.conversation_id = c.id
                AND visible_message.sent_at >= p.cutoff_at
            )
          )
          WHERE p.id IN (${uuidList(pageIds)})
          GROUP BY p.id
        `
      : [];
    const coverageByPage = new Map(coverage.map((row) => [row.pageId, row]));
    const completeByPage = new Map(
      pages.map((page) => [
        page.id,
        coverageByPage.get(page.id)?.completeConversations ?? 0,
      ]),
    );
    const totalByPage = new Map(
      pages.map((page) => [
        page.id,
        coverageByPage.get(page.id)?.totalConversations ?? 0,
      ]),
    );
    const historyFromCandidates = pages
      .map((page) =>
        page.conversationStartDate
          ? page.conversationStartDate.toISOString().slice(0, 10)
          : page.cutoffAt
            ? new Date(page.cutoffAt).toISOString().slice(0, 10)
            : null,
      )
      .filter((date): date is string => Boolean(date))
      .sort();
    const syncTimes = pages
      .map((page) => page.lastSyncAt)
      .filter((value): value is Date => value instanceof Date)
      .sort((left, right) => left.getTime() - right.getTime());
    const historyComplete =
      pages.length > 0 &&
      pages.every((page) => {
        const count = totalByPage.get(page.id) ?? 0;
        return (
          count > 0 &&
          completeByPage.get(page.id) === count &&
          !page.backfillPending
        );
      });
    return {
      period: {
        from: filters.from,
        to: filters.to,
        timeZone: filters.timeZone,
        businessDayStartHour: filters.businessDayStartHour,
        historyFrom: historyFromCandidates[0] ?? null,
        historyTo: syncTimes.length
          ? new Intl.DateTimeFormat('en-CA', {
              timeZone: filters.timeZone,
              year: 'numeric',
              month: '2-digit',
              day: '2-digit',
            }).format(syncTimes[syncTimes.length - 1])
          : null,
        historyComplete,
        completeConversations: sum([...completeByPage.values()]),
        totalConversations: sum([...totalByPage.values()]),
        pageIds,
      },
      completeByPage,
      totalByPage,
    };
  }

  private async loadPeriodCounts(
    filters: ReportFilters,
    pageIds: string[],
  ): Promise<PeriodCountRow[]> {
    return this.prisma.$queryRaw<PeriodCountRow[]>(Prisma.sql`
      SELECT p.id AS "pageId",
        count(DISTINCT m.conversation_id)::int AS "activeConversations",
        count(DISTINCT m.conversation_id) FILTER (
          WHERE m.direction = 'INBOUND' AND m.sender_type = 'CUSTOMER'
        )::int AS customers,
        count(*) FILTER (
          WHERE m.direction = 'INBOUND' AND m.sender_type = 'CUSTOMER'
        )::int AS "inboundMessages",
        count(*) FILTER (
          WHERE m.direction = 'OUTBOUND' AND m.sender_type = 'AGENT'
        )::int + count(*) FILTER (
          WHERE m.direction = 'OUTBOUND' AND ${HUMAN_PAGE_MARKER}
        )::int AS "humanReplies",
        count(*) FILTER (
          WHERE m.direction = 'OUTBOUND' AND m.sender_type = 'AGENT'
        )::int AS "convoxReplies",
        count(*) FILTER (
          WHERE m.direction = 'OUTBOUND' AND ${HUMAN_PAGE_MARKER}
        )::int AS "externalReplies",
        count(*) FILTER (
          WHERE m.direction = 'OUTBOUND' AND m.sender_type = 'PAGE'
            AND NOT ${HUMAN_PAGE_MARKER} AND NOT ${AUTOMATED_MARKER}
        )::int AS "unknownPageReplies",
        count(*) FILTER (
          WHERE m.direction = 'OUTBOUND' AND ${AUTOMATED_MARKER}
        )::int AS "automatedReplies",
        count(DISTINCT m.conversation_id) FILTER (
          WHERE m.direction = 'OUTBOUND' AND (
            m.sender_type = 'AGENT' OR ${HUMAN_PAGE_MARKER}
          )
        )::int AS "conversationsReplied"
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      JOIN facebook_pages p ON p.id = c.page_id
      WHERE p.is_active = TRUE
        AND p.id IN (${uuidList(pageIds)})
        AND m.sent_at >= ${filters.since}
        AND m.sent_at < ${filters.until}
        AND (p.cutoff_at IS NULL OR m.sent_at >= p.cutoff_at)
      GROUP BY p.id
    `);
  }

  private loadDailyCounts(
    filters: ReportFilters,
    pageIds: string[],
  ): Promise<DailyCountRow[]> {
    const shiftSeconds =
      filters.businessDayStartHour === 0
        ? 0
        : (24 - filters.businessDayStartHour) * 3_600 - 1;
    return this.prisma.$queryRaw<DailyCountRow[]>(Prisma.sql`
      SELECT p.id AS "pageId",
        ((timezone(${filters.timeZone}, m.sent_at) + make_interval(secs => ${shiftSeconds}))::date)::text AS date,
        count(*) FILTER (
          WHERE m.direction = 'INBOUND' AND m.sender_type = 'CUSTOMER'
        )::int AS "inboundMessages",
        count(*) FILTER (
          WHERE m.direction = 'OUTBOUND' AND (
            m.sender_type = 'AGENT' OR ${HUMAN_PAGE_MARKER}
          )
        )::int AS "humanReplies"
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      JOIN facebook_pages p ON p.id = c.page_id
      WHERE p.is_active = TRUE
        AND p.id IN (${uuidList(pageIds)})
        AND m.sent_at >= ${filters.since}
        AND m.sent_at < ${filters.until}
        AND (p.cutoff_at IS NULL OR m.sent_at >= p.cutoff_at)
      GROUP BY p.id, date ORDER BY date
    `);
  }

  private loadHourlyCounts(
    filters: ReportFilters,
    pageIds: string[],
  ): Promise<HourlyCountRow[]> {
    return this.prisma.$queryRaw<HourlyCountRow[]>(Prisma.sql`
      SELECT p.id AS "pageId",
        extract(hour FROM timezone(${filters.timeZone}, m.sent_at))::int AS hour,
        count(*) FILTER (
          WHERE m.direction = 'INBOUND' AND m.sender_type = 'CUSTOMER'
        )::int AS "inboundMessages",
        count(*) FILTER (
          WHERE m.direction = 'OUTBOUND' AND (
            m.sender_type = 'AGENT' OR ${HUMAN_PAGE_MARKER}
          )
        )::int AS "humanReplies"
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      JOIN facebook_pages p ON p.id = c.page_id
      WHERE p.is_active = TRUE
        AND p.id IN (${uuidList(pageIds)})
        AND m.sent_at >= ${filters.since}
        AND m.sent_at < ${filters.until}
        AND (p.cutoff_at IS NULL OR m.sent_at >= p.cutoff_at)
      GROUP BY p.id, hour ORDER BY p.id, hour
    `);
  }

  private loadCustomerConversations(
    filters: ReportFilters,
    pageIds: string[],
  ): Promise<CustomerConversationRow[]> {
    return this.prisma.$queryRaw<CustomerConversationRow[]>(Prisma.sql`
      SELECT DISTINCT p.id AS "pageId", c.id AS "conversationId"
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      JOIN facebook_pages p ON p.id = c.page_id
      WHERE p.is_active = TRUE
        AND p.id IN (${uuidList(pageIds)})
        AND m.direction = 'INBOUND'
        AND m.sender_type = 'CUSTOMER'
        AND m.sent_at >= ${filters.since}
        AND m.sent_at < ${filters.until}
        AND (p.cutoff_at IS NULL OR m.sent_at >= p.cutoff_at)
    `);
  }

  private async loadReplySamples(
    filters: ReportFilters,
    pageIds: string[],
  ): Promise<ReplySampleRow[]> {
    const rows = await this.prisma.$queryRaw<
      ReplySampleDatabaseRow[]
    >(Prisma.sql`
      WITH period_conversations AS (
        SELECT DISTINCT m.conversation_id, ${CONVERSATION_HISTORY_COMPLETE} AS history_complete
        FROM messages m
        JOIN conversations c ON c.id = m.conversation_id
        JOIN facebook_pages p ON p.id = c.page_id
        WHERE p.is_active = TRUE
          AND p.id IN (${uuidList(pageIds)})
          AND m.sent_at >= ${filters.since}
          AND m.sent_at < ${filters.until}
          AND (p.cutoff_at IS NULL OR m.sent_at >= p.cutoff_at)
      ), eligible AS (
        SELECT c.id AS conversation_id, p.id AS page_id, m.id AS message_id,
          m.sender_id, m.direction, m.sender_type, m.sent_at,
          pc.history_complete,
          (m.direction = 'OUTBOUND' AND m.sender_type = 'AGENT')
            OR (m.direction = 'OUTBOUND' AND ${HUMAN_PAGE_MARKER}) AS is_human
        FROM messages m
        JOIN conversations c ON c.id = m.conversation_id
        JOIN facebook_pages p ON p.id = c.page_id
        JOIN period_conversations pc ON pc.conversation_id = c.id
        WHERE p.is_active = TRUE
          AND p.id IN (${uuidList(pageIds)})
          AND m.sent_at < ${filters.until}
          AND (p.cutoff_at IS NULL OR m.sent_at >= p.cutoff_at)
      ), sequenced AS (
        SELECT eligible.*,
          COALESCE(sum(CASE WHEN is_human THEN 1 ELSE 0 END) OVER (
            PARTITION BY conversation_id ORDER BY sent_at, is_human, message_id
            ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
          ), 0)::int AS response_group
        FROM eligible
      ), customer_waits AS (
        SELECT conversation_id, page_id, response_group, min(sent_at) AS wait_started_at
        FROM sequenced
        WHERE direction = 'INBOUND' AND sender_type = 'CUSTOMER'
        GROUP BY conversation_id, page_id, response_group
      ), human_replies AS (
        SELECT conversation_id, page_id, sender_id, sender_type,
          response_group, sent_at AS reply_at, history_complete
        FROM sequenced WHERE is_human
      )
      SELECT reply.page_id AS "pageId",
        CASE WHEN reply.sender_type = 'AGENT' THEN reply.sender_id ELSE NULL END AS "agentId",
        extract(epoch FROM (reply.reply_at - wait.wait_started_at))::float8 AS seconds,
        wait.response_group AS "responseGroup",
        reply.history_complete AS "historyComplete"
      FROM human_replies reply
      JOIN customer_waits wait
        ON wait.conversation_id = reply.conversation_id
        AND wait.page_id = reply.page_id
        AND wait.response_group = reply.response_group
      WHERE reply.reply_at >= wait.wait_started_at
        AND reply.reply_at <= wait.wait_started_at + interval '7 days'
        AND reply.reply_at >= ${filters.since}
        AND reply.reply_at < ${filters.until}
    `);
    return rows.map(({ responseGroup, historyComplete, ...row }) => ({
      ...row,
      isFirst: isFirstResponseSample(responseGroup, historyComplete),
    }));
  }

  private loadCurrentQueue(pageIds: string[]): Promise<QueueRow[]> {
    return this.prisma.$queryRaw<QueueRow[]>(Prisma.sql`
      SELECT c.id AS "conversationId", p.id AS "pageId",
        COALESCE(contact.display_name, contact.meta_psid) AS "contactName",
        c.assigned_agent_id AS "assignedAgentId", c.last_inbound_at AS "lastInboundAt",
        COALESCE((
          SELECT min(inbound.sent_at)
          FROM messages inbound
          WHERE inbound.conversation_id = c.id
            AND inbound.direction = 'INBOUND'
            AND inbound.sender_type = 'CUSTOMER'
            AND (p.cutoff_at IS NULL OR inbound.sent_at >= p.cutoff_at)
            AND inbound.sent_at > COALESCE((
              SELECT max(reply.sent_at)
              FROM messages reply
              WHERE reply.conversation_id = c.id
                AND reply.direction = 'OUTBOUND'
                AND (
                  reply.sender_type = 'AGENT'
                  OR (reply.sender_type = 'PAGE'
                    AND reply.metadata->>${PAGE_REPLY_SOURCE_METADATA.verifiedHuman} = 'true'
                    AND COALESCE(reply.metadata->>${PAGE_REPLY_SOURCE_METADATA.automated}, 'false') <> 'true'
                    AND upper(COALESCE(reply.metadata->>${PAGE_REPLY_SOURCE_METADATA.classification}, '')) <> 'AUTOMATED')
                )
                AND (p.cutoff_at IS NULL OR reply.sent_at >= p.cutoff_at)
            ), '-infinity'::timestamptz)
        ), c.last_inbound_at) AS "waitStartedAt"
      FROM conversations c
      JOIN facebook_pages p ON p.id = c.page_id
      JOIN contacts contact ON contact.id = c.contact_id
      WHERE p.is_active = TRUE
        AND p.id IN (${uuidList(pageIds)})
        AND c.status IN ('UNASSIGNED','ASSIGNED','IN_PROGRESS','WAITING_CUSTOMER')
        AND c.last_inbound_at IS NOT NULL
        AND (p.cutoff_at IS NULL OR c.last_inbound_at >= p.cutoff_at)
        AND c.last_inbound_at > COALESCE((
          SELECT max(reply.sent_at)
          FROM messages reply
          WHERE reply.conversation_id = c.id
            AND reply.direction = 'OUTBOUND'
            AND (
              reply.sender_type = 'AGENT'
              OR (reply.sender_type = 'PAGE'
                AND reply.metadata->>${PAGE_REPLY_SOURCE_METADATA.verifiedHuman} = 'true'
                AND COALESCE(reply.metadata->>${PAGE_REPLY_SOURCE_METADATA.automated}, 'false') <> 'true'
                AND upper(COALESCE(reply.metadata->>${PAGE_REPLY_SOURCE_METADATA.classification}, '')) <> 'AUTOMATED')
            )
            AND (p.cutoff_at IS NULL OR reply.sent_at >= p.cutoff_at)
        ), '-infinity'::timestamptz)
        AND (p.cutoff_at IS NULL OR EXISTS (
          SELECT 1 FROM messages visible_message
          WHERE visible_message.conversation_id = c.id
            AND visible_message.sent_at >= p.cutoff_at
        ))
      ORDER BY p.name, c.last_inbound_at ASC
    `);
  }

  private loadActiveCounts(pageIds: string[]): Promise<ActivePageCountRow[]> {
    return this.prisma.$queryRaw<ActivePageCountRow[]>(Prisma.sql`
      SELECT p.id AS "pageId", c.assigned_agent_id AS "assignedAgentId",
        count(*)::int AS count
      FROM conversations c
      JOIN facebook_pages p ON p.id = c.page_id
      WHERE p.is_active = TRUE
        AND p.id IN (${uuidList(pageIds)})
        AND c.status IN ('UNASSIGNED','ASSIGNED','IN_PROGRESS','WAITING_CUSTOMER')
        AND (p.cutoff_at IS NULL OR EXISTS (
          SELECT 1 FROM messages visible_message
          WHERE visible_message.conversation_id = c.id
            AND visible_message.sent_at >= p.cutoff_at
        ))
      GROUP BY p.id, c.assigned_agent_id
    `);
  }

  private loadPeriodAgentReplies(
    filters: ReportFilters,
    pageIds: string[],
  ): Promise<PeriodReplyRow[]> {
    return this.prisma.$queryRaw<PeriodReplyRow[]>(Prisma.sql`
      SELECT m.sender_id AS "agentId", count(*)::int AS count
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      JOIN facebook_pages p ON p.id = c.page_id
      WHERE p.is_active = TRUE
        AND p.id IN (${uuidList(pageIds)})
        AND m.direction = 'OUTBOUND'
        AND m.sender_type = 'AGENT'
        AND m.sent_at >= ${filters.since}
        AND m.sent_at < ${filters.until}
        AND (p.cutoff_at IS NULL OR m.sent_at >= p.cutoff_at)
      GROUP BY m.sender_id
    `);
  }

  private async loadAgentNames(
    agentIds: string[],
  ): Promise<Map<string, string>> {
    if (agentIds.length === 0) return new Map();
    const users = await this.prisma.user.findMany({
      where: { id: { in: agentIds } },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        fullName: true,
        username: true,
      },
    });
    return new Map(
      users.map((user) => [
        user.id,
        [user.firstName, user.lastName].filter(Boolean).join(' ') ||
          user.fullName ||
          user.username,
      ]),
    );
  }

  private async loadLegacyOverview(
    pageIds: string[],
  ): Promise<
    Pick<
      AnalyticsOverview,
      | 'totalConversations'
      | 'openConversations'
      | 'unassignedConversations'
      | 'resolvedConversations'
      | 'incomingMessageCount'
      | 'outgoingMessageCount'
      | 'manualReassignmentCount'
      | 'averageFirstResponseSeconds'
      | 'averageResolutionSeconds'
      | 'volumeByPage'
    >
  > {
    if (pageIds.length === 0) {
      return {
        totalConversations: 0,
        openConversations: 0,
        unassignedConversations: 0,
        resolvedConversations: 0,
        incomingMessageCount: 0,
        outgoingMessageCount: 0,
        manualReassignmentCount: 0,
        averageFirstResponseSeconds: null,
        averageResolutionSeconds: null,
        volumeByPage: [],
      };
    }
    const [rows, counts] = await Promise.all([
      this.prisma.$queryRaw<AnalyticsOverview['volumeByPage']>(Prisma.sql`
        SELECT p.id AS "pageId", p.name, count(c.id)::int AS conversations
        FROM facebook_pages p
        LEFT JOIN conversations c ON c.page_id = p.id AND (
          p.cutoff_at IS NULL OR EXISTS (
            SELECT 1 FROM messages visible_message
            WHERE visible_message.conversation_id = c.id
              AND visible_message.sent_at >= p.cutoff_at
          )
        )
        WHERE p.is_active = TRUE AND p.id IN (${uuidList(pageIds)})
        GROUP BY p.id, p.name ORDER BY p.name
      `),
      this.prisma.$queryRaw<
        Array<{
          totalConversations: number;
          openConversations: number;
          unassignedConversations: number;
          resolvedConversations: number;
          incomingMessageCount: number;
          outgoingMessageCount: number;
          manualReassignmentCount: number;
          averageFirstResponseSeconds: number | null;
          averageResolutionSeconds: number | null;
        }>
      >(Prisma.sql`
        SELECT count(DISTINCT c.id)::int AS "totalConversations",
          count(DISTINCT c.id) FILTER (WHERE c.status IN ('UNASSIGNED','ASSIGNED','IN_PROGRESS','WAITING_CUSTOMER'))::int AS "openConversations",
          count(DISTINCT c.id) FILTER (WHERE c.status = 'UNASSIGNED')::int AS "unassignedConversations",
          count(DISTINCT c.id) FILTER (WHERE c.status = 'RESOLVED')::int AS "resolvedConversations",
          (SELECT count(*)::int FROM messages m JOIN conversations mc ON mc.id = m.conversation_id
            JOIN facebook_pages mp ON mp.id = mc.page_id
            WHERE mp.is_active = TRUE AND mp.id IN (${uuidList(pageIds)})
              AND m.direction = 'INBOUND' AND (mp.cutoff_at IS NULL OR m.sent_at >= mp.cutoff_at)) AS "incomingMessageCount",
          (SELECT count(*)::int FROM messages m JOIN conversations mc ON mc.id = m.conversation_id
            JOIN facebook_pages mp ON mp.id = mc.page_id
            WHERE mp.is_active = TRUE AND mp.id IN (${uuidList(pageIds)})
              AND m.direction = 'OUTBOUND' AND (mp.cutoff_at IS NULL OR m.sent_at >= mp.cutoff_at)) AS "outgoingMessageCount",
          (SELECT count(*)::int FROM conversation_assignments a JOIN conversations ac ON ac.id = a.conversation_id
            JOIN facebook_pages ap ON ap.id = ac.page_id
            WHERE ap.is_active = TRUE AND ap.id IN (${uuidList(pageIds)})
              AND a.assignment_type = 'MANUAL' AND a.from_agent_id IS NOT NULL
              AND (ap.cutoff_at IS NULL OR EXISTS (
                SELECT 1 FROM messages visible_message WHERE visible_message.conversation_id = ac.id
                  AND visible_message.sent_at >= ap.cutoff_at
              ))) AS "manualReassignmentCount",
          avg(EXTRACT(EPOCH FROM c.first_response_at - c.opened_at))::float8 AS "averageFirstResponseSeconds",
          avg(EXTRACT(EPOCH FROM c.resolved_at - c.opened_at))::float8 AS "averageResolutionSeconds"
        FROM conversations c JOIN facebook_pages p ON p.id = c.page_id
        WHERE p.is_active = TRUE AND p.id IN (${uuidList(pageIds)})
          AND (p.cutoff_at IS NULL OR EXISTS (
            SELECT 1 FROM messages visible_message WHERE visible_message.conversation_id = c.id
              AND visible_message.sent_at >= p.cutoff_at
          ))
      `),
    ]);
    return { ...counts[0], volumeByPage: rows };
  }
}

function emptyDashboard(
  period: ReportPeriod,
  legacy: Awaited<ReturnType<PrismaAnalyticsRepository['loadLegacyOverview']>>,
): DashboardOverview {
  return {
    period,
    totals: {
      activeConversations: 0,
      inboundMessages: 0,
      humanReplies: 0,
      convoxReplies: 0,
      externalReplies: 0,
      automatedReplies: 0,
      avgFirstResponseSeconds: null,
      medianFirstResponseSeconds: null,
      firstResponseCount: 0,
      avgResponseSeconds: null,
      medianResponseSeconds: null,
      p90ResponseSeconds: null,
      responseCount: 0,
      maxResponseSeconds: null,
      sla: { total: 0, within5Minutes: 0, within15Minutes: 0, within1Hour: 0 },
      needsHumanReply: 0,
      waiting24h: 0,
      oldestWaitingSeconds: null,
      outsideReplyWindow: 0,
      unassignedConversations: 0,
      timeoutHandoffs: 0,
    },
    responseRanges: countResponseRanges([]),
    daily: dateRange(period.from, period.to).map((date) => ({
      date,
      inboundMessages: 0,
      humanReplies: 0,
    })),
    byPage: [],
    workload: [],
    ...legacy,
  };
}

function emptyPageReport(period: ReportPeriod): PageTelemetryReport {
  const measures: ResponseMeasures = {
    avgSeconds: null,
    medianSeconds: null,
    p90Seconds: null,
    maxSeconds: null,
    count: 0,
  };
  return {
    period,
    overall: {
      activeConversations: 0,
      customers: 0,
      inboundMessages: 0,
      humanReplies: 0,
      convoxReplies: 0,
      externalReplies: 0,
      unknownPageReplies: 0,
      automatedReplies: 0,
      conversationsReplied: 0,
      responseRate: null,
      waitingFromPeriod: 0,
      waiting: { count: 0, over24h: 0, oldestSeconds: null },
      unassignedConversations: 0,
      firstResponse: measures,
      response: measures,
      sla: { total: 0, within5Minutes: 0, within15Minutes: 0, within1Hour: 0 },
      hourly: Array.from({ length: 24 }, (_, hour) => ({
        hour,
        inboundMessages: 0,
        humanReplies: 0,
      })),
    },
    items: [],
    categoryTotals: [],
  };
}

function emptyPeriodCount(pageId: string): PeriodCountRow {
  return {
    pageId,
    activeConversations: 0,
    customers: 0,
    inboundMessages: 0,
    humanReplies: 0,
    convoxReplies: 0,
    externalReplies: 0,
    unknownPageReplies: 0,
    automatedReplies: 0,
    conversationsReplied: 0,
  };
}

function addPeriodCounts(rows: PeriodCountRow[]) {
  return rows.reduce(
    (total, row) => ({
      inboundMessages: total.inboundMessages + row.inboundMessages,
      humanReplies: total.humanReplies + row.humanReplies,
      convoxReplies: total.convoxReplies + row.convoxReplies,
      externalReplies: total.externalReplies + row.externalReplies,
      unknownPageReplies: total.unknownPageReplies + row.unknownPageReplies,
      automatedReplies: total.automatedReplies + row.automatedReplies,
      conversationsReplied:
        total.conversationsReplied + row.conversationsReplied,
    }),
    {
      inboundMessages: 0,
      humanReplies: 0,
      convoxReplies: 0,
      externalReplies: 0,
      unknownPageReplies: 0,
      automatedReplies: 0,
      conversationsReplied: 0,
    },
  );
}

function slaCounts(samples: number[]) {
  return {
    total: samples.length,
    within5Minutes: samples.filter((seconds) => seconds < 300).length,
    within15Minutes: samples.filter((seconds) => seconds < 900).length,
    within1Hour: samples.filter((seconds) => seconds < 3_600).length,
  };
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const item of items) {
    const groupKey = key(item);
    const group = grouped.get(groupKey) ?? [];
    group.push(item);
    grouped.set(groupKey, group);
  }
  return grouped;
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function maxWaitSeconds(rows: QueueRow[], now: Date): number | null {
  if (rows.length === 0) return null;
  return Math.max(
    0,
    ...rows.map((row) =>
      Math.floor((now.getTime() - row.waitStartedAt.getTime()) / 1000),
    ),
  );
}

function dateRange(from: string, to: string): string[] {
  const [startYear, startMonth, startDay] = from.split('-').map(Number);
  const start = Date.UTC(startYear, startMonth - 1, startDay);
  const [endYear, endMonth, endDay] = to.split('-').map(Number);
  const end = Date.UTC(endYear, endMonth - 1, endDay);
  const days: string[] = [];
  for (let instant = start; instant <= end; instant += 86_400_000) {
    days.push(new Date(instant).toISOString().slice(0, 10));
  }
  return days;
}
