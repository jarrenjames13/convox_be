import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEmail,
  IsOptional,
  IsString,
  MaxLength,
  Matches,
  MinLength,
} from 'class-validator';

export class OnboardingDto {
  @ApiPropertyOptional({ example: 'Alex', maxLength: 160 })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(160)
  @Matches(/\S/)
  firstName?: string;

  @ApiPropertyOptional({ example: 'Agent', maxLength: 160 })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(160)
  @Matches(/\S/)
  lastName?: string;

  /** Legacy compatibility: new clients should send firstName and lastName. */
  @ApiPropertyOptional({
    example: 'Alex Agent',
    maxLength: 160,
    deprecated: true,
  })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(160)
  @Matches(/\S/)
  fullName?: string;

  @ApiPropertyOptional({ example: 'Alex', maxLength: 160 })
  @IsOptional()
  @IsString()
  @MaxLength(160)
  preferredName?: string;

  @ApiProperty({ format: 'email', example: 'agent@example.com' })
  @IsEmail()
  @MaxLength(320)
  email!: string;

  @ApiProperty({ writeOnly: true, minLength: 1, maxLength: 128 })
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  currentPassword!: string;

  @ApiProperty({ writeOnly: true, minLength: 10, maxLength: 128 })
  @IsString()
  @MinLength(10)
  @MaxLength(128)
  newPassword!: string;

  @ApiProperty({ writeOnly: true, minLength: 10, maxLength: 128 })
  @IsString()
  @MinLength(10)
  @MaxLength(128)
  confirmPassword!: string;
}
