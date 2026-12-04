import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../../core/database/prisma.service';
import {
  AuthCredentials,
  AuthIdentity,
  AuthRepository,
  RefreshTokenRecordInput,
  RotationResult,
} from '../../application/auth-repository.port';

const identityFields = {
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
} as const;

@Injectable()
export class PrismaAuthRepository implements AuthRepository {
  constructor(private readonly prisma: PrismaService) {}

  findCredentialsByIdentifier(
    identifier: string,
  ): Promise<AuthCredentials | null> {
    return this.prisma.user.findFirst({
      where: {
        OR: [
          { username: { equals: identifier, mode: 'insensitive' } },
          { email: { equals: identifier, mode: 'insensitive' } },
        ],
      },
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
        passwordHash: true,
      },
    });
  }

  findCredentialsById(userId: string): Promise<AuthCredentials | null> {
    return this.prisma.user.findUnique({
      where: { id: userId },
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
        passwordHash: true,
      },
    });
  }

  async updateLastLogin(userId: string, at: Date): Promise<void> {
    await this.prisma.user.update({
      where: { id: userId },
      data: { lastLoginAt: at, lastActivityAt: at },
    });
  }

  createRefreshToken(
    input: RefreshTokenRecordInput,
    expectedSessionVersion: number,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT id FROM users WHERE id = ${input.userId}::uuid FOR UPDATE`;
      const user = await transaction.user.findUnique({
        where: { id: input.userId },
        select: { isActive: true, sessionVersion: true },
      });
      if (!user?.isActive || user.sessionVersion !== expectedSessionVersion)
        return false;
      await transaction.refreshToken.create({
        data: {
          userId: input.userId,
          tokenHash: input.tokenHash,
          familyId: input.familyId,
          expiresAt: input.expiresAt,
          userAgent: input.userAgent,
          ipAddress: input.ipAddress,
        },
      });
      await transaction.auditLog.create({
        data: {
          actorUserId: input.userId,
          action: 'user.session_started',
          resourceType: 'user',
          resourceId: input.userId,
        },
      });
      return true;
    });
  }

  rotateRefreshToken(input: {
    currentHash: string;
    next: Omit<RefreshTokenRecordInput, 'userId' | 'familyId'>;
    now: Date;
  }): Promise<RotationResult> {
    return this.prisma.$transaction(async (transaction) => {
      const identity = await transaction.refreshToken.findUnique({
        where: { tokenHash: input.currentHash },
        select: { userId: true, familyId: true },
      });
      if (!identity) return { status: 'invalid' };
      await transaction.$queryRaw`SELECT id FROM users WHERE id = ${identity.userId}::uuid FOR UPDATE`;
      await transaction.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${identity.familyId}, 0))`;
      const locked = await transaction.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM refresh_tokens WHERE token_hash = ${input.currentHash} FOR UPDATE
      `;
      if (!locked.length) return { status: 'invalid' };

      const current = await transaction.refreshToken.findUnique({
        where: { tokenHash: input.currentHash },
        include: {
          user: {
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
            },
          },
        },
      });
      if (!current) return { status: 'invalid' };

      if (current.revokedAt) {
        await transaction.refreshToken.updateMany({
          where: { familyId: current.familyId, revokedAt: null },
          data: { revokedAt: input.now },
        });
        return { status: 'replayed' };
      }

      if (current.expiresAt <= input.now) {
        await transaction.refreshToken.update({
          where: { id: current.id },
          data: { revokedAt: input.now },
        });
        return { status: 'invalid' };
      }

      if (!current.user.isActive) {
        await transaction.refreshToken.updateMany({
          where: { familyId: current.familyId, revokedAt: null },
          data: { revokedAt: input.now },
        });
        return { status: 'disabled' };
      }

      await transaction.refreshToken.update({
        where: { id: current.id },
        data: { revokedAt: input.now, replacedBy: input.next.tokenHash },
      });
      await transaction.refreshToken.create({
        data: {
          userId: current.userId,
          tokenHash: input.next.tokenHash,
          familyId: current.familyId,
          expiresAt: input.next.expiresAt,
          userAgent: input.next.userAgent,
          ipAddress: input.next.ipAddress,
        },
      });

      return { status: 'rotated', user: current.user };
    });
  }

  async revokeRefreshTokenFamily(tokenHash: string, at: Date): Promise<void> {
    await this.prisma.$transaction(async (transaction) => {
      const token = await transaction.refreshToken.findUnique({
        where: { tokenHash },
        select: { userId: true, familyId: true },
      });
      if (!token) return;
      await transaction.$queryRaw`SELECT id FROM users WHERE id = ${token.userId}::uuid FOR UPDATE`;
      await transaction.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${token.familyId}, 0))`;
      await transaction.refreshToken.updateMany({
        where: { familyId: token.familyId, revokedAt: null },
        data: { revokedAt: at },
      });
      await transaction.auditLog.create({
        data: {
          actorUserId: token.userId,
          action: 'user.session_ended',
          resourceType: 'user',
          resourceId: token.userId,
        },
      });
    });
  }

  updateProfile(
    input: Parameters<AuthRepository['updateProfile']>[0],
  ): Promise<AuthIdentity | null> {
    const { userId, expectedSessionVersion, expectedEmail, ...profile } = input;
    return this.prisma.$transaction(async (transaction) => {
      const updated = await transaction.user.updateMany({
        where: {
          id: userId,
          isActive: true,
          mustChangePassword: false,
          sessionVersion: expectedSessionVersion,
          email: expectedEmail,
        },
        data: profile,
      });
      if (updated.count !== 1) return null;
      await transaction.auditLog.create({
        data: {
          actorUserId: userId,
          action: 'user.profile_updated',
          resourceType: 'user',
          resourceId: userId,
        },
      });
      return transaction.user.findUniqueOrThrow({
        where: { id: userId },
        select: identityFields,
      });
    });
  }

  changePassword(
    input: Parameters<AuthRepository['changePassword']>[0],
  ): Promise<AuthIdentity | null> {
    const {
      userId,
      expectedSessionVersion,
      passwordHash,
      changedAt,
      refreshToken,
    } = input;
    return this.prisma.$transaction(async (transaction) => {
      const updated = await transaction.user.updateMany({
        where: {
          id: userId,
          isActive: true,
          mustChangePassword: false,
          sessionVersion: expectedSessionVersion,
        },
        data: { passwordHash, sessionVersion: { increment: 1 } },
      });
      if (updated.count !== 1) return null;

      await transaction.refreshToken.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: changedAt },
      });
      await transaction.refreshToken.create({ data: refreshToken });
      await transaction.auditLog.create({
        data: {
          actorUserId: userId,
          action: 'user.password_changed',
          resourceType: 'user',
          resourceId: userId,
        },
      });
      return transaction.user.findUniqueOrThrow({
        where: { id: userId },
        select: identityFields,
      });
    });
  }

  completeOnboarding(input: {
    userId: string;
    expectedPasswordHash: string;
    firstName: string;
    lastName: string | null;
    fullName: string;
    preferredName: string | null;
    email: string;
    passwordHash: string;
    completedAt: Date;
    refreshToken: RefreshTokenRecordInput;
  }): Promise<AuthIdentity | null> {
    return this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT id FROM users WHERE id = ${input.userId}::uuid FOR UPDATE`;
      const current = await transaction.user.findUnique({
        where: { id: input.userId },
        select: {
          passwordHash: true,
          mustChangePassword: true,
          isActive: true,
        },
      });
      if (
        !current?.isActive ||
        !current.mustChangePassword ||
        current.passwordHash !== input.expectedPasswordHash
      )
        return null;

      await transaction.user.update({
        where: { id: input.userId },
        data: {
          firstName: input.firstName,
          lastName: input.lastName,
          fullName: input.fullName,
          preferredName: input.preferredName,
          email: input.email,
          passwordHash: input.passwordHash,
          mustChangePassword: false,
          onboardingCompletedAt: input.completedAt,
          sessionVersion: { increment: 1 },
        },
      });
      await transaction.refreshToken.updateMany({
        where: { userId: input.userId, revokedAt: null },
        data: { revokedAt: input.completedAt },
      });
      await transaction.refreshToken.create({
        data: {
          userId: input.refreshToken.userId,
          tokenHash: input.refreshToken.tokenHash,
          familyId: input.refreshToken.familyId,
          expiresAt: input.refreshToken.expiresAt,
          userAgent: input.refreshToken.userAgent,
          ipAddress: input.refreshToken.ipAddress,
        },
      });
      await transaction.auditLog.create({
        data: {
          actorUserId: input.userId,
          action: 'user.session_started',
          resourceType: 'user',
          resourceId: input.userId,
        },
      });
      return transaction.user.findUniqueOrThrow({
        where: { id: input.userId },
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
        },
      });
    });
  }
}

export type { AuthIdentity };
