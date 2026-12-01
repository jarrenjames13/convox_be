import { ApiProperty } from '@nestjs/swagger';

export class QuickReplyResponseDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  pageId!: string;

  @ApiProperty()
  title!: string;

  @ApiProperty()
  content!: string;

  @ApiProperty()
  isEnabled!: boolean;

  @ApiProperty({ format: 'date-time' })
  createdAt!: Date;

  @ApiProperty({ format: 'date-time' })
  updatedAt!: Date;
}

export class QuickReplyListResponseDto {
  @ApiProperty({ type: QuickReplyResponseDto, isArray: true })
  items!: QuickReplyResponseDto[];
}
