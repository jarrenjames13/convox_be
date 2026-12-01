import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class AuditLogItemResponseDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  actorUserId!: string | null;

  @ApiProperty({ example: 'conversation.manually_assigned' })
  action!: string;

  @ApiProperty({ example: 'conversation' })
  resourceType!: string;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  resourceId!: string | null;

  @ApiPropertyOptional({
    type: 'object',
    nullable: true,
    additionalProperties: true,
  })
  metadata!: Record<string, string | number | boolean | string[]> | null;

  @ApiProperty({ format: 'date-time' })
  createdAt!: Date;
}

export class AuditLogListResponseDto {
  @ApiProperty({ type: [AuditLogItemResponseDto] })
  items!: AuditLogItemResponseDto[];

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  nextCursor!: string | null;
}
