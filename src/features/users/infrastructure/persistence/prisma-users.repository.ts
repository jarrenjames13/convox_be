import { ForbiddenException } from '@nestjs/common';
import { protectLastAdmin } from './protect-last-admin';
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../../core/database/prisma.service';
import type { UsersRepository } from '../../application/users-repository.port';

const profileSelect = {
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
  lastLoginAt: true,
  lastActivityAt: true,
} as const;
@Injectable()
export class PrismaUsersRepository implements UsersRepository {
  constructor(private readonly prisma: PrismaService) {}
  listAdmins() {
    return this.prisma.user.findMany({
      where: { role: 'ADMIN', deletedAt: null },
      select: profileSelect,
      orderBy: { fullName: 'asc' },
    });
  }
  createAdmin(input: Parameters<UsersRepository['createAdmin']>[0]) {
    return this.prisma.$transaction(async (tx) => {
      const admin = await tx.user.create({
        data: {
          username: input.username,
          email: null,
          firstName: null,
          lastName: null,
          fullName: null,
          preferredName: null,
          passwordHash: input.passwordHash,
          role: 'ADMIN',
          mustChangePassword: true,
        },
        select: profileSelect,
      });
      await tx.auditLog.create({
        data: {
          actorUserId: input.actorId,
          action: 'admin.created',
          resourceType: 'user',
          resourceId: admin.id,
        },
      });
      return admin;
    });
  }
  updateAdmin(input: Parameters<UsersRepository['updateAdmin']>[0]) {
    if (input.id === input.actorId && input.isActive === false)
      throw new ForbiddenException('You cannot disable your own account.');
    return this.prisma.$transaction(async (tx) => {
      if (input.isActive === false) await protectLastAdmin(tx, input.id);
      const found = await tx.user.findFirst({
        where: { id: input.id, role: 'ADMIN', deletedAt: null },
        select: { id: true },
      });
      if (!found) return null;
      const admin = await tx.user.update({
        where: { id: input.id, role: 'ADMIN', deletedAt: null },
        data: {
          firstName: input.firstName,
          lastName: input.lastName,
          fullName: input.fullName,
          isActive: input.isActive,
          sessionVersion:
            input.isActive === false ? { increment: 1 } : undefined,
        },
        select: profileSelect,
      });
      if (input.isActive === false)
        await tx.refreshToken.updateMany({
          where: { userId: input.id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      await tx.auditLog.create({
        data: {
          actorUserId: input.actorId,
          action:
            input.isActive === false
              ? 'admin.disabled'
              : input.isActive === true
                ? 'admin.enabled'
                : 'admin.updated',
          resourceType: 'user',
          resourceId: input.id,
        },
      });
      return admin;
    });
  }
}
