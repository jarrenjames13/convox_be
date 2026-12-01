import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { ApiErrorResponseDto } from '../../../core/common/api-response.dto';
import { CurrentUser } from '../../../core/security/current-user.decorator';
import type { AuthenticatedUser } from '../../../core/security/current-user.decorator';
import { JwtAuthGuard } from '../../../core/security/jwt-auth.guard';
import { AgentInboxService } from './agent-inbox.service';
import {
  AgentInboxPagesResponseDto,
  ConversationReadMarkerResponseDto,
  UpdateAgentInboxPagesDto,
} from './agent-inbox.dto';

@ApiTags('agent-inbox')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('v1')
export class AgentInboxController {
  constructor(private readonly inbox: AgentInboxService) {}

  @Get('agents/me/inbox-pages')
  @ApiOperation({ summary: 'List assigned Pages and saved inbox selection' })
  @ApiResponse({ status: 200, type: AgentInboxPagesResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, type: ApiErrorResponseDto })
  getPages(@CurrentUser() user: AuthenticatedUser) {
    return this.inbox.getPages(user);
  }

  @Put('agents/me/inbox-pages')
  @ApiOperation({ summary: 'Save the current agent inbox Page selection' })
  @ApiResponse({ status: 200, type: AgentInboxPagesResponseDto })
  @ApiResponse({ status: 400, type: ApiErrorResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, type: ApiErrorResponseDto })
  updatePages(
    @Body() dto: UpdateAgentInboxPagesDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.inbox.updatePages(user, dto.selectedPageIds);
  }

  @Post('conversations/:id/read')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Mark the newest visible message as read' })
  @ApiResponse({ status: 200, type: ConversationReadMarkerResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, type: ApiErrorResponseDto })
  @ApiResponse({ status: 404, type: ApiErrorResponseDto })
  markRead(
    @Param('id', ParseUUIDPipe) conversationId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.inbox.markRead(conversationId, user);
  }
}
