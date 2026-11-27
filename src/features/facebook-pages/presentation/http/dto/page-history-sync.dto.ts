import { ApiProperty } from '@nestjs/swagger';
import { PageSyncMode, PageSyncStatus } from '@prisma/client';
import { IsEnum } from 'class-validator';

export class RequestPageHistorySyncDto {
  @ApiProperty({ enum: PageSyncMode, enumName: 'PageSyncMode' })
  @IsEnum(PageSyncMode)
  mode!: PageSyncMode;
}

export class PageHistorySyncRunResponseDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  pageId!: string;

  @ApiProperty({ enum: PageSyncMode, enumName: 'PageSyncMode' })
  mode!: PageSyncMode;

  @ApiProperty({ enum: PageSyncStatus, enumName: 'PageSyncStatus' })
  status!: PageSyncStatus;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  cutoffAtSnapshot!: Date | null;

  @ApiProperty()
  pagesScanned!: number;

  @ApiProperty()
  conversationsScanned!: number;

  @ApiProperty()
  conversationsImported!: number;

  @ApiProperty()
  messagesImported!: number;

  @ApiProperty()
  messagesSkipped!: number;

  @ApiProperty()
  hasMore!: boolean;

  @ApiProperty()
  attempts!: number;

  @ApiProperty({ type: String, nullable: true })
  lastErrorCode!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  startedAt!: Date | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  completedAt!: Date | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt!: Date;
}
