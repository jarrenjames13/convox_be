import { CONVERSATION_OUTCOMES } from '../conversations/domain/status-transition';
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
  'channel',
  'mode',
  'platform',
  'previousStatus',
  'previousVerdict',
  'agentVerdict',
  'ruleVerdict',
  'nextStatus',
  'result',
  'status',
  'verificationMethod',
  'verificationState',
]);
const SAFE_REASON_CODES = new Set([
  'REPLY_TIMEOUT',
  'REOPEN_AGENT_INELIGIBLE',
  'REOPEN_RETENTION_EXPIRED',
  'MEMBERSHIP_REMOVED',
  'ACCOUNT_DISABLED',
  'NO_ELIGIBLE_AGENT',
  'MANUAL',
]);
const SAFE_METADATA_BOOLEAN_FIELDS = new Set([
  'externalAccessVerified',
  'isActive',
  'isEnabled',
]);
const SAFE_METADATA_NUMBER_FIELDS = new Set([
  'attempt',
  'buildNumber',
  'count',
  'minimumSupportedBuild',
  'previousMinimumSupportedBuild',
  'sizeBytes',
]);

@Injectable()
export class AuditViewerService {
  constructor(private readonly prisma: PrismaService) {}

  async replyClassification() {
    const rows = await this.prisma.$queryRaw<
      Array<{
        code: string;
        reviewed: number;
        automaticPredictions: number;
        truePositives: number;
        automatedLabels: number;
        overrides: number;
        overrideActions: number;
      }>
    >`
      WITH latest AS (
        SELECT DISTINCT ON (resource_id) metadata
        FROM audit_logs
        WHERE action = 'message.external_reply_classified' AND resource_id IS NOT NULL
        ORDER BY resource_id, created_at DESC, id DESC
      ), labeled AS (
        SELECT metadata FROM latest WHERE metadata->>'agentVerdict' IN ('human', 'automated')
      ), override_actions AS (
        SELECT action_reason.code, COUNT(*)::int AS count
        FROM audit_logs a
        CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(a.metadata->'classificationReasons', '[]'::jsonb)) AS action_reason(code)
        WHERE a.action = 'message.external_reply_classified'
          AND a.metadata->>'ruleVerdict' = 'automated' AND a.metadata->>'agentVerdict' = 'human'
          AND a.metadata->>'previousVerdict' = 'automated'
        GROUP BY action_reason.code
      )
      SELECT reason.code, COUNT(*)::int AS reviewed,
        COUNT(*) FILTER (WHERE metadata->>'ruleVerdict' = 'automated')::int AS "automaticPredictions",
        COUNT(*) FILTER (WHERE metadata->>'ruleVerdict' = 'automated' AND metadata->>'agentVerdict' = 'automated')::int AS "truePositives",
        (SELECT COUNT(*)::int FROM labeled WHERE metadata->>'agentVerdict' = 'automated') AS "automatedLabels",
        COUNT(*) FILTER (WHERE metadata->>'ruleVerdict' = 'automated' AND metadata->>'agentVerdict' = 'human')::int AS overrides,
        COALESCE((SELECT count FROM override_actions WHERE code = reason.code), 0) AS "overrideActions"
      FROM labeled
      CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(metadata->'classificationReasons', '[]'::jsonb)) AS reason(code)
      GROUP BY reason.code
      ORDER BY reason.code
    `;
    return {
      items: rows.map((row) => {
        const overrideRate = row.automaticPredictions
          ? row.overrides / row.automaticPredictions
          : null;
        return {
          code: row.code,
          reviewed: row.reviewed,
          overrides: row.overrideActions,
          precision: row.automaticPredictions
            ? row.truePositives / row.automaticPredictions
            : null,
          recall: row.automatedLabels
            ? row.truePositives / row.automatedLabels
            : null,
          flagged: overrideRate !== null && overrideRate > 0.05,
        };
      }),
    };
  }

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
    if (
      key === 'outcome' &&
      CONVERSATION_OUTCOMES.some((outcome) => outcome === entry)
    ) {
      result.outcome = String(entry);
      continue;
    }
    if (key === 'reason') {
      if (
        isSafeAuditReason(entry) ||
        (typeof entry === 'string' && SAFE_REASON_CODES.has(entry))
      ) {
        result.reason = String(entry).replace(/\s+/g, ' ').trim().slice(0, 500);
      }
      continue;
    }
    if (SAFE_METADATA_BOOLEAN_FIELDS.has(key)) {
      if (typeof entry === 'boolean') result[key] = entry;
      continue;
    }
    if (SAFE_METADATA_NUMBER_FIELDS.has(key)) {
      if (
        typeof entry === 'number' &&
        Number.isSafeInteger(entry) &&
        entry >= 0 &&
        entry <= 2_147_483_647
      ) {
        result[key] = entry;
      }
      continue;
    }
    if (key === 'version') {
      if (typeof entry === 'string' && /^[A-Za-z0-9.+_-]{1,64}$/.test(entry)) {
        result.version = entry;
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

function isSafeAuditReason(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 500 &&
    /^[A-Za-z0-9 .,'()_:-]{5,500}$/.test(value.trim()) &&
    !/(?:token|password|secret|api[_-]?key)\s*[:=]/i.test(value) &&
    !/\b[a-zA-Z0-9]{32,}\b/.test(value)
  );
}

function asSafeUuid(value: unknown): string | null {
  return typeof value === 'string' && UUID_PATTERN.test(value) ? value : null;
}
