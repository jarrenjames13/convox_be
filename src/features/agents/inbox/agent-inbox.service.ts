import { HttpStatus, Injectable } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { ApplicationException } from '../../../core/common/application.exception';
import { PrismaService } from '../../../core/database/prisma.service';
import type { AuthenticatedUser } from '../../../core/security/current-user.decorator';
import {
  Permission,
  ROLE_PERMISSIONS,
} from '../../../core/security/permissions';

@Injectable()
export class AgentInboxService {
  constructor(private readonly prisma: PrismaService) {}

  async getPages(user: AuthenticatedUser) {
    this.assertAgent(user);
    const [pages, preference] = await Promise.all([
      this.prisma.$queryRaw<
        Array<{ id: string; name: string; unread_count: number }>
      >`
        SELECT p.id,
               p.name,
               COUNT(DISTINCT c.id) FILTER (
                 WHERE rm.last_read_message_at IS NULL
                    OR c.last_inbound_at > rm.last_read_message_at
               )::int AS unread_count
          FROM page_agents pa
          JOIN facebook_pages p
            ON p.id = pa.page_id
           AND p.is_active = TRUE
          LEFT JOIN conversations c
            ON c.page_id = p.id
           AND c.assigned_agent_id = pa.agent_id
           AND c.last_inbound_at IS NOT NULL
           AND (p.cutoff_at IS NULL OR c.last_inbound_at >= p.cutoff_at)
          LEFT JOIN conversation_read_markers rm
            ON rm.conversation_id = c.id
           AND rm.user_id = pa.agent_id
         WHERE pa.agent_id = ${user.id}::uuid
           AND pa.is_enabled = TRUE
         GROUP BY p.id, p.name
         ORDER BY p.name ASC, p.id ASC
      `,
      this.prisma.agentInboxPreference.findUnique({
        where: { agentId: user.id },
        select: { selectedPageIds: true },
      }),
    ]);
    const availableIds = new Set(pages.map((page) => page.id));
    return {
      items: pages.map((page) => ({
        id: page.id,
        name: page.name,
        unreadCount: Number(page.unread_count),
      })),
      selectedPageIds: (preference?.selectedPageIds ?? []).filter((id) =>
        availableIds.has(id),
      ),
    };
  }

  async updatePages(user: AuthenticatedUser, selectedPageIds: string[]) {
    this.assertAgent(user);
    const ids = [...new Set(selectedPageIds)];
    const available = await this.prisma.pageAgent.findMany({
      where: {
        agentId: user.id,
        isEnabled: true,
        pageId: { in: ids },
        page: { isActive: true },
      },
      select: { pageId: true },
    });
    if (available.length !== ids.length) {
      throw new ApplicationException(
        'AGENT_INBOX_PAGE_NOT_ASSIGNED',
        'The inbox selection includes a Page that is not currently assigned to you.',
        HttpStatus.BAD_REQUEST,
      );
    }
    await this.prisma.agentInboxPreference.upsert({
      where: { agentId: user.id },
      create: { agentId: user.id, selectedPageIds: ids },
      update: { selectedPageIds: ids },
    });
    return this.getPages(user);
  }

  async markRead(conversationId: string, user: AuthenticatedUser) {
    const result = await this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM conversations WHERE id = ${conversationId}::uuid FOR UPDATE
      `;
      const conversation = await transaction.conversation.findUnique({
        where: { id: conversationId },
        include: { page: { select: { cutoffAt: true, isActive: true } } },
      });
      if (!conversation) throw conversationNotFound();
      if (!conversation.page.isActive) throw conversationNotFound();
      const canViewAll = ROLE_PERMISSIONS[user.role].has(
        Permission.ConversationsViewAll,
      );
      if (!canViewAll && conversation.assignedAgentId !== user.id) {
        throw new ApplicationException(
          'CONVERSATION_NOT_ASSIGNED',
          'This conversation is assigned to another agent.',
          HttpStatus.FORBIDDEN,
        );
      }
      if (user.role === UserRole.AGENT) {
        const membership = await transaction.pageAgent.findUnique({
          where: {
            pageId_agentId: {
              pageId: conversation.pageId,
              agentId: user.id,
            },
          },
          select: { isEnabled: true },
        });
        if (!membership?.isEnabled) {
          throw new ApplicationException(
            'AGENT_NOT_ASSIGNED_TO_PAGE',
            'You no longer have access to this Page.',
            HttpStatus.FORBIDDEN,
          );
        }
      }

      const latestVisibleMessage = await transaction.message.findFirst({
        where: {
          conversationId,
          ...(conversation.page.cutoffAt
            ? { sentAt: { gte: conversation.page.cutoffAt } }
            : {}),
        },
        orderBy: [{ sentAt: 'desc' }, { id: 'desc' }],
        select: { id: true, sentAt: true },
      });
      const marker = await transaction.conversationReadMarker.upsert({
        where: {
          conversationId_userId: { conversationId, userId: user.id },
        },
        create: {
          conversationId,
          userId: user.id,
          lastReadMessageId: latestVisibleMessage?.id ?? null,
          lastReadMessageAt: latestVisibleMessage?.sentAt ?? null,
        },
        update: {
          lastReadMessageId: latestVisibleMessage?.id ?? null,
          lastReadMessageAt: latestVisibleMessage?.sentAt ?? null,
        },
      });
      return {
        conversationId,
        lastReadMessageId: marker.lastReadMessageId,
        lastReadMessageAt: marker.lastReadMessageAt,
      };
    });
    return result;
  }

  private assertAgent(user: AuthenticatedUser): void {
    if (user.role !== UserRole.AGENT) {
      throw new ApplicationException(
        'FORBIDDEN',
        'The assigned-Page inbox is available to agents only.',
        HttpStatus.FORBIDDEN,
      );
    }
  }
}

function conversationNotFound() {
  return new ApplicationException(
    'CONVERSATION_NOT_FOUND',
    'Conversation not found.',
    HttpStatus.NOT_FOUND,
  );
}
