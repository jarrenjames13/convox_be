import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEmail,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

export class UpdateOwnProfileDto {
  @ApiProperty({ maxLength: 160 })
  @IsString()
  @MaxLength(160)
  @Matches(/\S/)
  firstName!: string;

  @ApiProperty({ maxLength: 160 })
  @IsString()
  @MaxLength(160)
  lastName!: string;

  @ApiProperty({ maxLength: 160 })
  @IsString()
  @MaxLength(160)
  preferredName!: string;

  @ApiProperty({ format: 'email', maxLength: 320 })
  @IsEmail()
  @MaxLength(320)
  email!: string;

  @ApiPropertyOptional({ writeOnly: true, maxLength: 128 })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  currentPassword?: string;
}

export class ChangeOwnPasswordDto {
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
