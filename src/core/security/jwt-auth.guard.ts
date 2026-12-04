import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';
import { PrismaService } from '../database/prisma.service';
import {
  AuthenticatedUser,
  ALLOW_PENDING_ONBOARDING,
} from './current-user.decorator';

interface AccessTokenPayload {
  sub: string;
  sv: number;
}

type AuthenticatedRequest = Request & { user?: AuthenticatedUser };

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const authorization = request.headers.authorization;
    const [scheme, token] = authorization?.split(' ') ?? [];
    if (scheme?.toLowerCase() !== 'bearer' || !token) {
      throw new UnauthorizedException();
    }

    let payload: AccessTokenPayload;
    try {
      payload = await this.jwt.verifyAsync<AccessTokenPayload>(token);
    } catch {
      throw new UnauthorizedException();
    }
    if (
      typeof payload?.sub !== 'string' ||
      typeof payload.sv !== 'number' ||
      !Number.isSafeInteger(payload.sv)
    )
      throw new UnauthorizedException();

    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: {
        id: true,
        username: true,
        email: true,
        firstName: true,
        lastName: true,
        fullName: true,
        preferredName: true,
        role: true,
        isActive: true,
        mustChangePassword: true,
        sessionVersion: true,
        lastActivityAt: true,
      },
    });
    if (!user?.isActive || user.sessionVersion !== payload.sv)
      throw new UnauthorizedException();
    const allowPending = this.reflector.getAllAndOverride<boolean>(
      ALLOW_PENDING_ONBOARDING,
      [context.getHandler(), context.getClass()],
    );
    if (user.mustChangePassword && !allowPending)
      throw new ForbiddenException('Complete onboarding before using Convox.');

    const now = new Date();
    const activityCutoff = new Date(now.getTime() - 60_000);
    if (!user.lastActivityAt || user.lastActivityAt < activityCutoff) {
      await this.prisma.user.updateMany({
        where: {
          id: user.id,
          isActive: true,
          sessionVersion: payload.sv,
          OR: [
            { lastActivityAt: null },
            { lastActivityAt: { lt: activityCutoff } },
          ],
        },
        data: { lastActivityAt: now },
      });
    }

    request.user = {
      id: user.id,
      username: user.username,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      fullName: user.fullName,
      preferredName: user.preferredName,
      role: user.role,
      isActive: user.isActive,
      mustChangePassword: user.mustChangePassword,
    };
    return true;
  }
}
