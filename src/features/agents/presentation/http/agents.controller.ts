import { ConfigService } from '@nestjs/config';
import { publicSignInUrl } from '../../../../core/config/public-app-url';
import {
  Body,
  Controller,
  Get,
  Header,
  Param,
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
import { CurrentUser } from '../../../../core/security/current-user.decorator';
import type { AuthenticatedUser } from '../../../../core/security/current-user.decorator';
import { JwtAuthGuard } from '../../../../core/security/jwt-auth.guard';
import { ApiErrorResponseDto } from '../../../../core/common/api-response.dto';
import {
  Permission,
  RequirePermissions,
} from '../../../../core/security/permissions';
import { PermissionsGuard } from '../../../../core/security/permissions.guard';
import { AgentsService } from '../../application/agents.service';
import {
  CreateAgentDto,
  SetAgentStatusDto,
  SetPresenceDto,
  UpdateAgentDto,
} from './dto/agents.dto';
import {
  AgentSummaryResponseDto,
  CreateAgentResponseDto,
} from './dto/agent-response.dto';

@ApiTags('agents')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('v1/agents')
export class AgentsController {
  constructor(
    private readonly agents: AgentsService,
    private readonly config: ConfigService,
  ) {}

  @Get()
  @UseGuards(PermissionsGuard)
  @RequirePermissions(Permission.AgentsRead)
  @ApiOperation({ summary: 'List agents' })
  @ApiResponse({ status: 200, type: AgentSummaryResponseDto, isArray: true })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, type: ApiErrorResponseDto })
  list() {
    return this.agents.list();
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  @UseGuards(PermissionsGuard)
  @RequirePermissions(Permission.AgentsManage)
  @ApiOperation({ summary: 'Create an agent account' })
  @ApiResponse({ status: 201, type: CreateAgentResponseDto })
  @ApiResponse({ status: 400, type: ApiErrorResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, type: ApiErrorResponseDto })
  @ApiResponse({ status: 409, type: ApiErrorResponseDto })
  async create(
    @Body() dto: CreateAgentDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ) {
    const result = await this.agents.create({
      ...dto,
      actorUserId: actor.id,
      ipAddress: request.ip,
      userAgent: request.headers['user-agent'],
    });
    return {
      ...result,
      credentials: {
        ...result.credentials,
        signInUrl: publicSignInUrl(this.config.get<string>('PUBLIC_APP_URL')),
      },
    };
  }

  @Get('me/presence')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Read the current agent presence and availability' })
  @ApiResponse({ status: 200, type: AgentSummaryResponseDto })
  getMyPresence(@CurrentUser() user: AuthenticatedUser) {
    return this.agents.get(user.id);
  }

  @Patch('me/presence')
  @ApiOperation({
    summary: 'Update the current agent presence and availability',
  })
  @ApiResponse({ status: 200, type: AgentSummaryResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 404, type: ApiErrorResponseDto })
  setMyPresence(
    @Body() dto: SetPresenceDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.agents.setPresence({ id: user.id, ...dto });
  }

  @Get(':id')
  @UseGuards(PermissionsGuard)
  @RequirePermissions(Permission.AgentsRead)
  @ApiResponse({ status: 200, type: AgentSummaryResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, type: ApiErrorResponseDto })
  @ApiResponse({ status: 404, type: ApiErrorResponseDto })
  get(@Param('id') id: string) {
    return this.agents.get(id);
  }

  @Patch(':id')
  @UseGuards(PermissionsGuard)
  @RequirePermissions(Permission.AgentsManage)
  @ApiResponse({ status: 200, type: AgentSummaryResponseDto })
  @ApiResponse({ status: 400, type: ApiErrorResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, type: ApiErrorResponseDto })
  @ApiResponse({ status: 404, type: ApiErrorResponseDto })
  update(
    @Param('id') id: string,
    @Body() dto: UpdateAgentDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ) {
    return this.agents.update({
      ...dto,
      id,
      actorUserId: actor.id,
      ipAddress: request.ip,
      userAgent: request.headers['user-agent'],
    });
  }

  @Patch(':id/status')
  @UseGuards(PermissionsGuard)
  @RequirePermissions(Permission.AgentsManage)
  @ApiResponse({ status: 200, type: AgentSummaryResponseDto })
  @ApiResponse({ status: 400, type: ApiErrorResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, type: ApiErrorResponseDto })
  @ApiResponse({ status: 404, type: ApiErrorResponseDto })
  setStatus(
    @Param('id') id: string,
    @Body() dto: SetAgentStatusDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ) {
    return this.agents.setActive({
      ...dto,
      id,
      actorUserId: actor.id,
      ipAddress: request.ip,
      userAgent: request.headers['user-agent'],
    });
  }
}
