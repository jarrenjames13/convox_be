import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PageConnectionStatus } from '@prisma/client';
import {
  IsBoolean,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

export class CreateFacebookPageDto {
  @ApiProperty({ maxLength: 128 })
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  metaPageId!: string;

  @ApiProperty({ maxLength: 200 })
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name!: string;

  @ApiPropertyOptional({ maxLength: 160, nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(160)
  category?: string | null;

  @ApiPropertyOptional({
    default: false,
    description:
      'Enable only after the Meta app has Human Agent permission; allows qualifying manual support replies between 24 hours and seven days.',
  })
  @IsOptional()
  @IsBoolean()
  humanAgentEnabled?: boolean;

  @ApiProperty({
    format: 'date',
    example: '2026-01-01',
    description:
      'Inclusive local date in the selected Page time zone; cannot be in the future.',
  })
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  conversationStartDate!: string;

  @ApiPropertyOptional({ maxLength: 64, default: 'Asia/Manila' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  timeZone?: string;

  @ApiProperty({ writeOnly: true, minLength: 1 })
  @IsString()
  @MinLength(1)
  @MaxLength(4096)
  accessToken!: string;
}

export class UpdateFacebookPageDto {
  @ApiPropertyOptional({ maxLength: 200 })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name?: string;

  @ApiPropertyOptional({ maxLength: 160, nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(160)
  category?: string | null;

  @ApiPropertyOptional({
    description:
      'Enable only after the Meta app has Human Agent permission; allows qualifying manual support replies between 24 hours and seven days.',
  })
  @IsOptional()
  @IsBoolean()
  humanAgentEnabled?: boolean;

  @ApiPropertyOptional({
    format: 'date',
    example: '2026-01-01',
    description:
      'Inclusive local date in the selected Page time zone; cannot be in the future.',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  conversationStartDate?: string;

  @ApiPropertyOptional({ maxLength: 64 })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  timeZone?: string;

  @ApiPropertyOptional({ writeOnly: true, minLength: 1 })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(4096)
  accessToken?: string;

  @ApiPropertyOptional({
    description:
      'Required when moving the cutoff earlier; records that missing history must be backfilled.',
  })
  @IsOptional()
  @IsBoolean()
  confirmBackfill?: boolean;
}

export class SetFacebookPageActiveDto {
  @ApiProperty()
  @IsBoolean()
  isActive!: boolean;
}

export class PageConfigurationResponseDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  metaPageId!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty({ type: String, nullable: true })
  category!: string | null;

  @ApiProperty()
  isActive!: boolean;

  @ApiProperty()
  humanAgentEnabled!: boolean;

  @ApiProperty({ type: String, format: 'date', nullable: true })
  conversationStartDate!: string | null;

  @ApiProperty()
  timeZone!: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  cutoffAt!: Date | null;

  @ApiProperty()
  hasCredentials!: boolean;

  @ApiProperty({ enum: PageConnectionStatus, enumName: 'PageConnectionStatus' })
  connectionStatus!: PageConnectionStatus;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  lastConnectionCheckAt!: Date | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  lastSyncAt!: Date | null;

  @ApiProperty()
  backfillPending!: boolean;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt!: Date;
}

export class PageConnectionCheckResponseDto {
  @ApiProperty({ type: PageConfigurationResponseDto })
  page!: PageConfigurationResponseDto;

  @ApiProperty()
  verified!: boolean;

  @ApiProperty()
  message!: string;
}
