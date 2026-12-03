import { CONVERSATION_OUTCOMES } from '../../../domain/status-transition';
import type { ConversationOutcome } from '../../../domain/status-transition';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ConversationStatus } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

export class ListConversationsQueryDto {
  @ApiPropertyOptional({ enum: ConversationStatus })
  @IsOptional()
  @IsEnum(ConversationStatus)
  status?: ConversationStatus;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  assignedAgentId?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  pageId?: string;

  @ApiPropertyOptional({
    type: String,
    format: 'uuid',
    isArray: true,
    description: 'Repeat the query parameter to filter by multiple Pages.',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    Array.isArray(value)
      ? value
      : typeof value === 'string'
        ? value.split(',').filter(Boolean)
        : value,
  )
  @IsArray()
  @ArrayMaxSize(100)
  @IsUUID(undefined, { each: true })
  pageIds?: string[];

  @ApiPropertyOptional({ type: Boolean })
  @IsOptional()
  @Transform(
    ({ value }: { value: unknown }) => value === true || value === 'true',
  )
  @IsBoolean()
  unreadOnly?: boolean;

  @ApiPropertyOptional({ type: Boolean })
  @IsOptional()
  @Transform(
    ({ value }: { value: unknown }) => value === true || value === 'true',
  )
  @IsBoolean()
  needsReplyOnly?: boolean;

  @ApiPropertyOptional({ type: Boolean })
  @IsOptional()
  @Transform(
    ({ value }: { value: unknown }) => value === true || value === 'true',
  )
  @IsBoolean()
  unverifiedPageRepliesOnly?: boolean;

  @ApiPropertyOptional({ type: Boolean })
  @IsOptional()
  @Transform(
    ({ value }: { value: unknown }) => value === true || value === 'true',
  )
  @IsBoolean()
  overdueOnly?: boolean;

  @ApiPropertyOptional({ maxLength: 200 })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;

  @ApiPropertyOptional({ default: 1, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page = 1;

  @ApiPropertyOptional({ default: 50, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 50;
}

export class ListMessagesQueryDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Message id used as the exclusive older-than cursor.',
  })
  @IsOptional()
  @IsUUID()
  before?: string;

  @ApiPropertyOptional({ default: 50, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 50;
}

export class SendMessageDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  requestId!: string;

  @ApiPropertyOptional({
    description:
      'Explicit confirmation for a manual, non-promotional Human Agent support reply outside the standard window.',
  })
  @IsOptional()
  @IsBoolean()
  humanAgentConfirmed?: boolean;

  @ApiProperty({ example: 'Hello, how can I help you?', maxLength: 2000 })
  @Transform((params: { value: unknown }) =>
    typeof params.value === 'string' ? params.value.trim() : params.value,
  )
  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  text!: string;
}

export class SendMediaMessageDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  requestId!: string;

  @ApiPropertyOptional({
    description:
      'Explicit confirmation for a manual, non-promotional Human Agent support reply outside the standard window.',
  })
  @IsOptional()
  @Transform(
    ({ value }: { value: unknown }) => value === true || value === 'true',
  )
  @IsBoolean()
  humanAgentConfirmed?: boolean;

  @ApiPropertyOptional({ maxLength: 2000 })
  @IsOptional()
  @Transform((params: { value: unknown }) =>
    typeof params.value === 'string' ? params.value.trim() : params.value,
  )
  @IsString()
  @MaxLength(2000)
  text?: string;
}

export class AssignConversationDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  agentId!: string;

  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class ChangeConversationStatusDto {
  @ApiProperty({ enum: ConversationStatus })
  @IsEnum(ConversationStatus)
  status!: ConversationStatus;

  @ApiPropertyOptional({ enum: CONVERSATION_OUTCOMES })
  @IsOptional()
  @IsIn(CONVERSATION_OUTCOMES)
  outcome?: ConversationOutcome;
}

export class ExternalReplyDecisionDto {
  @ApiPropertyOptional({ enum: ['human', 'automated', 'undo'] })
  @IsOptional()
  @IsIn(['human', 'automated', 'undo'])
  decision?: 'human' | 'automated' | 'undo';

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  bulk?: boolean;
}

class BulkReplyTargetDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  conversationId!: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  messageId!: string;
}

export class BulkReplyDecisionDto {
  @ApiProperty({ enum: ['human', 'automated', 'undo'] })
  @IsIn(['human', 'automated', 'undo'])
  decision!: 'human' | 'automated' | 'undo';

  @ApiProperty({ type: BulkReplyTargetDto, isArray: true, maxItems: 25 })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(25)
  @ValidateNested({ each: true })
  @Type(() => BulkReplyTargetDto)
  targets!: BulkReplyTargetDto[];
}
