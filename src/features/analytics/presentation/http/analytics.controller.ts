import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../../core/security/jwt-auth.guard';
import {
  Permission,
  RequirePermissions,
} from '../../../../core/security/permissions';
import { PermissionsGuard } from '../../../../core/security/permissions.guard';
import { AnalyticsService } from '../../application/analytics.service';
import {
  AgentHandoffsQueryDto,
  AnalyticsQueryDto,
} from './analytics-query.dto';
import {
  AgentHandoffsResponseDto,
  DashboardOverviewResponseDto,
  PageTelemetryResponseDto,
} from './analytics-response.dto';
@ApiTags('analytics')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequirePermissions(Permission.AnalyticsView)
@Controller('v1/analytics')
export class AnalyticsController {
  constructor(private readonly analytics: AnalyticsService) {}
  @Get('overview')
  @ApiOperation({ summary: 'Read the date-filtered Dashboard aggregates' })
  @ApiOkResponse({ type: DashboardOverviewResponseDto })
  overview(@Query() query: AnalyticsQueryDto) {
    return this.analytics.overview(query);
  }

  @Get('pages')
  @ApiOperation({ summary: 'Read date-filtered per-Page telemetry' })
  @ApiOkResponse({ type: PageTelemetryResponseDto })
  pages(@Query() query: AnalyticsQueryDto) {
    return this.analytics.pages(query);
  }

  @Get('handoffs')
  @ApiOperation({ summary: 'Read automatic reply-timeout handoffs' })
  @ApiOkResponse({ type: AgentHandoffsResponseDto })
  handoffs(@Query() query: AgentHandoffsQueryDto) {
    return this.analytics.handoffs(query);
  }

  @Get('agents') agents() {
    return this.analytics.agents();
  }
}
