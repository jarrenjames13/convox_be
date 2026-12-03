import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../../core/security/jwt-auth.guard';
import {
  Permission,
  RequirePermissions,
} from '../../core/security/permissions';
import { PermissionsGuard } from '../../core/security/permissions.guard';
import { AuditViewerService } from './audit-viewer.service';
import { AuditLogListQueryDto } from './audit-viewer.dto';
import { AuditLogListResponseDto } from './audit-viewer.response.dto';

@ApiTags('audit-logs')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequirePermissions(Permission.AnalyticsView)
@Controller('v1/audit-logs')
export class AuditViewerController {
  constructor(private readonly auditViewer: AuditViewerService) {}

  @Get('reply-classification')
  @ApiOperation({
    summary: 'Review echo classifier performance on manually labeled replies',
  })
  replyClassification() {
    return this.auditViewer.replyClassification();
  }

  @Get()
  @ApiOperation({
    summary: 'Read a redacted, cursor-paginated audit event history',
  })
  @ApiOkResponse({ type: AuditLogListResponseDto })
  list(@Query() query: AuditLogListQueryDto) {
    return this.auditViewer.list(query);
  }
}
