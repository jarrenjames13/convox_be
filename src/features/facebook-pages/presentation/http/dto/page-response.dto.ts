import { ApiProperty } from '@nestjs/swagger';
import { PresenceStatus } from '@prisma/client';

export class FacebookPageSummaryResponseDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({
    description: 'Facebook Page identifier; never an access token.',
  })
  metaPageId!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty({ type: String, nullable: true })
  category!: string | null;

  @ApiProperty()
  isActive!: boolean;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt!: Date;
}

export class PageAgentUserResponseDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'email', nullable: true })
  email!: string | null;

  @ApiProperty({ nullable: true })
  fullName!: string | null;

  @ApiProperty()
  isActive!: boolean;
}

export class PageAgentProfileResponseDto {
  @ApiProperty({ enum: PresenceStatus, enumName: 'PresenceStatus' })
  presenceStatus!: PresenceStatus;

  @ApiProperty()
  acceptingConversations!: boolean;

  @ApiProperty({ minimum: 1, maximum: 500 })
  maxActiveConversations!: number;

  @ApiProperty({ type: PageAgentUserResponseDto })
  user!: PageAgentUserResponseDto;
}

export class PageAgentMembershipResponseDto {
  @ApiProperty({ format: 'uuid' })
  pageId!: string;

  @ApiProperty({ format: 'uuid' })
  agentId!: string;

  @ApiProperty()
  isEnabled!: boolean;

  @ApiProperty({ type: Number, minimum: 1, maximum: 500, nullable: true })
  maxActiveConversations!: number | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt!: Date;

  @ApiProperty({ type: PageAgentProfileResponseDto })
  agent!: PageAgentProfileResponseDto;
}

export class PageAgentMembershipResultDto {
  @ApiProperty({ format: 'uuid' })
  pageId!: string;

  @ApiProperty({ format: 'uuid' })
  agentId!: string;

  @ApiProperty()
  isEnabled!: boolean;
}

export class PageAgentRemovalResultDto {
  @ApiProperty({ format: 'uuid' })
  pageId!: string;

  @ApiProperty({ format: 'uuid' })
  agentId!: string;

  @ApiProperty({ enum: [true] })
  removed!: true;
}
