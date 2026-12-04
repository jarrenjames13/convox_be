import { ConfigService } from '@nestjs/config';
import { publicSignInUrl } from '../../../../core/config/public-app-url';
import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiProperty,
  ApiPropertyOptional,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import {
  IsBoolean,
  Matches,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { CurrentUser } from '../../../../core/security/current-user.decorator';
import type { AuthenticatedUser } from '../../../../core/security/current-user.decorator';
import { JwtAuthGuard } from '../../../../core/security/jwt-auth.guard';
import {
  Permission,
  RequirePermissions,
} from '../../../../core/security/permissions';
import { PermissionsGuard } from '../../../../core/security/permissions.guard';
import { UsersService } from '../../application/users.service';

export class CreateAdminDto {
  @ApiProperty({ minLength: 2, maxLength: 64 })
  @IsString()
  @MinLength(2)
  @MaxLength(64)
  @Matches(/^[a-zA-Z0-9._-]+$/)
  username!: string;
}

class AdminCreatedUserDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() username!: string;
  @ApiProperty({ nullable: true }) email!: string | null;
  @ApiProperty({ nullable: true }) firstName!: string | null;
  @ApiProperty({ nullable: true }) lastName!: string | null;
  @ApiProperty({ nullable: true }) fullName!: string | null;
  @ApiProperty({ nullable: true }) preferredName!: string | null;
  @ApiProperty({ enum: ['ADMIN'] }) role!: 'ADMIN';
  @ApiProperty() isActive!: boolean;
  @ApiProperty() mustChangePassword!: boolean;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  lastLoginAt!: Date | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  lastActivityAt!: Date | null;
}

class CreatedAdminCredentialsDto {
  @ApiProperty() username!: string;
  @ApiProperty() temporaryPassword!: string;
  @ApiProperty({ type: String, format: 'uri', nullable: true })
  signInUrl!: string | null;
}

class CreateAdminResponseDto {
  @ApiProperty({ type: AdminCreatedUserDto }) user!: AdminCreatedUserDto;
  @ApiProperty({ type: CreatedAdminCredentialsDto })
  credentials!: CreatedAdminCredentialsDto;
}
export class UpdateAdminDto {
  @ApiPropertyOptional({ maxLength: 160 })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(160)
  firstName?: string;

  @ApiPropertyOptional({ maxLength: 160 })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(160)
  lastName?: string;

  /** Legacy compatibility: new clients should send firstName and lastName. */
  @ApiPropertyOptional({ deprecated: true, maxLength: 160 })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(160)
  fullName?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isActive?: boolean;
}

@ApiTags('users')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequirePermissions(Permission.UsersManage)
@Controller('v1/users/admins')
export class UsersController {
  constructor(
    private readonly users: UsersService,
    private readonly config: ConfigService,
  ) {}
  @Get()
  @ApiResponse({ status: 200, type: AdminCreatedUserDto, isArray: true })
  list() {
    return this.users.listAdmins();
  }
  @Post()
  @Header('Cache-Control', 'no-store')
  @ApiResponse({ status: 201, type: CreateAdminResponseDto })
  async create(
    @Body() dto: CreateAdminDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    const result = await this.users.createAdmin({ ...dto, actorId: actor.id });
    return {
      ...result,
      credentials: {
        ...result.credentials,
        signInUrl: publicSignInUrl(this.config.get<string>('PUBLIC_APP_URL')),
      },
    };
  }
  @Patch(':id')
  @ApiResponse({ status: 200, type: AdminCreatedUserDto })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAdminDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.users.updateAdmin({ id, ...dto, actorId: actor.id });
  }
}
