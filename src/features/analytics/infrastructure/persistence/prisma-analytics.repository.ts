import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../../core/database/prisma.service';
import type {
  AgentAnalytics,
  AnalyticsOverview,
  AnalyticsRepository,
} from '../../application/analytics-repository.port';

@Injectable()
export class PrismaAnalyticsRepository implements AnalyticsRepository {
  constructor(private readonly prisma: PrismaService) {}
  async overview(): Promise<AnalyticsOverview> {
    const [
      rows,
      incomingMessageCount,
      outgoingMessageCount,
      manualReassignmentCount,
      volumeByPage,
    ] = await Promise.all([
      this.prisma.$queryRaw<
        Array<
          Omit<
            AnalyticsOverview,
            | 'incomingMessageCount'
            | 'outgoingMessageCount'
            | 'manualReassignmentCount'
            | 'volumeByPage'
          >
        >
      >`
        SELECT count(*)::int AS "totalConversations",
          count(*) FILTER (WHERE c.status IN ('UNASSIGNED','ASSIGNED','IN_PROGRESS','WAITING_CUSTOMER'))::int AS "openConversations",
          count(*) FILTER (WHERE c.status = 'UNASSIGNED')::int AS "unassignedConversations",
          count(*) FILTER (WHERE c.status = 'RESOLVED')::int AS "resolvedConversations",
          avg(EXTRACT(EPOCH FROM c.first_response_at - c.opened_at))::float8 AS "averageFirstResponseSeconds",
          avg(EXTRACT(EPOCH FROM c.resolved_at - c.opened_at))::float8 AS "averageResolutionSeconds"
        FROM conversations c
        JOIN facebook_pages p ON p.id = c.page_id
        WHERE p.cutoff_at IS NULL OR EXISTS (
          SELECT 1 FROM messages visible_message
          WHERE visible_message.conversation_id = c.id
            AND visible_message.sent_at >= p.cutoff_at
        )
      `,
      this.prisma.$queryRaw<Array<{ count: number }>>`
        SELECT count(*)::int AS count FROM messages m
        JOIN conversations c ON c.id = m.conversation_id
        JOIN facebook_pages p ON p.id = c.page_id
        WHERE m.direction = 'INBOUND'
          AND (p.cutoff_at IS NULL OR m.sent_at >= p.cutoff_at)
      `,
      this.prisma.$queryRaw<Array<{ count: number }>>`
        SELECT count(*)::int AS count FROM messages m
        JOIN conversations c ON c.id = m.conversation_id
        JOIN facebook_pages p ON p.id = c.page_id
        WHERE m.direction = 'OUTBOUND'
          AND (p.cutoff_at IS NULL OR m.sent_at >= p.cutoff_at)
      `,
      this.prisma.$queryRaw<Array<{ count: number }>>`
        SELECT count(*)::int AS count FROM conversation_assignments a
        JOIN conversations c ON c.id = a.conversation_id
        JOIN facebook_pages p ON p.id = c.page_id
        WHERE a.assignment_type = 'MANUAL' AND a.from_agent_id IS NOT NULL
          AND (p.cutoff_at IS NULL OR EXISTS (
            SELECT 1 FROM messages visible_message
            WHERE visible_message.conversation_id = c.id
              AND visible_message.sent_at >= p.cutoff_at
          ))
      `,
      this.prisma.$queryRaw<AnalyticsOverview['volumeByPage']>`
        SELECT p.id AS "pageId", p.name, count(c.id)::int AS conversations FROM facebook_pages p
        LEFT JOIN conversations c ON c.page_id = p.id AND (
          p.cutoff_at IS NULL OR EXISTS (
            SELECT 1 FROM messages visible_message
            WHERE visible_message.conversation_id = c.id
              AND visible_message.sent_at >= p.cutoff_at
          )
        )
        GROUP BY p.id, p.name ORDER BY p.name
      `,
    ]);
    return {
      ...rows[0],
      incomingMessageCount: incomingMessageCount[0]?.count ?? 0,
      outgoingMessageCount: outgoingMessageCount[0]?.count ?? 0,
      manualReassignmentCount: manualReassignmentCount[0]?.count ?? 0,
      volumeByPage,
    };
  }
  agents(): Promise<AgentAnalytics[]> {
    return this.prisma.$queryRaw<AgentAnalytics[]>`
      SELECT u.id AS "agentId", u.full_name AS "fullName", count(c.id)::int AS "totalConversations",
        count(c.id) FILTER (WHERE c.status IN ('UNASSIGNED','ASSIGNED','IN_PROGRESS','WAITING_CUSTOMER'))::int AS "activeConversations",
        avg(EXTRACT(EPOCH FROM c.first_response_at - c.opened_at))::float8 AS "averageFirstResponseSeconds",
        avg(EXTRACT(EPOCH FROM c.resolved_at - c.opened_at))::float8 AS "averageResolutionSeconds"
      FROM users u LEFT JOIN conversations c ON c.assigned_agent_id = u.id
        AND EXISTS (
          SELECT 1 FROM facebook_pages p WHERE p.id = c.page_id
            AND (p.cutoff_at IS NULL OR EXISTS (
              SELECT 1 FROM messages visible_message
              WHERE visible_message.conversation_id = c.id
                AND visible_message.sent_at >= p.cutoff_at
            ))
        )
      WHERE u.role = 'AGENT' GROUP BY u.id, u.full_name ORDER BY u.full_name
    `;
  }
}
