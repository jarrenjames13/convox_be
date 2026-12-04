import { protectLastAdmin } from '../infrastructure/persistence/protect-last-admin';
import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PresenceStatus, Prisma } from '@prisma/client';
import * as argon2 from 'argon2';
import { PrismaService } from '../../../core/database/prisma.service';
import type { AuthenticatedUser } from '../../../core/security/current-user.decorator';
import { generateTemporaryPassword } from '../../../core/security/generated-password';
import { AgentsService } from '../../agents/application/agents.service';

@Injectable()
export class ManagedAccountsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly agents: AgentsService,
  ) {}

  async usernameAvailability(username: string, actor: AuthenticatedUser) {
    this.requireManager(actor);
    const existing = await this.prisma.user.findUnique({
      where: { username: username.toLowerCase() },
      select: { id: true },
    });
    return { available: !existing };
  }

  async regenerate(id: string, actor: AuthenticatedUser) {
    const account = await this.getTarget(id, actor);
    const temporaryPassword = generateTemporaryPassword();
    const passwordHash = await argon2.hash(temporaryPassword);
    await this.changeAccount(
      account,
      actor.id,
      { passwordHash, mustChangePassword: true },
      'user.temporary_credentials_regenerated',
    );
    return { username: account.username, temporaryPassword };
  }

  async removalImpact(id: string, actor: AuthenticatedUser) {
    const account = await this.getTarget(id, actor);
    const openConversations =
      account.role === 'AGENT'
        ? await this.prisma.conversation.count({
            where: {
              assignedAgentId: id,
              status: {
                in: [
                  'UNASSIGNED',
                  'ASSIGNED',
                  'IN_PROGRESS',
                  'WAITING_CUSTOMER',
                ],
              },
            },
          })
        : 0;
    return { openConversations };
  }

  async delete(id: string, actor: AuthenticatedUser): Promise<void> {
    const account = await this.getTarget(id, actor);
    if (account.role === 'AGENT') {
      await this.agents.setActive({
        id,
        actorUserId: actor.id,
        isActive: false,
        deleteAccount: true,
      });
      return;
    }
    await this.changeAccount(
      account,
      actor.id,
      {
        isActive: false,
        deletedAt: new Date(),
        deletedUsername: account.username,
        username: `deleted:${id}`,
        fullName: account.fullName?.trim() ? undefined : account.username,
      },
      'user.deleted',
    );
  }

  private async getTarget(id: string, actor: AuthenticatedUser) {
    this.requireManager(actor);
    if (id === actor.id)
      throw new ForbiddenException('You cannot manage your own account here.');
    const account = await this.prisma.user.findFirst({
      where: {
        id,
        deletedAt: null,
        role: {
          in: actor.role === 'SUPER_ADMIN' ? ['AGENT', 'ADMIN'] : ['AGENT'],
        },
      },
      select: { id: true, username: true, role: true, fullName: true },
    });
    if (!account) throw new NotFoundException('Managed account not found.');
    return account;
  }

  private requireManager(actor: AuthenticatedUser) {
    if (actor.role !== 'ADMIN' && actor.role !== 'SUPER_ADMIN')
      throw new ForbiddenException();
  }

  private async changeAccount(
    account: Awaited<ReturnType<ManagedAccountsService['getTarget']>>,
    actorId: string,
    changes: Prisma.UserUpdateManyMutationInput,
    action: string,
  ) {
    await this.prisma.$transaction(async (tx) => {
      if (action === 'user.deleted') await protectLastAdmin(tx, account.id);
      const now = new Date();
      const updated = await tx.user.updateMany({
        where: { id: account.id, role: account.role, deletedAt: null },
        data: { ...changes, sessionVersion: { increment: 1 } },
      });
      if (!updated.count)
        throw new NotFoundException('Managed account not found.');
      await tx.refreshToken.updateMany({
        where: { userId: account.id, revokedAt: null },
        data: { revokedAt: now },
      });
      await tx.passwordRecoveryToken.updateMany({
        where: { userId: account.id, usedAt: null },
        data: { usedAt: now },
      });
      if (account.role === 'AGENT') {
        await tx.agentProfile.updateMany({
          where: { userId: account.id },
          data: {
            presenceStatus: PresenceStatus.OFFLINE,
            acceptingConversations: false,
          },
        });
      }
      await tx.auditLog.create({
        data: {
          actorUserId: actorId,
          action,
          resourceType: 'user',
          resourceId: account.id,
        },
      });
    });
  }
}
