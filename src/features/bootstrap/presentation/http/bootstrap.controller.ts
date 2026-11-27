import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { ApiErrorResponseDto } from '../../../../core/common/api-response.dto';
import { BootstrapService } from '../../application/bootstrap.service';
import { CreateSuperAdminDto } from './dto/create-super-admin.dto';

@ApiTags('seed')
@Controller('v1/seed')
export class BootstrapController {
  constructor(private readonly bootstrap: BootstrapService) {}

  @Get('status')
  @ApiOperation({ summary: 'Check whether first-launch setup is available' })
  @ApiResponse({ status: 200, schema: { example: { open: true } } })
  status() {
    return this.bootstrap.status();
  }

  @Post('super-admin')
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Create the first Super Admin with one-time credentials',
  })
  @ApiResponse({
    status: 201,
    schema: {
      example: {
        username: 'jane.admin',
        role: 'SUPER_ADMIN',
        temporaryPassword: '9XKb7abM2pYq4eG6',
      },
    },
  })
  @ApiResponse({ status: 401, type: ApiErrorResponseDto })
  @ApiResponse({ status: 409, type: ApiErrorResponseDto })
  create(@Body() dto: CreateSuperAdminDto, @Req() request: Request) {
    return this.bootstrap.createFirstSuperAdmin({
      ...dto,
      ipAddress: request.ip,
      userAgent: request.headers['user-agent'],
    });
  }
}
