import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import * as argon2 from 'argon2';
import type { AuditLogService } from '../../audit/audit-log.service';
import type { PrismaService } from '../../../core/database/prisma.service';
import type { PasswordRecoveryEmailer } from './password-recovery-emailer.port';
import { PasswordRecoveryService } from './password-recovery.service';

const userId = '00000000-0000-4000-8000-000000000001';
const tokenId = '00000000-0000-4000-8000-000000000002';
const validPassword = 'Reset-Password-42!';
const priorPublicAppUrl = process.env.PUBLIC_APP_URL;

describe('PasswordRecoveryService', () => {
  let service: PasswordRecoveryService;
  let prisma: ReturnType<typeof makePrisma>;
  let auditLog: { record: jest.Mock };
  let emailer: PasswordRecoveryEmailer & {
    sendPasswordReset: jest.MockedFunction<
      PasswordRecoveryEmailer['sendPasswordReset']
    >;
  };
  let sentEmails: Array<
    Parameters<PasswordRecoveryEmailer['sendPasswordReset']>[0]
  >;
  let emailDeliveryAvailable: boolean;

  beforeEach(() => {
    process.env.PUBLIC_APP_URL = 'https://convox.example.test';
    prisma = makePrisma();
    auditLog = { record: jest.fn().mockResolvedValue(undefined) };
    sentEmails = [];
    emailDeliveryAvailable = true;
    emailer = {
      sendPasswordReset: jest.fn<
        Promise<boolean>,
        [Parameters<PasswordRecoveryEmailer['sendPasswordReset']>[0]]
      >((input) => {
        sentEmails.push(input);
        return Promise.resolve(emailDeliveryAvailable);
      }),
    };
    service = new PasswordRecoveryService(
      prisma.client as unknown as PrismaService,
      auditLog as unknown as AuditLogService,
      emailer,
    );
  });

  afterAll(() => {
    if (priorPublicAppUrl === undefined) delete process.env.PUBLIC_APP_URL;
    else process.env.PUBLIC_APP_URL = priorPublicAppUrl;
  });

  it('returns a neutral response without creating a token for an unknown identifier', async () => {
    prisma.client.user.findFirst.mockResolvedValue(null);

    const response = await service.requestRecovery('missing-user');

    expect(response.message).toMatch(/If an active account matches/);
    expect(JSON.stringify(response)).not.toContain('token');
    expect(prisma.client.$transaction).not.toHaveBeenCalled();
    expect(emailer.sendPasswordReset.mock.calls).toHaveLength(0);
  });

  it('stores only a hash and sends the one-use token only to the email adapter', async () => {
    const response = await service.requestRecovery('agent@example.test');

    expect(response.message).toMatch(/If an active account matches/);
    expect(prisma.client.user.findFirst).toHaveBeenCalledWith({
      where: {
        isActive: true,
        OR: [
          {
            username: {
              equals: 'agent@example.test',
              mode: 'insensitive',
            },
          },
          {
            email: {
              equals: 'agent@example.test',
              mode: 'insensitive',
            },
          },
        ],
      },
      select: { id: true },
    });
    const tokenInput = prisma.tokenCreateInputs[0];
    expect(tokenInput.data.userId).toBe(userId);
    expect(tokenInput.data.tokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(tokenInput.data.expiresAt).toBeInstanceOf(Date);
    expect(tokenInput.data.createdAt).toBeInstanceOf(Date);
    expect(tokenInput.select).toEqual({ id: true });
    const resetToken = sentEmails[0].resetToken;
    const storedTokenHash = prisma.tokenCreateInputs[0].data.tokenHash;
    expect(storedTokenHash).not.toBe(resetToken);
    expect(createHash('sha256').update(resetToken).digest('hex')).toBe(
      storedTokenHash,
    );
    expect(JSON.stringify(response)).not.toContain(resetToken);
    expect(prisma.transaction.$queryRaw).toHaveBeenCalledTimes(1);
    expect(prisma.transaction.tokenUpdateInputs[0]).toMatchObject({
      where: { userId, usedAt: null },
    });
    expect(prisma.transaction.tokenUpdateInputs[0].data.usedAt).toBeInstanceOf(
      Date,
    );
    expect(auditLog.record).toHaveBeenCalledWith(
      {
        action: 'password_recovery.requested',
        resourceType: 'user',
        resourceId: userId,
      },
      prisma.transaction,
    );
  });

  it('keeps the neutral response and revokes the token if email delivery is unavailable', async () => {
    emailDeliveryAvailable = false;

    const response = await service.requestRecovery('agent@example.test');

    expect(response.message).toMatch(/If an active account matches/);
    expect(prisma.client.tokenUpdateInputs[0]).toMatchObject({
      where: { id: tokenId, usedAt: null },
    });
    expect(prisma.client.tokenUpdateInputs[0].data.usedAt).toBeInstanceOf(Date);
  });

  it('keeps a short-lived token when the email transport outcome is unknown', async () => {
    emailer.sendPasswordReset.mockRejectedValue(
      new Error('synthetic network failure'),
    );

    const response = await service.requestRecovery('agent@example.test');

    expect(response.message).toMatch(/If an active account matches/);
    expect(prisma.client.tokenUpdateInputs).toHaveLength(0);
  });

  it('does not issue more than three recovery tokens per user per hour', async () => {
    prisma.transaction.passwordRecoveryToken.count.mockResolvedValue(3);

    const response = await service.requestRecovery('agent@example.test');

    expect(response.message).toMatch(/If an active account matches/);
    expect(prisma.tokenCreateInputs).toHaveLength(0);
    expect(emailer.sendPasswordReset.mock.calls).toHaveLength(0);
  });

  it('consumes a valid token, updates the password, and revokes active refresh tokens', async () => {
    await service.resetPassword({
      token: 'synthetic-one-use-recovery-token-0123456789',
      newPassword: validPassword,
      confirmNewPassword: validPassword,
    });

    expect(prisma.transaction.tokenUpdateInputs[0].where).toMatchObject({
      id: tokenId,
      usedAt: null,
    });
    expect(
      prisma.transaction.tokenUpdateInputs[0].where.expiresAt?.gt,
    ).toBeInstanceOf(Date);
    expect(prisma.transaction.tokenUpdateInputs[0].data.usedAt).toBeInstanceOf(
      Date,
    );
    const userUpdate = prisma.userUpdateInputs[0];
    expect(userUpdate).toMatchObject({
      where: { id: userId, isActive: true },
      data: { sessionVersion: { increment: 1 } },
    });
    expect(
      await argon2.verify(userUpdate.data.passwordHash, validPassword),
    ).toBe(true);
    expect(prisma.transaction.refreshTokenUpdateInputs[0]).toMatchObject({
      where: { userId, revokedAt: null },
    });
    expect(
      prisma.transaction.refreshTokenUpdateInputs[0].data.revokedAt,
    ).toBeInstanceOf(Date);
    expect(auditLog.record).toHaveBeenCalledWith(
      {
        actorUserId: userId,
        action: 'password_recovery.completed',
        resourceType: 'user',
        resourceId: userId,
      },
      prisma.transaction,
    );
  });

  it('rejects expired, consumed, or unknown tokens with the same error', async () => {
    prisma.client.passwordRecoveryToken.findUnique.mockResolvedValue(null);

    await expect(
      service.resetPassword({
        token: 'synthetic-invalid-recovery-token-0123456789',
        newPassword: validPassword,
        confirmNewPassword: validPassword,
      }),
    ).rejects.toThrow(
      new BadRequestException('This recovery link is invalid or has expired.'),
    );
    expect(prisma.transaction.user.updateMany).not.toHaveBeenCalled();
  });

  it('rejects expired tokens before doing the password hash', async () => {
    prisma.client.passwordRecoveryToken.findUnique.mockResolvedValue({
      expiresAt: new Date(Date.now() - 1),
      usedAt: null,
      user: { isActive: true },
    });

    await expect(
      service.resetPassword({
        token: 'synthetic-expired-recovery-token-0123456789',
        newPassword: validPassword,
        confirmNewPassword: validPassword,
      }),
    ).rejects.toThrow('This recovery link is invalid or has expired.');
    expect(prisma.client.$transaction).not.toHaveBeenCalled();
  });

  it('rejects a token already consumed by a concurrent reset', async () => {
    prisma.transaction.passwordRecoveryToken.updateMany.mockResolvedValueOnce({
      count: 0,
    });

    await expect(
      service.resetPassword({
        token: 'synthetic-concurrent-recovery-token-0123456789',
        newPassword: validPassword,
        confirmNewPassword: validPassword,
      }),
    ).rejects.toThrow('This recovery link is invalid or has expired.');
    expect(prisma.transaction.user.updateMany).not.toHaveBeenCalled();
  });

  it('rejects mismatched and noncompliant passwords', async () => {
    await expect(
      service.resetPassword({
        token: 'synthetic-one-use-recovery-token-0123456789',
        newPassword: validPassword,
        confirmNewPassword: 'Other-Password-42!',
      }),
    ).rejects.toThrow('New password confirmation does not match.');

    await expect(
      service.resetPassword({
        token: 'synthetic-one-use-recovery-token-0123456789',
        newPassword: 'short',
        confirmNewPassword: 'short',
      }),
    ).rejects.toThrow(/Use at least 10 characters/);
    expect(prisma.client.$transaction).not.toHaveBeenCalled();
  });
});

function makePrisma() {
  const tokenCreateInputs: TokenCreateInput[] = [];
  const userUpdateInputs: UserUpdateInput[] = [];
  const transactionTokenUpdateInputs: TokenUpdateInput[] = [];
  const clientTokenUpdateInputs: TokenUpdateInput[] = [];
  const refreshTokenUpdateInputs: RefreshTokenUpdateInput[] = [];
  const transaction = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    user: {
      findUnique: jest.fn().mockResolvedValue({
        id: userId,
        email: 'agent@example.test',
        isActive: true,
      }),
      updateMany: jest.fn((input: UserUpdateInput) => {
        userUpdateInputs.push(input);
        return Promise.resolve({ count: 1 });
      }),
    },
    passwordRecoveryToken: {
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn((input: TokenCreateInput) => {
        tokenCreateInputs.push(input);
        return Promise.resolve({ id: tokenId });
      }),
      findUnique: jest.fn().mockResolvedValue({
        id: tokenId,
        userId,
        expiresAt: new Date(Date.now() + 60_000),
        usedAt: null,
        user: { id: userId, isActive: true },
      }),
      updateMany: jest.fn((input: TokenUpdateInput) => {
        transactionTokenUpdateInputs.push(input);
        return Promise.resolve({ count: 1 });
      }),
    },
    refreshToken: {
      updateMany: jest.fn((input: RefreshTokenUpdateInput) => {
        refreshTokenUpdateInputs.push(input);
        return Promise.resolve({ count: 1 });
      }),
    },
    tokenUpdateInputs: transactionTokenUpdateInputs,
    refreshTokenUpdateInputs,
  };
  const client = {
    user: {
      findFirst: jest.fn().mockResolvedValue({ id: userId }),
    },
    passwordRecoveryToken: {
      findUnique: jest.fn().mockResolvedValue({
        expiresAt: new Date(Date.now() + 60_000),
        usedAt: null,
        user: { isActive: true },
      }),
      updateMany: jest.fn((input: TokenUpdateInput) => {
        clientTokenUpdateInputs.push(input);
        return Promise.resolve({ count: 1 });
      }),
    },
    tokenUpdateInputs: clientTokenUpdateInputs,
    $transaction: jest.fn((callback: (tx: typeof transaction) => unknown) =>
      Promise.resolve(callback(transaction)),
    ),
  };
  return {
    client,
    transaction,
    tokenCreateInputs,
    userUpdateInputs,
  };
}

type TokenCreateInput = {
  data: {
    userId: string;
    tokenHash: string;
    expiresAt: Date;
    createdAt: Date;
  };
  select: { id: true };
};

type UserUpdateInput = {
  where: { id: string; isActive: true };
  data: { passwordHash: string; sessionVersion: { increment: number } };
};

type TokenUpdateInput = {
  where: {
    userId?: string;
    id?: string;
    usedAt: null;
    expiresAt?: { gt: Date };
  };
  data: { usedAt: Date };
};

type RefreshTokenUpdateInput = {
  where: { userId: string; revokedAt: null };
  data: { revokedAt: Date };
};
