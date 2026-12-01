import { BadRequestException, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../core/database/prisma.service';
import {
  AUDIT_ACTION_FILTERS,
  AUDIT_RESOURCE_TYPE_FILTERS,
  AuditLogListQueryDto,
} from './audit-viewer.dto';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ACTION_SET = new Set<string>(AUDIT_ACTION_FILTERS);
const RESOURCE_TYPE_SET = new Set<string>(AUDIT_RESOURCE_TYPE_FILTERS);
const SAFE_METADATA_UUID_FIELDS = new Set([
  'agentId',
  'fromAgentId',
  'toAgentId',
  'pageId',
  'conversationId',
  'userId',
  'attemptId',
]);
const SAFE_METADATA_STATUS_FIELDS = new Set([
  'assignmentType',
  'mode',
  'previousStatus',
  'nextStatus',
  'result',
  'status',
]);
const SAFE_REASON_CODES = new Set([
  'REPLY_TIMEOUT',
  'REOPEN_AGENT_INELIGIBLE',
  'MEMBERSHIP_REMOVED',
  'ACCOUNT_DISABLED',
  'NO_ELIGIBLE_AGENT',
  'MANUAL',
]);
const SAFE_METADATA_BOOLEAN_FIELDS = new Set(['isActive', 'isEnabled']);

@Injectable()
export class AuditViewerService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: AuditLogListQueryDto) {
    const limit = Math.min(100, Math.max(1, query.limit || 50));
    const where: Prisma.AuditLogWhereInput = {
      ...(query.action ? { action: query.action } : {}),
      ...(query.resourceType ? { resourceType: query.resourceType } : {}),
    };

    if (query.cursor) {
      const cursorRecord = await this.prisma.auditLog.findUnique({
        where: { id: query.cursor },
        select: { id: true, createdAt: true },
      });
      if (!cursorRecord) {
        throw new BadRequestException({
          code: 'AUDIT_CURSOR_NOT_FOUND',
          message: 'The audit cursor is no longer available.',
        });
      }
      where.OR = [
        { createdAt: { lt: cursorRecord.createdAt } },
        {
          createdAt: cursorRecord.createdAt,
          id: { lt: cursorRecord.id },
        },
      ];
    }

    const records = await this.prisma.auditLog.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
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
    const hasMore = records.length > limit;
    const items = records.slice(0, limit).map((record) => ({
      id: record.id,
      actorUserId: asSafeUuid(record.actorUserId),
      action: ACTION_SET.has(record.action) ? record.action : 'audit.event',
      resourceType: RESOURCE_TYPE_SET.has(record.resourceType)
        ? record.resourceType
        : 'record',
      resourceId: asSafeUuid(record.resourceId),
      metadata: projectSafeMetadata(record.metadata),
      createdAt: record.createdAt,
    }));

    return {
      items,
      nextCursor: hasMore ? (items.at(-1)?.id ?? null) : null,
    };
  }
}

export function projectSafeMetadata(
  value: Prisma.JsonValue | null,
): Record<string, string | number | boolean | string[]> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const result: Record<string, string | number | boolean | string[]> = {};

  for (const [key, entry] of Object.entries(input)) {
    if (SAFE_METADATA_UUID_FIELDS.has(key)) {
      const safeId = asSafeUuid(entry);
      if (safeId) result[key] = safeId;
      continue;
    }
    if (SAFE_METADATA_STATUS_FIELDS.has(key)) {
      if (
        typeof entry === 'string' &&
        /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(entry)
      ) {
        result[key] = entry;
      }
      continue;
    }
    if (key === 'reason') {
      if (typeof entry === 'string' && SAFE_REASON_CODES.has(entry)) {
        result.reason = entry;
      }
      continue;
    }
    if (SAFE_METADATA_BOOLEAN_FIELDS.has(key)) {
      if (typeof entry === 'boolean') result[key] = entry;
      continue;
    }
    if (key === 'count' || key === 'attempt') {
      if (
        typeof entry === 'number' &&
        Number.isSafeInteger(entry) &&
        entry >= 0
      ) {
        result[key] = entry;
      }
      continue;
    }
    if (key === 'selectedPageIds' && Array.isArray(entry)) {
      const ids = entry
        .map(asSafeUuid)
        .filter((item): item is string => Boolean(item));
      if (ids.length === entry.length && ids.length <= 100) {
        result[key] = ids;
      }
    }
  }

  return Object.keys(result).length ? result : null;
}

function asSafeUuid(value: unknown): string | null {
  return typeof value === 'string' && UUID_PATTERN.test(value) ? value : null;
}
