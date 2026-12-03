import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';

export const AUDIT_ACTION_FILTERS = [
  'admin.created',
  'agent.created',
  'agent.updated',
  'agent.enabled',
  'agent.disabled',
  'super_admin.bootstrapped',
  'user.session_started',
  'user.session_ended',
  'password_recovery.requested',
  'password_recovery.completed',
  'facebook.identity.linked',
  'facebook.identity.unlinked',
  'page.created',
  'page.updated',
  'page.connection_checked',
  'page.activated',
  'page.deactivated',
  'page.agent_assigned',
  'page.agent_removed',
  'page.history_sync_requested',
  'page.history_sync_replayed',
  'page.quick_reply.created',
  'page.quick_reply.updated',
  'page.quick_reply.disabled',
  'conversation.assignment_revoked',
  'conversation.manually_assigned',
  'conversation.resolved',
  'conversation.closed',
  'conversation.reopened',
  'message.send_attempt_succeeded',
  'message.send_attempt_failed',
  'message.send_attempt_unknown',
  'message.sent',
  'message.send_failed',
  'message.send_unknown',
  'message.external_human_reply_confirmed',
  'message.external_reply_classified',
  'mobile_release.draft_created',
  'mobile_release.verification_rejected',
  'mobile_release.verified_manually',
  'mobile_release.published',
  'mobile_release.download_opened',
  'mobile_update_policy.changed',
  'webhook.receipt_replayed',
] as const;

export const AUDIT_RESOURCE_TYPE_FILTERS = [
  'admin',
  'agent',
  'user',
  'facebook_identity',
  'facebook_page',
  'page_quick_reply',
  'conversation',
  'message',
  'message_send_attempt',
  'password_recovery',
  'webhook_event_receipt',
  'mobile_release',
  'mobile_update_policy',
] as const;

export class AuditLogListQueryDto {
  @ApiPropertyOptional({ default: 50, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 50;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  cursor?: string;

  @ApiPropertyOptional({ enum: AUDIT_ACTION_FILTERS })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsIn(AUDIT_ACTION_FILTERS)
  action?: (typeof AUDIT_ACTION_FILTERS)[number];

  @ApiPropertyOptional({ enum: AUDIT_RESOURCE_TYPE_FILTERS })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsIn(AUDIT_RESOURCE_TYPE_FILTERS)
  resourceType?: (typeof AUDIT_RESOURCE_TYPE_FILTERS)[number];
}
