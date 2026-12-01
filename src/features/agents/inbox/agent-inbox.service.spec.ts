import { UserRole } from '@prisma/client';
import { PrismaService } from '../../../core/database/prisma.service';
import type { AuthenticatedUser } from '../../../core/security/current-user.decorator';
import { AgentInboxService } from './agent-inbox.service';

describe('AgentInboxService', () => {
  it('keeps an assigned Page when its unread count is zero', async () => {
    const queryRaw = jest
      .fn<
        Promise<Array<{ id: string; name: string; unread_count: number }>>,
        [TemplateStringsArray, ...unknown[]]
      >()
      .mockResolvedValue([
        { id: 'page-1', name: 'Convox Page', unread_count: 0 },
      ]);
    const prisma = {
      $queryRaw: queryRaw,
      agentInboxPreference: {
        findUnique: jest.fn().mockResolvedValue({
          selectedPageIds: ['page-1'],
        }),
      },
    } as unknown as PrismaService;
    const service = new AgentInboxService(prisma);
    const user = {
      id: 'agent-1',
      role: UserRole.AGENT,
    } as AuthenticatedUser;

    await expect(service.getPages(user)).resolves.toEqual({
      items: [{ id: 'page-1', name: 'Convox Page', unreadCount: 0 }],
      selectedPageIds: ['page-1'],
    });

    const sql = queryRaw.mock.calls[0]?.[0].join(' ');
    expect(sql).toContain('COUNT(DISTINCT c.id) FILTER');
    expect(sql).toContain('c.last_inbound_at > rm.last_read_message_at');
    expect(sql).not.toContain('AND (rm.last_read_message_at IS NULL');
  });
});
