import { ApiProperty } from '@nestjs/swagger';

export class WebhookReceiptFailureResponseDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  metaMessageId!: string;

  @ApiProperty({ format: 'date-time' })
  eventTimestamp!: Date;

  @ApiProperty({ enum: ['FAILED'] })
  status!: 'FAILED';

  @ApiProperty()
  attempts!: number;

  @ApiProperty({ nullable: true })
  lastErrorCode!: string | null;

  @ApiProperty({ format: 'date-time' })
  receivedAt!: Date;
}

export class WebhookReceiptReplayResponseDto {
  @ApiProperty({ enum: ['accepted'] })
  status!: 'accepted';

  @ApiProperty()
  queued!: boolean;
}
