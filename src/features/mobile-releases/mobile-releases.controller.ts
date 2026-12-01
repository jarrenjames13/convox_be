import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { ApiErrorResponseDto } from '../../core/common/api-response.dto';
import { CurrentUser } from '../../core/security/current-user.decorator';
import type { AuthenticatedUser } from '../../core/security/current-user.decorator';
import { JwtAuthGuard } from '../../core/security/jwt-auth.guard';
import {
  Permission,
  RequirePermissions,
} from '../../core/security/permissions';
import { PermissionsGuard } from '../../core/security/permissions.guard';
import {
  CreateMobileReleaseDto,
  MobileReleaseManagementResponseDto,
  MobileReleaseResponseDto,
  MobileUpdatePolicyQueryDto,
  MobileUpdatePolicyResponseDto,
  PublishMobileReleaseDto,
  UpdateMobilePolicyDto,
  VerifyMobileReleaseDto,
} from './mobile-releases.dto';
import { MobileReleasesService } from './mobile-releases.service';

@ApiTags('mobile-releases')
@Controller('v1/mobile')
export class MobileReleasesController {
  constructor(private readonly releases: MobileReleasesService) {}

  @Get('update-policy')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Read the public native app update policy' })
  @ApiOkResponse({ type: MobileUpdatePolicyResponseDto })
  @ApiResponse({ status: 400, type: ApiErrorResponseDto })
  getUpdatePolicy(@Query() query: MobileUpdatePolicyQueryDto) {
    return this.releases.getUpdatePolicy(query);
  }

  @Get('releases')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List published mobile releases' })
  @ApiOkResponse({ type: MobileReleaseResponseDto, isArray: true })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  listPublished(@Query() query: MobileUpdatePolicyQueryDto) {
    return this.releases.listPublished(query);
  }

  @Get('releases/manage')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(Permission.SystemManage)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'List mobile release drafts and published releases',
  })
  @ApiOkResponse({ type: MobileReleaseManagementResponseDto, isArray: true })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, type: ApiErrorResponseDto })
  listManage(@Query() query: MobileUpdatePolicyQueryDto) {
    return this.releases.listManage(query);
  }

  @Post('releases')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(Permission.SystemManage)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create an unverified external-link release draft' })
  @ApiResponse({ status: 201, type: MobileReleaseResponseDto })
  @ApiResponse({ status: 400, type: ApiErrorResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, type: ApiErrorResponseDto })
  @ApiResponse({ status: 409, type: ApiErrorResponseDto })
  createDraft(
    @Body() dto: CreateMobileReleaseDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ) {
    return this.releases.createDraft(dto, actor, requestMetadata(request));
  }

  @Post('releases/:id/verify')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(Permission.SystemManage)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Record a Super Admin manual APK and external-access attestation',
  })
  @ApiResponse({ status: 201, type: MobileReleaseResponseDto })
  @ApiResponse({ status: 400, type: ApiErrorResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, type: ApiErrorResponseDto })
  @ApiResponse({ status: 404, type: ApiErrorResponseDto })
  @ApiResponse({ status: 409, type: ApiErrorResponseDto })
  verifyDraft(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VerifyMobileReleaseDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ) {
    return this.releases.verifyDraft(id, dto, actor, requestMetadata(request));
  }

  @Post('releases/:id/publish')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(Permission.SystemManage)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Publish a manually verified mobile release' })
  @ApiResponse({ status: 201, type: MobileReleaseResponseDto })
  @ApiResponse({ status: 400, type: ApiErrorResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, type: ApiErrorResponseDto })
  @ApiResponse({ status: 404, type: ApiErrorResponseDto })
  @ApiResponse({ status: 409, type: ApiErrorResponseDto })
  publishDraft(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PublishMobileReleaseDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ) {
    return this.releases.publishDraft(
      id,
      dto.reason,
      actor,
      requestMetadata(request),
    );
  }

  @Put('update-policy')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(Permission.SystemManage)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Set or roll back the minimum supported native build',
  })
  @ApiOkResponse({
    schema: {
      type: 'object',
      properties: {
        platform: { type: 'string', enum: ['android'] },
        channel: { type: 'string', enum: ['preview', 'production'] },
        minimumSupportedBuild: { type: 'integer', nullable: true },
        reason: { type: 'string' },
      },
    },
  })
  @ApiResponse({ status: 400, type: ApiErrorResponseDto })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 403, type: ApiErrorResponseDto })
  updatePolicy(
    @Body() dto: UpdateMobilePolicyDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() request: Request,
  ) {
    return this.releases.updatePolicy(dto, actor, requestMetadata(request));
  }

  @Get('releases/:id/download')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Redirect to a published release download' })
  @ApiResponse({ status: 302, description: 'Redirects to the HTTPS APK URL.' })
  @ApiResponse({ status: 404, type: ApiErrorResponseDto })
  async download(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() request: Request,
    @Res() response: Response,
  ): Promise<void> {
    const url = await this.releases.resolveDownload(
      id,
      requestMetadata(request),
    );
    response.setHeader('Cache-Control', 'no-store');
    response.redirect(302, url);
  }
}

function requestMetadata(request: Request) {
  return {
    ipAddress: request.ip,
    userAgent: request.headers['user-agent'],
  };
}
