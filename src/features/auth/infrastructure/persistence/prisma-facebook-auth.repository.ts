import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../../core/database/prisma.service';
import type {
  FacebookAuthRepository,
  FacebookIdentityLinkResult,
} from '../../application/facebook-auth-repository.port';

@Injectable()
export class PrismaFacebookAuthRepository implements FacebookAuthRepository {
  constructor(private readonly prisma: PrismaService) {}

  async findUserIdByProviderIdentity(
    appId: string,
    providerUserId: string,
  ): Promise<string | null> {
    const identity = await this.prisma.facebookIdentity.findUnique({
      where: { appId_providerUserId: { appId, providerUserId } },
      select: { userId: true },
    });
    return identity?.userId ?? null;
  }

  async hasIdentityForUser(userId: string, appId: string): Promise<boolean> {
    return Boolean(
      await this.prisma.facebookIdentity.findUnique({
        where: { userId_appId: { userId, appId } },
        select: { id: true },
      }),
    );
  }

  linkIdentity(input: {
    userId: string;
    appId: string;
    providerUserId: string;
    expectedSessionVersion: number;
  }): Promise<FacebookIdentityLinkResult> {
    return this.prisma
      .$transaction(async (transaction) => {
        await transaction.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM users WHERE id = ${input.userId}::uuid FOR UPDATE
      `;
        const user = await transaction.user.findUnique({
          where: { id: input.userId },
          select: { isActive: true, sessionVersion: true },
        });
        if (
          !user?.isActive ||
          user.sessionVersion !== input.expectedSessionVersion
        )
          return 'stale';

        const existingIdentity = await transaction.facebookIdentity.findUnique({
          where: {
            appId_providerUserId: {
              appId: input.appId,
              providerUserId: input.providerUserId,
            },
          },
          select: { userId: true },
        });
        if (existingIdentity)
          return existingIdentity.userId === input.userId
            ? 'linked'
            : 'conflict';

        const currentUserIdentity =
          await transaction.facebookIdentity.findUnique({
            where: {
              userId_appId: { userId: input.userId, appId: input.appId },
            },
            select: { providerUserId: true },
          });
        if (currentUserIdentity) return 'conflict';

        await transaction.facebookIdentity.create({
          data: {
            userId: input.userId,
            appId: input.appId,
            providerUserId: input.providerUserId,
          },
        });
        await transaction.auditLog.create({
          data: {
            actorUserId: input.userId,
            action: 'facebook.identity.linked',
            resourceType: 'user',
            resourceId: input.userId,
          },
        });
        return 'linked';
      })
      .catch((error: unknown) => {
        if (isUniqueConstraintError(error)) return 'conflict';
        throw error;
      });
  }

  async unlinkIdentity(userId: string, appId: string): Promise<void> {
    await this.prisma.$transaction(async (transaction) => {
      const deleted = await transaction.facebookIdentity.deleteMany({
        where: { userId, appId },
      });
      if (deleted.count === 0) return;
      await transaction.auditLog.create({
        data: {
          actorUserId: userId,
          action: 'facebook.identity.unlinked',
          resourceType: 'user',
          resourceId: userId,
        },
      });
    });
  }
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}
