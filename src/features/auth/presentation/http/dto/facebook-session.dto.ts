import { ApiProperty } from '@nestjs/swagger';
import { IsString, Matches, MaxLength, MinLength } from 'class-validator';

export class FacebookSessionDto {
  @ApiProperty({ writeOnly: true, minLength: 40, maxLength: 64 })
  @IsString()
  @MinLength(40)
  @MaxLength(64)
  @Matches(/^[A-Za-z0-9_-]+$/)
  ticket!: string;
}
