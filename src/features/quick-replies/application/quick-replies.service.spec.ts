import { UserRole } from '@prisma/client';
import type { PrismaService } from '../../../core/database/prisma.service';
import type { AuthenticatedUser } from '../../../core/security/current-user.decorator';
import { QuickRepliesService } from './quick-replies.service';

const pageId = '00000000-0000-4000-8000-000000000001';
const replyId = '00000000-0000-4000-8000-000000000002';
const agentId = '00000000-0000-4000-8000-000000000003';
const adminId = '00000000-0000-4000-8000-000000000004';
const createdAt = new Date('2026-12-01T00:00:00.000Z');

describe('QuickRepliesService', () => {
  it('returns enabled replies only to an agent with current Page membership', async () => {
    const harness = makeHarness({
      page: { id: pageId, isActive: true },
      membership: { isEnabled: true },
    });
    harness.mocks.pageQuickReplyFindMany.mockResolvedValue([
      { ...reply(), pageId: 'other-page' },
    ]);
    const service = new QuickRepliesService(harness.prisma);

    const result = await service.list(pageId, user(UserRole.AGENT, agentId));

    expect(result.items).toEqual([reply()]);
    expect(harness.mocks.pageAgentFindUnique).toHaveBeenCalledWith({
      where: { pageId_agentId: { pageId, agentId } },
      select: { isEnabled: true },
    });
    expect(harness.mocks.pageQuickReplyFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { isEnabled: true } }),
    );
  });

  it('hides Page existence from an agent after membership is revoked', async () => {
    const harness = makeHarness({
      page: { id: pageId, isActive: true },
      membership: { isEnabled: false },
    });
    const service = new QuickRepliesService(harness.prisma);

    await expect(
      service.list(pageId, user(UserRole.AGENT, agentId)),
    ).rejects.toMatchObject({ code: 'FACEBOOK_PAGE_NOT_FOUND' });
    expect(harness.mocks.pageQuickReplyFindMany).not.toHaveBeenCalled();
  });

  it('requires authorized active Page context for an agent to use replies in the inbox', async () => {
    const harness = makeHarness({
      page: { id: pageId, isActive: false },
      membership: { isEnabled: true },
    });
    const service = new QuickRepliesService(harness.prisma);
    const actor = user(UserRole.AGENT, agentId);

    await expect(service.list(pageId, actor)).rejects.toMatchObject({
      code: 'FACEBOOK_PAGE_NOT_FOUND',
    });
    expect(harness.mocks.pageQuickReplyFindMany).not.toHaveBeenCalled();
  });

  it.each([UserRole.ADMIN, UserRole.SUPER_ADMIN, UserRole.AGENT])(
    'lets %s inspect enabled and disabled replies',
    async (role) => {
      const disabled = { ...reply(), isEnabled: false };
      const harness = makeHarness({
        page: { id: pageId, isActive: false },
      });
      harness.mocks.pageQuickReplyFindMany.mockResolvedValue([
        reply(),
        disabled,
      ]);
      const service = new QuickRepliesService(harness.prisma);

      const result = await service.list(undefined, user(role, adminId));

      expect(result.items).toEqual([reply(), disabled]);
      expect(harness.mocks.pageQuickReplyFindMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: {} }),
      );
    },
  );

  it('creates a shared reply without a Page and audits the resource state', async () => {
    const harness = makeHarness({ page: { id: pageId, isActive: true } });
    const created = { ...reply(), pageId: null };
    harness.transaction.pageQuickReply.create.mockResolvedValue(created);
    const service = new QuickRepliesService(harness.prisma);

    const result = await service.create(
      undefined,
      { title: 'Greeting', content: 'Hello there' },
      user(UserRole.ADMIN, adminId),
      { ipAddress: '127.0.0.1', userAgent: 'Synthetic test' },
    );

    expect(result).toEqual(created);
    expect(harness.transaction.pageQuickReply.create).toHaveBeenCalledWith({
      data: {
        pageId: null,
        title: 'Greeting',
        content: 'Hello there',
        createdByUserId: adminId,
        updatedByUserId: adminId,
      },
    });
    expect(harness.transaction.auditLog.create).toHaveBeenCalledWith({
      data: {
        actorUserId: adminId,
        action: 'page.quick_reply.created',
        resourceType: 'page_quick_reply',
        resourceId: replyId,
        metadata: { pageId: null, isEnabled: true },
        ipAddress: '127.0.0.1',
        userAgent: 'Synthetic test',
      },
    });
  });

  it('updates and disables a workspace reply', async () => {
    const harness = makeHarness({ page: { id: pageId, isActive: true } });
    harness.transaction.pageQuickReply.findUnique.mockResolvedValue(reply());
    harness.transaction.pageQuickReply.update.mockResolvedValue({
      ...reply(),
      isEnabled: false,
    });
    const service = new QuickRepliesService(harness.prisma);

    const updated = await service.update(
      pageId,
      replyId,
      { title: 'Updated greeting' },
      user(UserRole.ADMIN, adminId),
      {},
    );
    expect(updated.title).toBe('Welcome');
    expect(harness.transaction.pageQuickReply.update).toHaveBeenNthCalledWith(
      1,
      {
        where: { id: replyId },
        data: { title: 'Updated greeting', updatedByUserId: adminId },
      },
    );

    harness.transaction.pageQuickReply.findUnique.mockResolvedValue(reply());
    const disabled = await service.disable(
      pageId,
      replyId,
      user(UserRole.ADMIN, adminId),
      {},
    );
    expect(disabled.isEnabled).toBe(false);
    expect(harness.transaction.pageQuickReply.update).toHaveBeenNthCalledWith(
      2,
      {
        where: { id: replyId },
        data: { isEnabled: false, updatedByUserId: adminId },
      },
    );
  });

  it('rejects an empty update and reports a missing reply', async () => {
    const harness = makeHarness({ page: { id: pageId, isActive: true } });
    harness.transaction.pageQuickReply.findUnique.mockResolvedValue(null);
    const service = new QuickRepliesService(harness.prisma);

    await expect(
      service.update(pageId, replyId, {}, user(UserRole.ADMIN, adminId), {}),
    ).rejects.toMatchObject({ code: 'QUICK_REPLY_UPDATE_EMPTY' });
    await expect(
      service.disable(pageId, replyId, user(UserRole.ADMIN, adminId), {}),
    ).rejects.toMatchObject({ code: 'QUICK_REPLY_NOT_FOUND' });
    expect(harness.transaction.pageQuickReply.update).not.toHaveBeenCalled();
  });
});

function makeHarness(input: {
  page: { id: string; isActive: boolean } | null;
  membership?: { isEnabled: boolean } | null;
}) {
  const transaction = {
    pageQuickReply: {
      create: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    auditLog: { create: jest.fn().mockResolvedValue(undefined) },
  };
  const pageAgentFindUnique = jest
    .fn()
    .mockResolvedValue(input.membership ?? null);
  const pageQuickReplyFindMany = jest.fn();
  const prisma = {
    facebookPage: {
      findUnique: jest.fn().mockResolvedValue(input.page),
    },
    pageAgent: {
      findUnique: pageAgentFindUnique,
    },
    pageQuickReply: {
      findMany: pageQuickReplyFindMany,
    },
    $transaction: jest.fn((callback: (client: typeof transaction) => unknown) =>
      Promise.resolve(callback(transaction)),
    ),
  };
  return {
    prisma: prisma as unknown as PrismaService,
    transaction,
    mocks: { pageAgentFindUnique, pageQuickReplyFindMany },
  };
}

function user(role: UserRole, id: string): AuthenticatedUser {
  return {
    id,
    username: 'synthetic-user',
    email: 'synthetic@example.test',
    firstName: 'Synthetic',
    lastName: 'User',
    fullName: 'Synthetic User',
    preferredName: null,
    role,
    isActive: true,
    mustChangePassword: false,
  };
}

function reply() {
  return {
    id: replyId,
    pageId,
    title: 'Welcome',
    content: 'Hello there',
    isEnabled: true,
    createdByUserId: adminId,
    updatedByUserId: adminId,
    createdAt,
    updatedAt: createdAt,
  };
}
