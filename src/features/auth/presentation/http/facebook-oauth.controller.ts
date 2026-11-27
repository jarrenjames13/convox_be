import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  Query,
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
import { randomBytes } from 'node:crypto';
import {
  AllowPendingOnboarding,
  CurrentUser,
} from '../../../../core/security/current-user.decorator';
import type { AuthenticatedUser } from '../../../../core/security/current-user.decorator';
import { JwtAuthGuard } from '../../../../core/security/jwt-auth.guard';
import { ApiErrorResponseDto } from '../../../../core/common/api-response.dto';
import { FacebookOAuthService } from '../../application/facebook-oauth.service';
import { AuthTokenResponseDto } from './dto/auth-response.dto';
import { FacebookSessionDto } from './dto/facebook-session.dto';

@ApiTags('auth')
@Controller('v1/auth/facebook')
export class FacebookOAuthController {
  constructor(private readonly facebookOAuth: FacebookOAuthService) {}

  @Post('login')
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Start Facebook sign-in for a linked account' })
  @ApiResponse({
    status: 200,
    schema: {
      example: {
        authorizationUrl: 'https://www.facebook.com/…',
        callbackOrigin: 'https://convox.example.com',
      },
    },
  })
  @ApiResponse({ status: 403, type: ApiErrorResponseDto })
  @ApiResponse({ status: 429, type: ApiErrorResponseDto })
  login(@Req() request: Request) {
    return this.facebookOAuth.startLogin(request.headers.origin);
  }

  @Post('link')
  @Header('Cache-Control', 'no-store')
  @UseGuards(JwtAuthGuard)
  @AllowPendingOnboarding()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Start Facebook linking for the current account' })
  @ApiResponse({
    status: 201,
    schema: {
      example: {
        authorizationUrl: 'https://www.facebook.com/…',
        callbackOrigin: 'https://convox.example.com',
      },
    },
  })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, type: ApiErrorResponseDto })
  @ApiResponse({ status: 429, type: ApiErrorResponseDto })
  link(@CurrentUser() user: AuthenticatedUser, @Req() request: Request) {
    return this.facebookOAuth.startLink(user.id, request.headers.origin);
  }

  @Get('callback')
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @Header('Cross-Origin-Opener-Policy', 'unsafe-none')
  @ApiOperation({ summary: 'Complete a Facebook sign-in or account link' })
  async callback(
    @Query('state') state: string | undefined,
    @Query('code') code: string | undefined,
    @Query('error') providerError: string | undefined,
    @Req() request: Request,
    @Res() response: Response,
  ): Promise<void> {
    let rendered: ReturnType<typeof renderFacebookCallbackPage>;
    try {
      const page = await this.facebookOAuth.callback({
        state,
        code,
        providerError,
        userAgent: request.headers['user-agent'],
        ipAddress: request.ip,
      });
      rendered = renderFacebookCallbackPage(page);
    } catch {
      rendered = renderFacebookCallbackPage({});
    }
    response.status(HttpStatus.OK).type('html');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cross-Origin-Opener-Policy', 'unsafe-none');
    response.setHeader(
      'Content-Security-Policy',
      rendered.contentSecurityPolicy,
    );
    response.send(rendered.html);
  }

  @Post('session')
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Redeem a one-time Facebook sign-in ticket' })
  @ApiResponse({ status: 200, type: AuthTokenResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  redeemSession(@Body() dto: FacebookSessionDto) {
    return this.facebookOAuth.redeemLoginTicket(dto.ticket);
  }

  @Get('status')
  @UseGuards(JwtAuthGuard)
  @AllowPendingOnboarding()
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Check whether Facebook is linked to the account' })
  @ApiResponse({ status: 200, schema: { example: { linked: true } } })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  status(@CurrentUser() user: AuthenticatedUser) {
    return this.facebookOAuth.linkedStatus(user.id);
  }

  @Delete('link')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Unlink Facebook sign-in from the current account' })
  @ApiResponse({ status: 204, description: 'Facebook identity unlinked.' })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  async unlink(@CurrentUser() user: AuthenticatedUser): Promise<void> {
    await this.facebookOAuth.unlink(user.id);
  }
}

export function renderFacebookCallbackPage(page: {
  origin?: string;
  message?: unknown;
}): { html: string; contentSecurityPolicy: string } {
  if (!page.origin || !page.message) {
    return {
      html: '<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Facebook sign-in</title></head><body><p>Facebook sign-in could not be completed. Close this window and try again.</p></body></html>',
      contentSecurityPolicy:
        "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    };
  }

  const nonce = randomBytes(18).toString('base64url');
  const originJson = safeInlineJson(page.origin);
  const messageJson = safeInlineJson(page.message);
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Facebook sign-in</title></head><body><p>Returning to Convox…</p><script nonce="${nonce}">const targetOrigin=${originJson};const message=${messageJson};if(window.opener&&!window.opener.closed){window.opener.postMessage(message,targetOrigin)}window.close();</script></body></html>`;
  return {
    html,
    contentSecurityPolicy: `default-src 'none'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  };
}

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}
