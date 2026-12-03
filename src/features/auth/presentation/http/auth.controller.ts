import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Patch,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { CurrentUser } from '../../../../core/security/current-user.decorator';
import { AllowPendingOnboarding } from '../../../../core/security/current-user.decorator';
import type { AuthenticatedUser } from '../../../../core/security/current-user.decorator';
import { JwtAuthGuard } from '../../../../core/security/jwt-auth.guard';
import { ApplicationException } from '../../../../core/common/application.exception';
import { LoginRateLimiter } from '../../infrastructure/login-rate-limiter';
import { ApiErrorResponseDto } from '../../../../core/common/api-response.dto';
import { AuthService } from '../../application/auth.service';
import type { RequestMetadata } from '../../application/auth.service';
import { LoginDto, RefreshTokenDto } from './dto/login.dto';
import {
  ChangeOwnPasswordDto,
  UpdateOwnProfileDto,
} from './dto/account-settings.dto';
import { OnboardingDto } from './dto/onboarding.dto';
import {
  AuthMeResponseDto,
  AuthTokenResponseDto,
} from './dto/auth-response.dto';

@ApiTags('auth')
@Controller('v1/auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly loginRateLimiter: LoginRateLimiter,
  ) {}

  @Post('login')
  @Header('Cache-Control', 'no-store')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Authenticate with username or email and password' })
  @ApiResponse({ status: 200, type: AuthTokenResponseDto })
  @ApiResponse({ status: 400, type: ApiErrorResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 429, type: ApiErrorResponseDto })
  async login(
    @Body() dto: LoginDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const identifier = dto.identifier ?? dto.email ?? '';
    const retryAfterSeconds = await this.loginRateLimiter.recordAttempt(
      identifier,
      request.ip ?? request.socket.remoteAddress ?? 'unknown',
    );
    if (retryAfterSeconds > 0) {
      response.setHeader('Retry-After', retryAfterSeconds);
      throw new ApplicationException(
        'LOGIN_LOCKED',
        'Too many sign-in attempts. Try again after the lockout ends.',
        HttpStatus.TOO_MANY_REQUESTS,
        { retryAfterSeconds },
      );
    }
    return this.auth.login(identifier, dto.password, this.metadata(request));
  }

  @Post('refresh')
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Rotate a refresh token and issue a new access token',
  })
  @ApiResponse({ status: 200, type: AuthTokenResponseDto })
  @ApiResponse({ status: 400, type: ApiErrorResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 429, type: ApiErrorResponseDto })
  refresh(@Body() dto: RefreshTokenDto, @Req() request: Request) {
    return this.auth.refresh(dto.refreshToken, this.metadata(request));
  }

  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Revoke the presented refresh-token family' })
  @ApiResponse({ status: 204, description: 'Refresh-token family revoked.' })
  @ApiResponse({ status: 400, type: ApiErrorResponseDto })
  async logout(@Body() dto: RefreshTokenDto): Promise<void> {
    await this.auth.logout(dto.refreshToken);
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  @AllowPendingOnboarding()
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Return the authenticated user profile' })
  @ApiResponse({ status: 200, type: AuthMeResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  me(@CurrentUser() user: AuthenticatedUser) {
    return { user };
  }

  @Patch('me')
  @Header('Cache-Control', 'no-store')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update your own Convox profile' })
  @ApiResponse({ status: 200, type: AuthMeResponseDto })
  async updateMe(
    @Body() dto: UpdateOwnProfileDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return { user: await this.auth.updateOwnProfile(user.id, dto) };
  }

  @Patch('me/password')
  @Header('Cache-Control', 'no-store')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Change your password and replace your sessions' })
  @ApiResponse({ status: 200, type: AuthTokenResponseDto })
  changePassword(
    @Body() dto: ChangeOwnPasswordDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() request: Request,
  ) {
    return this.auth.changeOwnPassword(user.id, dto, this.metadata(request));
  }

  @Patch('onboarding')
  @Header('Cache-Control', 'no-store')
  @UseGuards(JwtAuthGuard)
  @AllowPendingOnboarding()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Complete required first-login onboarding' })
  @ApiResponse({ status: 200, type: AuthTokenResponseDto })
  @ApiResponse({ status: 400, type: ApiErrorResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 409, type: ApiErrorResponseDto })
  completeOnboarding(
    @Body() dto: OnboardingDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() request: Request,
  ) {
    return this.auth.completeOnboarding(
      { ...dto, userId: user.id },
      this.metadata(request),
    );
  }

  private metadata(request: Request): RequestMetadata {
    return {
      userAgent: request.headers['user-agent'],
      ipAddress: request.ip,
    };
  }
}
