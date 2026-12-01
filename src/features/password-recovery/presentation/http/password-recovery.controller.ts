import {
  Body,
  Controller,
  Header,
  HttpCode,
  HttpStatus,
  Post,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ApiErrorResponseDto } from '../../../../core/common/api-response.dto';
import { PasswordRecoveryService } from '../../application/password-recovery.service';
import {
  PasswordRecoveryAcceptedResponseDto,
  RequestPasswordRecoveryDto,
  ResetPasswordDto,
} from './password-recovery.dto';

@ApiTags('password recovery')
@Controller('v1/auth/password-recovery')
export class PasswordRecoveryController {
  constructor(private readonly recovery: PasswordRecoveryService) {}

  @Post()
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Request neutral password recovery instructions' })
  @ApiResponse({ status: 200, type: PasswordRecoveryAcceptedResponseDto })
  @ApiResponse({ status: 400, type: ApiErrorResponseDto })
  @ApiResponse({ status: 429, type: ApiErrorResponseDto })
  request(@Body() dto: RequestPasswordRecoveryDto) {
    return this.recovery.requestRecovery(dto.identifier);
  }

  @Post('reset')
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Consume a one-use password recovery link' })
  @ApiResponse({ status: 204, description: 'Password reset completed.' })
  @ApiResponse({ status: 400, type: ApiErrorResponseDto })
  @ApiResponse({ status: 429, type: ApiErrorResponseDto })
  reset(@Body() dto: ResetPasswordDto): Promise<void> {
    return this.recovery.resetPassword(dto);
  }
}
