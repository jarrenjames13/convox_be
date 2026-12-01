import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { ApiErrorResponseDto } from '../../../../core/common/api-response.dto';
import { CurrentUser } from '../../../../core/security/current-user.decorator';
import type { AuthenticatedUser } from '../../../../core/security/current-user.decorator';
import { JwtAuthGuard } from '../../../../core/security/jwt-auth.guard';
import {
  Permission,
  RequirePermissions,
} from '../../../../core/security/permissions';
import { PermissionsGuard } from '../../../../core/security/permissions.guard';
import { QuickRepliesService } from '../../application/quick-replies.service';
import { CreateQuickReplyDto, UpdateQuickReplyDto } from './quick-replies.dto';
import {
  QuickReplyListResponseDto,
  QuickReplyResponseDto,
} from './quick-replies-response.dto';

@ApiTags('quick-replies')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('v1/pages/:pageId/quick-replies')
export class QuickRepliesController {
  constructor(private readonly quickReplies: QuickRepliesService) {}

  @Get()
  @ApiOperation({ summary: 'List quick replies for an authorized Page' })
  @ApiResponse({ status: 200, type: QuickReplyListResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 404, type: ApiErrorResponseDto })
  list(
    @Param('pageId', ParseUUIDPipe) pageId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.quickReplies.list(pageId, user);
  }

  @Post()
  @UseGuards(PermissionsGuard)
  @RequirePermissions(Permission.PagesManage)
  @ApiOperation({ summary: 'Create a Page-scoped quick reply' })
  @ApiResponse({ status: 201, type: QuickReplyResponseDto })
  @ApiResponse({ status: 400, type: ApiErrorResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, type: ApiErrorResponseDto })
  @ApiResponse({ status: 404, type: ApiErrorResponseDto })
  create(
    @Param('pageId', ParseUUIDPipe) pageId: string,
    @Body() dto: CreateQuickReplyDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ) {
    return this.quickReplies.create(pageId, dto, actor, requestInfo(request));
  }

  @Patch(':quickReplyId')
  @UseGuards(PermissionsGuard)
  @RequirePermissions(Permission.PagesManage)
  @ApiOperation({ summary: 'Update a Page-scoped quick reply' })
  @ApiResponse({ status: 200, type: QuickReplyResponseDto })
  @ApiResponse({ status: 400, type: ApiErrorResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, type: ApiErrorResponseDto })
  @ApiResponse({ status: 404, type: ApiErrorResponseDto })
  update(
    @Param('pageId', ParseUUIDPipe) pageId: string,
    @Param('quickReplyId', ParseUUIDPipe) quickReplyId: string,
    @Body() dto: UpdateQuickReplyDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ) {
    return this.quickReplies.update(
      pageId,
      quickReplyId,
      dto,
      actor,
      requestInfo(request),
    );
  }

  @Delete(':quickReplyId')
  @HttpCode(HttpStatus.OK)
  @UseGuards(PermissionsGuard)
  @RequirePermissions(Permission.PagesManage)
  @ApiOperation({ summary: 'Disable a Page-scoped quick reply' })
  @ApiResponse({ status: 200, type: QuickReplyResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, type: ApiErrorResponseDto })
  @ApiResponse({ status: 404, type: ApiErrorResponseDto })
  disable(
    @Param('pageId', ParseUUIDPipe) pageId: string,
    @Param('quickReplyId', ParseUUIDPipe) quickReplyId: string,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ) {
    return this.quickReplies.disable(
      pageId,
      quickReplyId,
      actor,
      requestInfo(request),
    );
  }
}

function requestInfo(request: Request) {
  return {
    ipAddress: request.ip,
    userAgent: request.headers['user-agent'],
  };
}
