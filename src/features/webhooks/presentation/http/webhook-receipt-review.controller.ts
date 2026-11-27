import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { ApiErrorResponseDto } from '../../../../core/common/api-response.dto';
import type { Request } from 'express';
import { CurrentUser } from '../../../../core/security/current-user.decorator';
import type { AuthenticatedUser } from '../../../../core/security/current-user.decorator';
import { JwtAuthGuard } from '../../../../core/security/jwt-auth.guard';
import {
  Permission,
  RequirePermissions,
} from '../../../../core/security/permissions';
import { PermissionsGuard } from '../../../../core/security/permissions.guard';
import { WebhookReceiptReviewService } from '../../application/webhook-receipt-review.service';
import {
  WebhookReceiptFailureResponseDto,
  WebhookReceiptReplayResponseDto,
} from './webhook-receipt-review.dto';

@ApiTags('pages')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequirePermissions(Permission.PagesConfigure)
@Controller('v1/pages/:pageId/webhook-failures')
export class WebhookReceiptReviewController {
  constructor(private readonly review: WebhookReceiptReviewService) {}

  @Get()
  @ApiOkResponse({ type: WebhookReceiptFailureResponseDto, isArray: true })
  @ApiForbiddenResponse({ type: ApiErrorResponseDto })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  @ApiOperation({
    summary: 'List failed webhook events without message content',
  })
  list(@Param('pageId') pageId: string) {
    return this.review.listFailed(pageId);
  }

  @Post(':receiptId/replay')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiAcceptedResponse({ type: WebhookReceiptReplayResponseDto })
  @ApiForbiddenResponse({ type: ApiErrorResponseDto })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  @ApiOperation({ summary: 'Replay a failed webhook event' })
  replay(
    @Param('pageId') pageId: string,
    @Param('receiptId') receiptId: string,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ) {
    return this.review.replay({
      pageId,
      receiptId,
      actor,
      ipAddress: request.ip,
      userAgent: request.headers['user-agent'],
    });
  }
}
