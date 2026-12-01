import { BadRequestException } from '@nestjs/common';
import type { PrismaService } from '../../core/database/prisma.service';
import { AuditViewerService } from './audit-viewer.service';
import { AuditLogListQueryDto } from './audit-viewer.dto';

const cursorId = '00000000-0000-4000-8000-000000000001';
const firstId = '00000000-0000-4000-8000-000000000002';
const secondId = '00000000-0000-4000-8000-000000000003';
const actorId = '00000000-0000-4000-8000-000000000004';
const resourceId = '00000000-0000-4000-8000-000000000005';
const agentId = '00000000-0000-4000-8000-000000000006';

describe('AuditViewerService', () => {
  it('uses a stable newest-first cursor and returns only approved metadata fields', async () => {
    const cursorDate = new Date('2026-11-30T10:00:00.000Z');
    const firstDate = new Date('2026-11-30T09:00:00.000Z');
    const secondDate = new Date('2026-11-30T08:00:00.000Z');
    const findUnique = jest.fn().mockResolvedValue({
      id: cursorId,
      createdAt: cursorDate,
    });
    const findMany = jest.fn().mockResolvedValue([
      auditRecord(firstId, firstDate, {
        toAgentId: agentId,
        reason: 'MANUAL',
        password: 'do-not-show',
        accessToken: 'do-not-show-either',
        messageBody: 'private customer text',
        email: 'private@example.test',
      }),
      auditRecord(secondId, secondDate, {
        agentId,
        selectedPageIds: [resourceId],
      }),
      auditRecord('00000000-0000-4000-8000-000000000007', secondDate, null),
    ]);
    const service = makeService({ findUnique, findMany });

    const result = await service.list({
      limit: 2,
      cursor: cursorId,
      action: 'conversation.manually_assigned',
      resourceType: 'conversation',
    });

    expect(findUnique).toHaveBeenCalledWith({
      where: { id: cursorId },
      select: { id: true, createdAt: true },
    });
    expect(findMany).toHaveBeenCalledWith({
      where: {
        action: 'conversation.manually_assigned',
        resourceType: 'conversation',
        OR: [
          { createdAt: { lt: cursorDate } },
          { createdAt: cursorDate, id: { lt: cursorId } },
        ],
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 3,
      select: {
        id: true,
        actorUserId: true,
        action: true,
        resourceType: true,
        resourceId: true,
        metadata: true,
        createdAt: true,
      },
    });
    expect(result.items).toHaveLength(2);
    expect(result.nextCursor).toBe(secondId);
    expect(result.items[0]).toMatchObject({
      actorUserId: actorId,
      resourceId,
      metadata: { toAgentId: agentId, reason: 'MANUAL' },
    });
    expect(result.items[0].metadata).not.toHaveProperty('password');
    expect(result.items[0].metadata).not.toHaveProperty('accessToken');
    expect(result.items[0].metadata).not.toHaveProperty('messageBody');
    expect(result.items[0].metadata).not.toHaveProperty('email');
    expect(result.items[1].metadata).toEqual({
      agentId,
      selectedPageIds: [resourceId],
    });
  });

  it('rejects a cursor that no longer exists', async () => {
    const findUnique = jest.fn().mockResolvedValue(null);
    const findMany = jest.fn();
    const service = makeService({ findUnique, findMany });

    await expect(
      service.list({ cursor: cursorId } as AuditLogListQueryDto),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('caps page size and redacts invalid identifiers and free-form reasons', async () => {
    const findUnique = jest.fn();
    let requestedTake: number | undefined;
    const findMany = jest.fn((input: { take: number }) => {
      requestedTake = input.take;
      return Promise.resolve([
        {
          ...auditRecord(firstId, new Date('2026-11-30T09:00:00.000Z'), {
            agentId: 'not-a-uuid',
            reason: 'Please send this private message: hello@example.test',
            result: 'unassigned',
          }),
          actorUserId: 'not-a-uuid',
          resourceId: 'secret-reset-token',
        },
      ]);
    });
    const service = makeService({ findUnique, findMany });

    const result = await service.list({ limit: 500 });

    expect(requestedTake).toBe(101);
    expect(result.items[0].actorUserId).toBeNull();
    expect(result.items[0].resourceId).toBeNull();
    expect(result.items[0].metadata).toEqual({ result: 'unassigned' });
  });

  it('exposes approved mobile release audit actions while redacting external URLs', async () => {
    const findUnique = jest.fn();
    const findMany = jest.fn().mockResolvedValue([
      {
        ...auditRecord(firstId, new Date('2026-11-30T09:00:00.000Z'), {
          platform: 'android',
          channel: 'production',
          minimumSupportedBuild: 42,
          reason: 'Critical security patch is ready.',
          downloadUrl: 'https://private.example.test/app.apk',
          externalAccessVerified: true,
        }),
        action: 'mobile_update_policy.changed',
        resourceType: 'mobile_update_policy',
      },
    ]);
    const service = makeService({ findUnique, findMany });

    const result = await service.list({
      limit: 50,
      action: 'mobile_update_policy.changed',
      resourceType: 'mobile_update_policy',
    });

    expect(result.items[0]).toMatchObject({
      action: 'mobile_update_policy.changed',
      resourceType: 'mobile_update_policy',
      metadata: {
        platform: 'android',
        channel: 'production',
        minimumSupportedBuild: 42,
        reason: 'Critical security patch is ready.',
        externalAccessVerified: true,
      },
    });
    expect(result.items[0].metadata).not.toHaveProperty('downloadUrl');
  });
});

function makeService(input: { findUnique: jest.Mock; findMany: jest.Mock }) {
  const prisma = {
    auditLog: {
      findUnique: input.findUnique,
      findMany: input.findMany,
    },
  } as unknown as PrismaService;
  return new AuditViewerService(prisma);
}

function auditRecord(
  id: string,
  createdAt: Date,
  metadata: Record<string, unknown> | null,
) {
  return {
    id,
    actorUserId: actorId,
    action: 'conversation.manually_assigned',
    resourceType: 'conversation',
    resourceId,
    metadata,
    createdAt,
  };
}
