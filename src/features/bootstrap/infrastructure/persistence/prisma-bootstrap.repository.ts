import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../../core/database/prisma.service';
import type { BootstrapRepository } from '../../application/bootstrap-repository.port';

@Injectable()
export class PrismaBootstrapRepository implements BootstrapRepository {
  constructor(private readonly prisma: PrismaService) {}

  async isOpen(): Promise<boolean> {
    const [marker, superAdminCount] = await Promise.all([
      this.prisma.setupState.findUnique({
        where: { id: 'primary' },
        select: { completedAt: true },
      }),
      this.prisma.user.count({ where: { role: 'SUPER_ADMIN' } }),
    ]);
    return Boolean(
      marker && marker.completedAt === null && superAdminCount === 0,
    );
  }

  createFirstSuperAdmin(input: {
    username: string;
    passwordHash: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<boolean> {
    return this.prisma.$transaction(async (transaction) => {
      const locked = await transaction.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM setup_state WHERE id = 'primary' FOR UPDATE
      `;
      if (!locked.length) return false;
      const marker = await transaction.setupState.findUnique({
        where: { id: 'primary' },
        select: { completedAt: true },
      });
      const existing = await transaction.user.count({
        where: { role: 'SUPER_ADMIN' },
      });
      if (!marker || marker.completedAt !== null || existing > 0) return false;

      const now = new Date();
      const user = await transaction.user.create({
        data: {
          username: input.username,
          email: null,
          fullName: null,
          preferredName: null,
          passwordHash: input.passwordHash,
          role: 'SUPER_ADMIN',
          mustChangePassword: true,
        },
        select: { id: true },
      });
      await transaction.auditLog.create({
        data: {
          action: 'super_admin.bootstrapped',
          resourceType: 'user',
          resourceId: user.id,
          metadata: { username: input.username },
          ipAddress: input.ipAddress,
          userAgent: input.userAgent,
        },
      });
      await transaction.setupState.update({
        where: { id: 'primary' },
        data: { completedAt: now },
      });
      return true;
    });
  }
}
