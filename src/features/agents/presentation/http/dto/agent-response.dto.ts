import { ApiProperty } from '@nestjs/swagger';
import { PresenceStatus, UserRole } from '@prisma/client';

export class AgentUserSummaryDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty() username!: string;

  @ApiProperty({ format: 'email', nullable: true })
  email!: string | null;

  @ApiProperty({ nullable: true })
  firstName!: string | null;

  @ApiProperty({ nullable: true })
  lastName!: string | null;

  @ApiProperty({ nullable: true })
  fullName!: string | null;

  @ApiProperty({ nullable: true })
  preferredName!: string | null;

  @ApiProperty({ enum: UserRole, enumName: 'UserRole' })
  role!: UserRole;

  @ApiProperty()
  isActive!: boolean;

  @ApiProperty()
  mustChangePassword!: boolean;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  lastLoginAt!: Date | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  lastActivityAt!: Date | null;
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

export class CreateAgentCredentialsDto {
  @ApiProperty() username!: string;
  @ApiProperty() temporaryPassword!: string;
  @ApiProperty({ type: String, format: 'uri', nullable: true })
  signInUrl!: string | null;
}

export class CreateAgentResponseDto {
  @ApiProperty({ type: AgentSummaryResponseDto })
  agent!: AgentSummaryResponseDto;
  @ApiProperty({ type: CreateAgentCredentialsDto })
  credentials!: CreateAgentCredentialsDto;
}
