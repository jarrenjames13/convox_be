import { ApiProperty } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayUnique, IsArray, IsUUID } from 'class-validator';

export class UpdateAgentInboxPagesDto {
  @ApiProperty({ type: String, format: 'uuid', isArray: true, maxItems: 100 })
  @IsArray()
  @ArrayMaxSize(100)
  @ArrayUnique()
  @IsUUID('4', { each: true })
  selectedPageIds!: string[];
}

export class AgentInboxPageResponseDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty({ minimum: 0 })
  unreadCount!: number;
}

export class AgentInboxPagesResponseDto {
  @ApiProperty({ type: AgentInboxPageResponseDto, isArray: true })
  items!: AgentInboxPageResponseDto[];

  @ApiProperty({ type: String, format: 'uuid', isArray: true })
  selectedPageIds!: string[];
}

export class ConversationReadMarkerResponseDto {
  @ApiProperty({ format: 'uuid' })
  conversationId!: string;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  lastReadMessageId!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  lastReadMessageAt!: Date | null;
}
