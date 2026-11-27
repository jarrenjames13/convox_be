import { ApiProperty } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';

export class AuthIdentityResponseDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'email', example: 'agent@example.com' })
  email!: string;

  @ApiProperty({ example: 'Alex Agent' })
  fullName!: string;

  @ApiProperty({ enum: UserRole, enumName: 'UserRole' })
  role!: UserRole;

  @ApiProperty()
  isActive!: boolean;
}

export class AuthTokenResponseDto {
  @ApiProperty({ description: 'Short-lived JWT access token.' })
  accessToken!: string;

  @ApiProperty({ description: 'Opaque rotating refresh token.' })
  refreshToken!: string;

  @ApiProperty({ enum: ['Bearer'] })
  tokenType!: 'Bearer';

  @ApiProperty({ minimum: 1, example: 900 })
  expiresIn!: number;

  @ApiProperty({ type: AuthIdentityResponseDto })
  user!: AuthIdentityResponseDto;
}

export class AuthMeResponseDto {
  @ApiProperty({ type: AuthIdentityResponseDto })
  user!: AuthIdentityResponseDto;
}
