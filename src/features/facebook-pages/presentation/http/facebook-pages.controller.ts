import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Patch,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiAcceptedResponse,
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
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
import { FacebookPagesService } from '../../application/facebook-pages.service';
import { PageHistorySyncService } from '../../application/page-history-sync.service';
import {
  PageHistorySyncRunResponseDto,
  RequestPageHistorySyncDto,
} from './dto/page-history-sync.dto';
import { AssignPageAgentDto } from './dto/page-agent.dto';
import {
  CreateFacebookPageDto,
  PageConfigurationResponseDto,
  PageConnectionCheckResponseDto,
  SetFacebookPageActiveDto,
  UpdateFacebookPageDto,
} from './dto/page-settings.dto';
import {
  FacebookPageSummaryResponseDto,
  PageAgentMembershipResponseDto,
  PageAgentMembershipResultDto,
  PageAgentRemovalResultDto,
} from './dto/page-response.dto';

@ApiTags('pages')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller('v1/pages')
export class FacebookPagesController {
  constructor(
    private readonly pages: FacebookPagesService,
    private readonly historySync: PageHistorySyncService,
  ) {}

  @Get()
  @RequirePermissions(Permission.PagesRead)
  @ApiOkResponse({ type: FacebookPageSummaryResponseDto, isArray: true })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  @ApiOperation({ summary: 'List configured Facebook Pages' })
  list(@CurrentUser() actor: AuthenticatedUser) {
    return this.pages.list(actor);
  }

  @Get('config')
  @RequirePermissions(Permission.PagesConfigure)
  @ApiOkResponse({ type: PageConfigurationResponseDto, isArray: true })
  @ApiForbiddenResponse({ type: ApiErrorResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  @ApiOperation({ summary: 'List Page configuration for Super Admin settings' })
  listConfiguration() {
    return this.pages.listConfiguration();
  }

  @Post()
  @RequirePermissions(Permission.PagesConfigure)
  @ApiCreatedResponse({ type: PageConfigurationResponseDto })
  @ApiBadRequestResponse({ type: ApiErrorResponseDto })
  @ApiForbiddenResponse({ type: ApiErrorResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  @ApiOperation({ summary: 'Configure a Facebook Page' })
  createConfiguration(
    @Body() dto: CreateFacebookPageDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ) {
    return this.pages.createConfiguration({
      ...dto,
      actorUserId: actor.id,
      ipAddress: request.ip,
      userAgent: request.headers['user-agent'],
    });
  }

  @Patch(':pageId')
  @RequirePermissions(Permission.PagesConfigure)
  @ApiOkResponse({ type: PageConfigurationResponseDto })
  @ApiBadRequestResponse({ type: ApiErrorResponseDto })
  @ApiForbiddenResponse({ type: ApiErrorResponseDto })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  @ApiOperation({ summary: 'Update Page settings or rotate its credential' })
  updateConfiguration(
    @Param('pageId') pageId: string,
    @Body() dto: UpdateFacebookPageDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ) {
    return this.pages.updateConfiguration({
      ...dto,
      pageId,
      actorUserId: actor.id,
      ipAddress: request.ip,
      userAgent: request.headers['user-agent'],
    });
  }

  @Post(':pageId/connection-check')
  @RequirePermissions(Permission.PagesConfigure)
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: PageConnectionCheckResponseDto })
  @ApiBadRequestResponse({ type: ApiErrorResponseDto })
  @ApiForbiddenResponse({ type: ApiErrorResponseDto })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  @ApiOperation({ summary: 'Validate Page token, permissions, and webhooks' })
  checkConnection(
    @Param('pageId') pageId: string,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ) {
    return this.pages.checkConnection({
      pageId,
      actorUserId: actor.id,
      ipAddress: request.ip,
      userAgent: request.headers['user-agent'],
    });
  }

  @Patch(':pageId/active')
  @RequirePermissions(Permission.PagesConfigure)
  @ApiOkResponse({ type: PageConfigurationResponseDto })
  @ApiBadRequestResponse({ type: ApiErrorResponseDto })
  @ApiForbiddenResponse({ type: ApiErrorResponseDto })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  @ApiOperation({ summary: 'Activate or deactivate a Facebook Page' })
  setActive(
    @Param('pageId') pageId: string,
    @Body() dto: SetFacebookPageActiveDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ) {
    return this.pages.setActive({
      ...dto,
      pageId,
      actorUserId: actor.id,
      ipAddress: request.ip,
      userAgent: request.headers['user-agent'],
    });
  }

  @Post(':pageId/sync')
  @RequirePermissions(Permission.PagesConfigure)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiAcceptedResponse({ type: PageHistorySyncRunResponseDto })
  @ApiBadRequestResponse({ type: ApiErrorResponseDto })
  @ApiConflictResponse({ type: ApiErrorResponseDto })
  @ApiForbiddenResponse({ type: ApiErrorResponseDto })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  @ApiOperation({ summary: 'Request a bounded Page history sync batch' })
  requestHistorySync(
    @Param('pageId') pageId: string,
    @Body() dto: RequestPageHistorySyncDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ) {
    return this.historySync.requestRun({
      pageId,
      mode: dto.mode,
      actorUserId: actor.id,
      ipAddress: request.ip,
      userAgent: request.headers['user-agent'],
    });
  }

  @Get(':pageId/sync-runs/:runId')
  @RequirePermissions(Permission.PagesConfigure)
  @ApiOkResponse({ type: PageHistorySyncRunResponseDto })
  @ApiForbiddenResponse({ type: ApiErrorResponseDto })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  @ApiOperation({ summary: 'Get sanitized Page history sync status' })
  getHistorySyncRun(
    @Param('pageId') pageId: string,
    @Param('runId') runId: string,
  ) {
    return this.historySync.getRun(pageId, runId);
  }

  @Get(':pageId/sync-runs')
  @RequirePermissions(Permission.PagesConfigure)
  @ApiOkResponse({ type: PageHistorySyncRunResponseDto, isArray: true })
  @ApiForbiddenResponse({ type: ApiErrorResponseDto })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  @ApiOperation({ summary: 'List the latest Page history sync runs' })
  listHistorySyncRuns(@Param('pageId') pageId: string) {
    return this.historySync.listRuns(pageId);
  }

  @Post(':pageId/sync-runs/:runId/replay')
  @RequirePermissions(Permission.PagesConfigure)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiAcceptedResponse({ type: PageHistorySyncRunResponseDto })
  @ApiConflictResponse({ type: ApiErrorResponseDto })
  @ApiForbiddenResponse({ type: ApiErrorResponseDto })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  @ApiOperation({ summary: 'Replay a failed Page history sync run' })
  replayHistorySyncRun(
    @Param('pageId') pageId: string,
    @Param('runId') runId: string,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ) {
    return this.historySync.replayFailedRun({
      pageId,
      runId,
      actorUserId: actor.id,
      ipAddress: request.ip,
      userAgent: request.headers['user-agent'],
    });
  }

  @Get(':pageId/agents')
  @RequirePermissions(Permission.PagesManage)
  @ApiOkResponse({ type: PageAgentMembershipResponseDto, isArray: true })
  @ApiForbiddenResponse({ type: ApiErrorResponseDto })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  @ApiOperation({ summary: 'List agents associated with a Facebook Page' })
  listAgents(@Param('pageId') pageId: string) {
    return this.pages.listAgents(pageId);
  }

  @Post(':pageId/agents')
  @RequirePermissions(Permission.PagesManage)
  @ApiCreatedResponse({ type: PageAgentMembershipResultDto })
  @ApiBadRequestResponse({ type: ApiErrorResponseDto })
  @ApiForbiddenResponse({ type: ApiErrorResponseDto })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  @ApiOperation({ summary: 'Associate an agent with a Facebook Page' })
  assignAgent(
    @Param('pageId') pageId: string,
    @Body() dto: AssignPageAgentDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ) {
    return this.pages.assignAgent({
      ...dto,
      pageId,
      actorUserId: actor.id,
      ipAddress: request.ip,
      userAgent: request.headers['user-agent'],
    });
  }

  @Delete(':pageId/agents/:agentId')
  @RequirePermissions(Permission.PagesManage)
  @ApiOkResponse({ type: PageAgentRemovalResultDto })
  @ApiForbiddenResponse({ type: ApiErrorResponseDto })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto })
  @ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Remove an agent from a Facebook Page' })
  removeAgent(
    @Param('pageId') pageId: string,
    @Param('agentId') agentId: string,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ) {
    return this.pages.removeAgent({
      pageId,
      agentId,
      actorUserId: actor.id,
      ipAddress: request.ip,
      userAgent: request.headers['user-agent'],
    });
  }
}
