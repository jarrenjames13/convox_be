import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PresenceStatus } from '@prisma/client';
import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class CreateAgentDto {
  @ApiProperty({ example: 'jane.agent', minLength: 2, maxLength: 64 })
  @IsString()
  @MinLength(2)
  @MaxLength(64)
  @Matches(/^[a-zA-Z0-9._-]+$/)
  username!: string;

  @ApiPropertyOptional({ type: Number, default: 10, minimum: 1, maximum: 500 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(500)
  maxActiveConversations = 10;
}

export class UpdateAgentDto {
  @ApiPropertyOptional({ maxLength: 160 })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(160)
  firstName?: string;

  @ApiPropertyOptional({ maxLength: 160 })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(160)
  lastName?: string;

  /** Legacy compatibility: new clients should send firstName and lastName. */
  @ApiPropertyOptional({ deprecated: true, maxLength: 160 })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(160)
  fullName?: string;

  @ApiPropertyOptional({ type: Number, minimum: 1, maximum: 500 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(500)
  maxActiveConversations?: number;
}

export class SetAgentStatusDto {
  @ApiProperty()
  @IsBoolean()
  isActive!: boolean;
}

export class SetPresenceDto {
  @ApiProperty({ enum: PresenceStatus })
  @IsEnum(PresenceStatus)
  presenceStatus!: PresenceStatus;

  @ApiProperty()
  @IsBoolean()
  acceptingConversations!: boolean;
}
