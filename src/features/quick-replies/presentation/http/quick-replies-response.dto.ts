import { ApiProperty } from '@nestjs/swagger';

export class QuickReplyResponseDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'Requested Page in the Inbox, or the original Page in the shared library when available.',
  })
  pageId!: string | null;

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
