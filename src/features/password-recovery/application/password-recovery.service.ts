import { randomBytes, createHash } from 'node:crypto';
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import * as argon2 from 'argon2';
import { AuditLogService } from '../../audit/audit-log.service';
import { PrismaService } from '../../../core/database/prisma.service';
import {
  PASSWORD_RECOVERY_EMAILER,
  type PasswordRecoveryEmailer,
} from './password-recovery-emailer.port';

const RECOVERY_TOKEN_TTL_MS = 15 * 60 * 1000;
const RECOVERY_ISSUANCE_WINDOW_MS = 60 * 60 * 1000;
const MAX_ISSUANCES_PER_USER_PER_HOUR = 3;
const ACCEPTED_MESSAGE =
  'If an active account matches those details, password reset instructions will be sent.';
const INVALID_RECOVERY_MESSAGE =
  'This recovery link is invalid or has expired.';

export interface PasswordRecoveryAcceptedResponse {
  message: string;
}

@Injectable()
export class PasswordRecoveryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
    @Inject(PASSWORD_RECOVERY_EMAILER)
    private readonly emailer: PasswordRecoveryEmailer,
  ) {}

  async requestRecovery(
    identifier: string,
  ): Promise<PasswordRecoveryAcceptedResponse> {
    const normalizedIdentifier = identifier.trim();
    const account = await this.prisma.user.findFirst({
      where: {
        isActive: true,
        OR: [
          { username: { equals: normalizedIdentifier, mode: 'insensitive' } },
          { email: { equals: normalizedIdentifier, mode: 'insensitive' } },
        ],
      },
      select: { id: true },
    });

    if (!account) return { message: ACCEPTED_MESSAGE };

    const rawToken = randomBytes(32).toString('base64url');
    const tokenHash = hashRecoveryToken(rawToken);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + RECOVERY_TOKEN_TTL_MS);
    const windowStart = new Date(now.getTime() - RECOVERY_ISSUANCE_WINDOW_MS);

    const issued = await this.prisma.$transaction(async (transaction) => {
      // Serialize issuance per account so simultaneous requests cannot bypass
      // the per-user window limit.
      await transaction.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${account.id}::uuid FOR UPDATE`;
      const currentAccount = await transaction.user.findUnique({
        where: { id: account.id },
        select: { id: true, email: true, isActive: true },
      });
      if (!currentAccount?.isActive || !currentAccount.email) return null;

      const recentCount = await transaction.passwordRecoveryToken.count({
        where: { userId: account.id, createdAt: { gte: windowStart } },
      });
      if (recentCount >= MAX_ISSUANCES_PER_USER_PER_HOUR) return null;

      await transaction.passwordRecoveryToken.updateMany({
        where: { userId: account.id, usedAt: null },
        data: { usedAt: now },
      });
      const token = await transaction.passwordRecoveryToken.create({
        data: { userId: account.id, tokenHash, expiresAt, createdAt: now },
        select: { id: true },
      });
      await this.auditLog.record(
        {
          action: 'password_recovery.requested',
          resourceType: 'user',
          resourceId: account.id,
        },
        transaction,
      );
      return { tokenId: token.id, to: currentAccount.email };
    });

    if (!issued) return { message: ACCEPTED_MESSAGE };

    try {
      const delivered = await this.emailer.sendPasswordReset({
        to: issued.to,
        resetToken: rawToken,
        expiresAt,
      });
      if (!delivered) await this.revokeIssuedToken(issued.tokenId, now);
    } catch {
      // A transport error can happen after the provider accepted the email.
      // Keep the short-lived token usable so a delivered link is not invalidated.
    }

    return { message: ACCEPTED_MESSAGE };
  }

  async resetPassword(input: {
    token: string;
    newPassword: string;
    confirmNewPassword: string;
  }): Promise<void> {
    if (input.newPassword !== input.confirmNewPassword) {
      throw new BadRequestException(
        'New password confirmation does not match.',
      );
    }
    if (!isPasswordCompliant(input.newPassword)) {
      throw new BadRequestException(PASSWORD_RULE_MESSAGE);
    }

    const now = new Date();
    const tokenHash = hashRecoveryToken(input.token);
    const candidate = await this.prisma.passwordRecoveryToken.findUnique({
      where: { tokenHash },
      select: {
        expiresAt: true,
        usedAt: true,
        user: { select: { isActive: true } },
      },
    });
    if (
      !candidate ||
      candidate.usedAt ||
      candidate.expiresAt <= now ||
      !candidate.user.isActive
    ) {
      throw new BadRequestException(INVALID_RECOVERY_MESSAGE);
    }

    const passwordHash = await argon2.hash(input.newPassword);

    const reset = await this.prisma.$transaction(async (transaction) => {
      const recoveryToken = await transaction.passwordRecoveryToken.findUnique({
        where: { tokenHash },
        select: {
          id: true,
          userId: true,
          expiresAt: true,
          usedAt: true,
          user: { select: { id: true, isActive: true } },
        },
      });
      if (
        !recoveryToken ||
        recoveryToken.usedAt ||
        recoveryToken.expiresAt <= now ||
        !recoveryToken.user.isActive
      ) {
        return null;
      }

      const consumed = await transaction.passwordRecoveryToken.updateMany({
        where: {
          id: recoveryToken.id,
          usedAt: null,
          expiresAt: { gt: now },
        },
        data: { usedAt: now },
      });
      if (consumed.count !== 1) return null;

      const userUpdate = await transaction.user.updateMany({
        where: { id: recoveryToken.userId, isActive: true },
        data: {
          passwordHash,
          sessionVersion: { increment: 1 },
        },
      });
      if (userUpdate.count !== 1) {
        throw new BadRequestException(INVALID_RECOVERY_MESSAGE);
      }

      await transaction.refreshToken.updateMany({
        where: { userId: recoveryToken.userId, revokedAt: null },
        data: { revokedAt: now },
      });
      await transaction.passwordRecoveryToken.updateMany({
        where: { userId: recoveryToken.userId, usedAt: null },
        data: { usedAt: now },
      });
      await this.auditLog.record(
        {
          actorUserId: recoveryToken.userId,
          action: 'password_recovery.completed',
          resourceType: 'user',
          resourceId: recoveryToken.userId,
        },
        transaction,
      );
      return recoveryToken.userId;
    });

    if (!reset) throw new BadRequestException(INVALID_RECOVERY_MESSAGE);
  }

  private async revokeIssuedToken(tokenId: string, usedAt: Date) {
    await this.prisma.passwordRecoveryToken.updateMany({
      where: { id: tokenId, usedAt: null },
      data: { usedAt },
    });
  }
}

export const PASSWORD_RULE_MESSAGE =
  'Use at least 10 characters, including an uppercase letter, a lowercase letter, a number, and a special character.';

function hashRecoveryToken(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function isPasswordCompliant(password: string) {
  return (
    password.length >= 10 &&
    password.length <= 128 &&
    /[A-Z]/.test(password) &&
    /[a-z]/.test(password) &&
    /[0-9]/.test(password) &&
    /[^A-Za-z0-9]/.test(password)
  );
}
