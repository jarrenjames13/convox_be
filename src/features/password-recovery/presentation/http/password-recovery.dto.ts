import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';

export class RequestPasswordRecoveryDto {
  @ApiProperty({ example: 'agent@example.com', maxLength: 320 })
  @IsString()
  @MinLength(1)
  @MaxLength(320)
  identifier!: string;
}

export class ResetPasswordDto {
  @ApiProperty({ writeOnly: true, minLength: 32, maxLength: 128 })
  @IsString()
  @MinLength(32)
  @MaxLength(128)
  token!: string;

  @ApiProperty({ writeOnly: true, minLength: 10, maxLength: 128 })
  @IsString()
  @MinLength(10)
  @MaxLength(128)
  newPassword!: string;

  @ApiProperty({ writeOnly: true, minLength: 10, maxLength: 128 })
  @IsString()
  @MinLength(10)
  @MaxLength(128)
  confirmNewPassword!: string;
}

export class PasswordRecoveryAcceptedResponseDto {
  @ApiProperty()
  message!: string;
}
