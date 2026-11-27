import { ApiProperty } from '@nestjs/swagger';
import { PresenceStatus, UserRole } from '@prisma/client';

export class AgentUserSummaryDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'email' })
  email!: string;

  @ApiProperty()
  fullName!: string;

  @ApiProperty({ enum: UserRole, enumName: 'UserRole' })
  role!: UserRole;

  @ApiProperty()
  isActive!: boolean;
}

export class AgentSummaryResponseDto {
  @ApiProperty({ format: 'uuid' })
  userId!: string;

  @ApiProperty({ enum: PresenceStatus, enumName: 'PresenceStatus' })
  presenceStatus!: PresenceStatus;

  @ApiProperty()
  acceptingConversations!: boolean;

  @ApiProperty({ minimum: 1, maximum: 500 })
  maxActiveConversations!: number;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  lastSeenAt!: Date | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt!: Date;

  @ApiProperty({ type: AgentUserSummaryDto })
  user!: AgentUserSummaryDto;
}
