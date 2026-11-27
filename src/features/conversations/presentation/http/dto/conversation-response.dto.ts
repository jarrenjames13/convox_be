import { ApiProperty } from '@nestjs/swagger';
import {
  AssignmentType,
  ConversationStatus,
  MessageDirection,
  MessageSenderType,
  MessageType,
  UserRole,
} from '@prisma/client';

export class ConversationContactResponseDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String, nullable: true })
  displayName!: string | null;

  @ApiProperty({ type: String, nullable: true, format: 'uri' })
  profilePictureUrl!: string | null;
}

export class ConversationPageResponseDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  name!: string;
}

export class ConversationAgentResponseDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ nullable: true })
  fullName!: string | null;

  @ApiProperty({ enum: UserRole, enumName: 'UserRole' })
  role!: UserRole;
}

export class ConversationMessagePreviewResponseDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ enum: MessageDirection, enumName: 'MessageDirection' })
  direction!: MessageDirection;

  @ApiProperty({ enum: MessageType, enumName: 'MessageType' })
  messageType!: MessageType;

  @ApiProperty({ type: String, nullable: true })
  content!: string | null;

  @ApiProperty({ type: String, format: 'date-time' })
  sentAt!: Date;
}

export class ConversationBaseResponseDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  pageId!: string;

  @ApiProperty({ format: 'uuid' })
  contactId!: string;

  @ApiProperty({ type: String, nullable: true })
  metaConversationId!: string | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  assignedAgentId!: string | null;

  @ApiProperty({ enum: ConversationStatus, enumName: 'ConversationStatus' })
  status!: ConversationStatus;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  assignedAt!: Date | null;

  @ApiProperty({ type: String, format: 'date-time' })
  openedAt!: Date;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  firstResponseAt!: Date | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  lastMessageAt!: Date | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  resolvedAt!: Date | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  closedAt!: Date | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt!: Date;

  @ApiProperty({ type: ConversationContactResponseDto })
  contact!: ConversationContactResponseDto;

  @ApiProperty({ type: ConversationPageResponseDto })
  page!: ConversationPageResponseDto;

  @ApiProperty({ type: ConversationAgentResponseDto, nullable: true })
  assignedAgent!: ConversationAgentResponseDto | null;
}

export class ConversationSummaryResponseDto extends ConversationBaseResponseDto {
  @ApiProperty({ type: ConversationMessagePreviewResponseDto, isArray: true })
  messages!: ConversationMessagePreviewResponseDto[];
}

export class ConversationAssignmentAgentResponseDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ nullable: true })
  fullName!: string | null;
}

export class ConversationAssignmentResponseDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  conversationId!: string;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  fromAgentId!: string | null;

  @ApiProperty({ format: 'uuid' })
  toAgentId!: string;

  @ApiProperty({ enum: AssignmentType, enumName: 'AssignmentType' })
  assignmentType!: AssignmentType;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  assignedByUserId!: string | null;

  @ApiProperty({ type: String, nullable: true })
  reason!: string | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;

  @ApiProperty({ type: ConversationAssignmentAgentResponseDto, nullable: true })
  fromAgent!: ConversationAssignmentAgentResponseDto | null;

  @ApiProperty({ type: ConversationAssignmentAgentResponseDto })
  toAgent!: ConversationAssignmentAgentResponseDto;

  @ApiProperty({ type: ConversationAssignmentAgentResponseDto, nullable: true })
  assignedBy!: ConversationAssignmentAgentResponseDto | null;
}

export class ConversationDetailResponseDto extends ConversationBaseResponseDto {
  @ApiProperty({ type: ConversationAssignmentResponseDto, isArray: true })
  assignments!: ConversationAssignmentResponseDto[];
}

export class ConversationListResponseDto {
  @ApiProperty({ type: ConversationSummaryResponseDto, isArray: true })
  items!: ConversationSummaryResponseDto[];

  @ApiProperty({ minimum: 0 })
  total!: number;

  @ApiProperty({ minimum: 1 })
  page!: number;

  @ApiProperty({ minimum: 1, maximum: 100 })
  limit!: number;
}

export class ConversationMessageResponseDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  conversationId!: string;

  @ApiProperty({ enum: MessageDirection, enumName: 'MessageDirection' })
  direction!: MessageDirection;

  @ApiProperty({ enum: MessageSenderType, enumName: 'MessageSenderType' })
  senderType!: MessageSenderType;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  senderId!: string | null;

  @ApiProperty({ enum: MessageType, enumName: 'MessageType' })
  messageType!: MessageType;

  @ApiProperty({ type: String, nullable: true })
  content!: string | null;

  @ApiProperty({ type: 'object', nullable: true, additionalProperties: true })
  metadata!: Record<string, unknown> | null;

  @ApiProperty({ type: String, format: 'date-time' })
  sentAt!: Date;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  deliveredAt!: Date | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  readAt!: Date | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;
}

export class ConversationMessageListResponseDto {
  @ApiProperty({ type: ConversationMessageResponseDto, isArray: true })
  items!: ConversationMessageResponseDto[];

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  nextCursor!: string | null;
}

export class SendConversationMessageResponseDto {
  @ApiProperty({ type: ConversationMessageResponseDto })
  message!: ConversationMessageResponseDto;
}

export class AssignmentOutcomeResponseDto {
  @ApiProperty({ enum: ['assigned', 'unchanged'] })
  status!: 'assigned' | 'unchanged';

  @ApiProperty({ format: 'uuid' })
  conversationId!: string;

  @ApiProperty({ type: String, format: 'uuid' })
  pageId!: string;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  fromAgentId!: string | null;

  @ApiProperty({ type: String, format: 'uuid' })
  toAgentId!: string;

  @ApiProperty({
    enum: AssignmentType,
    enumName: 'AssignmentType',
    required: false,
  })
  assignmentType?: AssignmentType;
}
