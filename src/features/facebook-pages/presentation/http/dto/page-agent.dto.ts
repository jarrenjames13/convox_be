import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';

export class AssignPageAgentDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  agentId!: string;

  @ApiPropertyOptional({
    type: Number,
    minimum: 1,
    maximum: 500,
    nullable: true,
    description: 'Additional Page workload cap. Null removes the Page cap.',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(500)
  maxActiveConversations?: number | null;
}
