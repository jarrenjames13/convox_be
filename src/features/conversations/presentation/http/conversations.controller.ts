import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { CurrentUser } from '../../../../core/security/current-user.decorator';
import type { AuthenticatedUser } from '../../../../core/security/current-user.decorator';
import { JwtAuthGuard } from '../../../../core/security/jwt-auth.guard';
import { ApiErrorResponseDto } from '../../../../core/common/api-response.dto';
import {
  Permission,
  RequirePermissions,
} from '../../../../core/security/permissions';
import { PermissionsGuard } from '../../../../core/security/permissions.guard';
import { ConversationsService } from '../../application/conversations.service';
import { ReplyAttemptService } from '../../../messages/application/reply-attempt.service';
import {
  MAX_MEDIA_ATTACHMENT_BYTES,
  type UploadedMediaFile,
} from '../../../messages/application/media-attachment';
import {
  AssignConversationDto,
  BulkReplyDecisionDto,
  ChangeConversationStatusDto,
  ExternalReplyDecisionDto,
  ListConversationsQueryDto,
  ListMessagesQueryDto,
  SendMessageDto,
  SendMediaMessageDto,
} from './dto/conversations.dto';
import {
  AssignmentOutcomeResponseDto,
  ConversationDetailResponseDto,
  ConversationListResponseDto,
  ConversationMessageListResponseDto,
  MessageSendAttemptEnvelopeResponseDto,
  ReplyEligibilityResponseDto,
  SendConversationMessageResponseDto,
} from './dto/conversation-response.dto';

@ApiTags('conversations')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('v1/conversations')
export class ConversationsController {
  constructor(
    private readonly conversations: ConversationsService,
    private readonly replyAttempts: ReplyAttemptService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'List conversations visible to the current user' })
  @ApiResponse({ status: 200, type: ConversationListResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  list(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListConversationsQueryDto,
  ) {
    return this.conversations.list(user, query);
  }

  @Post('reply-review/bulk')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Apply a reply-review decision to a batch of up to 25 messages',
  })
  bulkReplyReview(
    @Body() dto: BulkReplyDecisionDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.conversations.bulkReplyReview(dto.targets, dto.decision, actor);
  }

  @Post(':id/messages/:messageId/confirm-human-reply')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Confirm a human reply sent from Meta Business Suite',
  })
  @ApiResponse({ status: 200, type: ConversationDetailResponseDto })
  confirmHumanReply(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('messageId', ParseUUIDPipe) messageId: string,
    @Body() dto: ExternalReplyDecisionDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.conversations.confirmHumanReply(
      id,
      messageId,
      actor,
      dto?.decision,
      dto?.bulk,
    );
  }

  @Get(':id/messages')
  @ApiOperation({
    summary: 'List conversation messages using cursor pagination',
  })
  @ApiResponse({ status: 200, type: ConversationMessageListResponseDto })
  @ApiResponse({ status: 400, type: ApiErrorResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, type: ApiErrorResponseDto })
  @ApiResponse({ status: 404, type: ApiErrorResponseDto })
  messages(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListMessagesQueryDto,
  ) {
    return this.conversations.getMessages(id, user, query.before, query.limit);
  }

  @Post(':id/messages')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Queue an idempotent Messenger text reply' })
  @ApiResponse({ status: 202, type: SendConversationMessageResponseDto })
  @ApiResponse({ status: 400, type: ApiErrorResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, type: ApiErrorResponseDto })
  @ApiResponse({ status: 404, type: ApiErrorResponseDto })
  @ApiResponse({ status: 409, type: ApiErrorResponseDto })
  @ApiResponse({ status: 502, type: ApiErrorResponseDto })
  @ApiResponse({ status: 503, type: ApiErrorResponseDto })
  sendMessage(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SendMessageDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.replyAttempts.createAttempt({
      conversationId: id,
      text: dto.text,
      requestId: dto.requestId,
      humanAgentConfirmed: dto.humanAgentConfirmed,
      actor: user,
    });
  }

  @Post(':id/media')
  @HttpCode(HttpStatus.ACCEPTED)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: {
        fileSize: MAX_MEDIA_ATTACHMENT_BYTES,
        files: 1,
        fields: 3,
        parts: 4,
        fieldSize: 2048,
        headerPairs: 100,
      },
    }),
  )
  @ApiOperation({ summary: 'Queue an idempotent Messenger media reply' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['requestId', 'file'],
      properties: {
        requestId: { type: 'string', format: 'uuid' },
        text: { type: 'string', maxLength: 2000 },
        humanAgentConfirmed: { type: 'string', enum: ['true'] },
        file: { type: 'string', format: 'binary' },
      },
    },
  })
  @ApiResponse({ status: 202, type: SendConversationMessageResponseDto })
  @ApiResponse({ status: 400, type: ApiErrorResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, type: ApiErrorResponseDto })
  @ApiResponse({ status: 404, type: ApiErrorResponseDto })
  @ApiResponse({ status: 409, type: ApiErrorResponseDto })
  @ApiResponse({ status: 413, type: ApiErrorResponseDto })
  sendMediaMessage(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SendMediaMessageDto,
    @UploadedFile() file: UploadedMediaFile | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.replyAttempts.createMediaAttempt({
      conversationId: id,
      requestId: dto.requestId,
      text: dto.text ?? '',
      file,
      humanAgentConfirmed: dto.humanAgentConfirmed,
      actor: user,
    });
  }

  @Get(':id/reply-eligibility')
  @ApiOperation({ summary: 'Read server-derived Messenger reply eligibility' })
  @ApiResponse({ status: 200, type: ReplyEligibilityResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, type: ApiErrorResponseDto })
  @ApiResponse({ status: 404, type: ApiErrorResponseDto })
  replyEligibility(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.replyAttempts.replyEligibility(id, user);
  }

  @Get(':id/message-attempts/:requestId')
  @ApiOperation({ summary: 'Read an idempotent reply send attempt' })
  @ApiResponse({ status: 200, type: MessageSendAttemptEnvelopeResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, type: ApiErrorResponseDto })
  @ApiResponse({ status: 404, type: ApiErrorResponseDto })
  getMessageAttempt(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('requestId', ParseUUIDPipe) requestId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.replyAttempts.getAttempt(id, requestId, user);
  }

  @Post(':id/assign')
  @UseGuards(PermissionsGuard)
  @RequirePermissions(Permission.ConversationsAssign)
  @ApiOperation({ summary: 'Manually assign or reassign a conversation' })
  @ApiResponse({ status: 201, type: AssignmentOutcomeResponseDto })
  @ApiResponse({ status: 400, type: ApiErrorResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, type: ApiErrorResponseDto })
  @ApiResponse({ status: 404, type: ApiErrorResponseDto })
  @ApiResponse({ status: 409, type: ApiErrorResponseDto })
  assign(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AssignConversationDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ) {
    return this.conversations.assign({
      conversationId: id,
      agentId: dto.agentId,
      reason: dto.reason,
      actor,
      ipAddress: request.ip,
      userAgent: request.headers['user-agent'],
    });
  }

  @Patch(':id/status')
  @ApiOperation({ summary: 'Change conversation status' })
  @ApiResponse({ status: 200, type: ConversationDetailResponseDto })
  @ApiResponse({ status: 400, type: ApiErrorResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, type: ApiErrorResponseDto })
  @ApiResponse({ status: 404, type: ApiErrorResponseDto })
  @ApiResponse({ status: 409, type: ApiErrorResponseDto })
  changeStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ChangeConversationStatusDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ) {
    return this.conversations.changeStatus({
      conversationId: id,
      status: dto.status,
      outcome: dto.outcome,
      actor,
      ipAddress: request.ip,
      userAgent: request.headers['user-agent'],
    });
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a conversation and its assignment history' })
  @ApiResponse({ status: 200, type: ConversationDetailResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, type: ApiErrorResponseDto })
  @ApiResponse({ status: 404, type: ApiErrorResponseDto })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.conversations.get(id, user);
  }
}
