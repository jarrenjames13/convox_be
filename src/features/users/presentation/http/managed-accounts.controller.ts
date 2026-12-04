import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiProperty,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import {
  CurrentUser,
  type AuthenticatedUser,
} from '../../../../core/security/current-user.decorator';
import { Throttle } from '@nestjs/throttler';
import { CreateAdminDto } from './users.controller';
import { JwtAuthGuard } from '../../../../core/security/jwt-auth.guard';
import { ManagedAccountsService } from '../../application/managed-accounts.service';

class TemporaryCredentialsResponseDto {
  @ApiProperty() username!: string;
  @ApiProperty() temporaryPassword!: string;
}

class UsernameAvailabilityResponseDto {
  @ApiProperty() available!: boolean;
}

class AccountRemovalImpactDto {
  @ApiProperty({ minimum: 0 }) openConversations!: number;
}

@ApiTags('users')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('v1/users/managed')
export class ManagedAccountsController {
  constructor(private readonly accounts: ManagedAccountsService) {}

  @Post('username-availability')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @ApiResponse({ status: 200, type: UsernameAvailabilityResponseDto })
  usernameAvailability(
    @Body() dto: CreateAdminDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.accounts.usernameAvailability(dto.username, actor);
  }

  @Post(':id/temporary-credentials')
  @Header('Cache-Control', 'no-store')
  @ApiResponse({ status: 201, type: TemporaryCredentialsResponseDto })
  regenerate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.accounts.regenerate(id, actor);
  }

  @Get(':id/removal-impact')
  @Header('Cache-Control', 'no-store')
  @ApiResponse({ status: 200, type: AccountRemovalImpactDto })
  removalImpact(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.accounts.removalImpact(id, actor);
  }

  @Delete(':id')
  @HttpCode(204)
  @ApiResponse({ status: 204 })
  delete(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.accounts.delete(id, actor);
  }
}
