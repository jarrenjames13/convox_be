import { ForbiddenException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { UserRole } from '@prisma/client';
import { AuditViewerController } from './audit-viewer.controller';
import { PERMISSIONS_KEY, Permission } from '../../core/security/permissions';
import { PermissionsGuard } from '../../core/security/permissions.guard';

describe('AuditViewer access policy', () => {
  const guard = new PermissionsGuard({
    getAllAndOverride: jest.fn().mockReturnValue([Permission.AnalyticsView]),
  } as unknown as Reflector);

  it('requires the report-view permission for the audit route', () => {
    expect(Reflect.getMetadata(PERMISSIONS_KEY, AuditViewerController)).toEqual(
      [Permission.AnalyticsView],
    );
  });

  it('denies agents and allows Admin and Super Admin', () => {
    expect(() => guard.canActivate(contextFor(UserRole.AGENT))).toThrow(
      ForbiddenException,
    );
    expect(guard.canActivate(contextFor(UserRole.ADMIN))).toBe(true);
    expect(guard.canActivate(contextFor(UserRole.SUPER_ADMIN))).toBe(true);
  });
});

function contextFor(role: UserRole) {
  const context = {
    getHandler: jest.fn(),
    getClass: jest.fn(),
    switchToHttp: () => ({
      getRequest: () => ({ user: { role } }),
    }),
  };
  return context as unknown as ExecutionContext;
}
