import { ApiProperty } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';

export class AuthIdentityResponseDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'jane.agent' })
  username!: string;

  @ApiProperty({
    format: 'email',
    example: 'agent@example.com',
    nullable: true,
  })
  email!: string | null;

  @ApiProperty({ example: 'Alex', nullable: true })
  firstName!: string | null;

  @ApiProperty({ example: 'Agent', nullable: true })
  lastName!: string | null;

  /** Derived compatibility field. */
  @ApiProperty({ example: 'Alex Agent', nullable: true })
  fullName!: string | null;

  @ApiProperty({ example: 'Alex', nullable: true })
  preferredName!: string | null;

  @ApiProperty({ enum: UserRole, enumName: 'UserRole' })
  role!: UserRole;

  @ApiProperty()
  isActive!: boolean;

  @ApiProperty()
  mustChangePassword!: boolean;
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
