import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpStatus,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import * as argon2 from 'argon2';
import { AUTH_REPOSITORY } from './auth-repository.port';
import type {
  AuthIdentity,
  AuthRepository,
  PublicAuthIdentity,
  RefreshTokenRecordInput,
} from './auth-repository.port';
import { ApplicationException } from '../../../core/common/application.exception';
import {
  composeFullName,
  splitFullName,
} from '../../../core/common/user-name.util';

export interface RequestMetadata {
  userAgent?: string;
  ipAddress?: string;
}

export interface TokenResponse {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  user: PublicAuthIdentity;
}

interface PasswordChange {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
}

interface ProfileChange {
  firstName: string;
  lastName: string;
  preferredName: string;
  email: string;
  currentPassword?: string;
}

export interface OnboardingInput extends PasswordChange {
  userId: string;
  firstName?: string;
  lastName?: string;
  /** @deprecated Send firstName and lastName. */
  fullName?: string;
  preferredName?: string;
  email: string;
}

export interface FacebookLinkSessionState {
  isActive: boolean;
  sessionVersion: number;
}

export const PASSWORD_RULE_MESSAGE =
  'Use at least 10 characters, including an uppercase letter, a lowercase letter, a number, and a special character.';

@Injectable()
export class AuthService {
  private readonly refreshTokenTtlDays: number;
  private readonly accessTokenTtlSeconds: number;
  private readonly refreshPepper: string;
  private readonly dummyPasswordHash = argon2.hash(
    randomBytes(32).toString('hex'),
  );

  constructor(
    @Inject(AUTH_REPOSITORY) private readonly repository: AuthRepository,
    private readonly jwt: JwtService,
    config: ConfigService,
  ) {
    this.refreshTokenTtlDays = config.getOrThrow<number>(
      'REFRESH_TOKEN_TTL_DAYS',
    );
    this.accessTokenTtlSeconds = config.getOrThrow<number>(
      'JWT_ACCESS_TTL_SECONDS',
    );
    this.refreshPepper = config.getOrThrow<string>('REFRESH_TOKEN_PEPPER');
  }

  async login(
    identifier: string,
    password: string,
    metadata: RequestMetadata,
  ): Promise<TokenResponse> {
    const user = await this.repository.findCredentialsByIdentifier(
      identifier.trim(),
    );
    const passwordHash = user?.passwordHash ?? (await this.dummyPasswordHash);
    const validPassword = await argon2
      .verify(passwordHash, password)
      .catch(() => false);
    if (!user?.isActive || !validPassword)
      throw new UnauthorizedException('Invalid username/email or password.');

    await this.repository.updateLastLogin(user.id, new Date());
    return this.createSession(user, randomUUID(), metadata);
  }

  async refresh(
    rawToken: string,
    metadata: RequestMetadata,
  ): Promise<TokenResponse> {
    const rawNextToken = this.newOpaqueToken();
    const next = this.makeReplacementRecord(rawNextToken, metadata);
    const result = await this.repository.rotateRefreshToken({
      currentHash: this.hashToken(rawToken),
      next,
      now: new Date(),
    });

    if (result.status === 'replayed') {
      throw new ApplicationException(
        'REFRESH_TOKEN_REUSED',
        'Refresh token reuse was detected.',
        HttpStatus.UNAUTHORIZED,
      );
    }
    if (result.status === 'disabled') throw new UnauthorizedException();
    if (result.status !== 'rotated')
      throw new UnauthorizedException('Invalid refresh token.');

    const accessToken = await this.signAccessToken(result.user);
    return {
      accessToken,
      refreshToken: rawNextToken,
      tokenType: 'Bearer',
      expiresIn: this.accessTokenTtlSeconds,
      user: toPublicIdentity(result.user),
    };
  }

  async completeOnboarding(
    input: OnboardingInput,
    metadata: RequestMetadata,
  ): Promise<TokenResponse> {
    const current = await this.repository.findCredentialsById(input.userId);
    if (!current?.isActive || !current.mustChangePassword)
      throw new ConflictException('Account onboarding is already complete.');

    const currentPasswordValid = await argon2
      .verify(current.passwordHash, input.currentPassword)
      .catch(() => false);
    if (!currentPasswordValid)
      throw new UnauthorizedException('Current password is incorrect.');
    validatePasswordChange(input);
    const name = onboardingName(input);

    const completedAt = new Date();
    const rawRefreshToken = this.newOpaqueToken();
    const nextIdentity: AuthIdentity = {
      id: current.id,
      username: current.username,
      email: input.email.trim().toLowerCase(),
      firstName: name.firstName,
      lastName: name.lastName,
      fullName: name.fullName,
      preferredName: input.preferredName?.trim() || null,
      role: current.role,
      isActive: current.isActive,
      mustChangePassword: false,
      sessionVersion: current.sessionVersion + 1,
    };
    const accessToken = await this.signAccessToken(nextIdentity);
    let completed: AuthIdentity | null;
    try {
      completed = await this.repository.completeOnboarding({
        userId: current.id,
        expectedPasswordHash: current.passwordHash,
        firstName: name.firstName,
        lastName: name.lastName,
        fullName: name.fullName,
        preferredName: nextIdentity.preferredName,
        email: nextIdentity.email ?? '',
        passwordHash: await argon2.hash(input.newPassword),
        completedAt,
        refreshToken: this.makeRefreshRecord(
          current.id,
          rawRefreshToken,
          randomUUID(),
          metadata,
        ),
      });
    } catch (error) {
      if (isUniqueConstraintError(error))
        throw new ConflictException(
          'An account with this email already exists.',
        );
      throw error;
    }
    if (!completed)
      throw new ConflictException(
        'This onboarding session is no longer current.',
      );

    return {
      accessToken,
      refreshToken: rawRefreshToken,
      tokenType: 'Bearer',
      expiresIn: this.accessTokenTtlSeconds,
      user: toPublicIdentity(completed),
    };
  }

  async updateOwnProfile(
    userId: string,
    input: ProfileChange,
  ): Promise<PublicAuthIdentity> {
    const current = await this.repository.findCredentialsById(userId);
    if (!current?.isActive || current.mustChangePassword)
      throw new UnauthorizedException();

    const firstName = input.firstName.trim();
    const lastName = input.lastName.trim() || null;
    const fullName = composeFullName(firstName, lastName);
    if (!firstName || !fullName || fullName.length > 160) {
      throw new BadRequestException(
        'Enter a first name and keep the full name within 160 characters.',
      );
    }
    const email = input.email.trim().toLowerCase();
    if (email !== current.email?.toLowerCase()) {
      await this.confirmCurrentPassword(
        current.passwordHash,
        input.currentPassword,
      );
    }

    try {
      const updated = await this.repository.updateProfile({
        userId,
        expectedSessionVersion: current.sessionVersion,
        expectedEmail: current.email,
        firstName,
        lastName,
        fullName,
        preferredName: input.preferredName.trim() || null,
        email,
      });
      if (!updated)
        throw new ConflictException(
          'The account changed. Reload and try again.',
        );
      return toPublicIdentity(updated);
    } catch (error) {
      if (isUniqueConstraintError(error))
        throw new ConflictException(
          'An account with this email already exists.',
        );
      throw error;
    }
  }

  async changeOwnPassword(
    userId: string,
    input: PasswordChange,
    metadata: RequestMetadata,
  ): Promise<TokenResponse> {
    validatePasswordChange(input);
    const current = await this.repository.findCredentialsById(userId);
    if (!current?.isActive || current.mustChangePassword)
      throw new UnauthorizedException();
    await this.confirmCurrentPassword(
      current.passwordHash,
      input.currentPassword,
    );

    const refreshToken = this.newOpaqueToken();
    const accessToken = await this.signAccessToken({
      ...current,
      sessionVersion: current.sessionVersion + 1,
    });
    const updated = await this.repository.changePassword({
      userId,
      expectedSessionVersion: current.sessionVersion,
      passwordHash: await argon2.hash(input.newPassword),
      changedAt: new Date(),
      refreshToken: this.makeRefreshRecord(
        userId,
        refreshToken,
        randomUUID(),
        metadata,
      ),
    });
    if (!updated)
      throw new ConflictException(
        'The account changed. Sign in and try again.',
      );

    return {
      accessToken,
      refreshToken,
      tokenType: 'Bearer',
      expiresIn: this.accessTokenTtlSeconds,
      user: toPublicIdentity(updated),
    };
  }

  private async confirmCurrentPassword(hash: string, password?: string) {
    if (
      !password ||
      !(await argon2.verify(hash, password).catch(() => false))
    ) {
      throw new ForbiddenException('Current password is incorrect or missing.');
    }
  }

  async logout(rawToken: string): Promise<void> {
    await this.repository.revokeRefreshTokenFamily(
      this.hashToken(rawToken),
      new Date(),
    );
  }

  async getFacebookLinkSessionState(
    userId: string,
  ): Promise<FacebookLinkSessionState | null> {
    const user = await this.repository.findCredentialsById(userId);
    if (!user) return null;
    return { isActive: user.isActive, sessionVersion: user.sessionVersion };
  }

  async createFacebookSession(
    userId: string,
    metadata: RequestMetadata,
  ): Promise<TokenResponse> {
    const user = await this.repository.findCredentialsById(userId);
    if (!user?.isActive || user.mustChangePassword)
      throw new UnauthorizedException('Facebook sign-in failed.');
    await this.repository.updateLastLogin(user.id, new Date());
    return this.createSession(user, randomUUID(), metadata);
  }

  private async createSession(
    user: AuthIdentity,
    familyId: string,
    metadata: RequestMetadata,
  ): Promise<TokenResponse> {
    const refreshToken = this.newOpaqueToken();
    const created = await this.repository.createRefreshToken(
      this.makeRefreshRecord(user.id, refreshToken, familyId, metadata),
      user.sessionVersion,
    );
    if (!created) throw new UnauthorizedException();
    return {
      accessToken: await this.signAccessToken(user),
      refreshToken,
      tokenType: 'Bearer',
      expiresIn: this.accessTokenTtlSeconds,
      user: toPublicIdentity(user),
    };
  }

  private signAccessToken(user: AuthIdentity): Promise<string> {
    return this.jwt.signAsync({ sub: user.id, sv: user.sessionVersion });
  }

  private newOpaqueToken(): string {
    return randomBytes(48).toString('base64url');
  }

  private hashToken(token: string): string {
    return createHmac('sha256', this.refreshPepper).update(token).digest('hex');
  }

  private makeRefreshRecord(
    userId: string,
    rawToken: string,
    familyId: string,
    metadata: RequestMetadata,
  ): RefreshTokenRecordInput {
    return {
      userId,
      ...this.makeReplacementRecord(rawToken, metadata),
      familyId,
    };
  }

  private makeReplacementRecord(
    rawToken: string,
    metadata: RequestMetadata,
  ): Omit<RefreshTokenRecordInput, 'userId' | 'familyId'> {
    return {
      tokenHash: this.hashToken(rawToken),
      expiresAt: new Date(
        Date.now() + this.refreshTokenTtlDays * 24 * 60 * 60 * 1000,
      ),
      userAgent: metadata.userAgent?.slice(0, 1000),
      ipAddress: metadata.ipAddress?.slice(0, 64),
    };
  }
}

function validatePasswordChange(input: PasswordChange): void {
  if (input.newPassword !== input.confirmPassword)
    throw new BadRequestException('New password confirmation does not match.');
  if (input.newPassword === input.currentPassword)
    throw new BadRequestException(
      'New password must differ from current password.',
    );
  if (!isPasswordCompliant(input.newPassword))
    throw new BadRequestException(PASSWORD_RULE_MESSAGE);
}

function isPasswordCompliant(password: string): boolean {
  return (
    password.length >= 10 &&
    password.length <= 128 &&
    /[A-Z]/.test(password) &&
    /[a-z]/.test(password) &&
    /[0-9]/.test(password) &&
    /[^A-Za-z0-9]/.test(password)
  );
}

function toPublicIdentity(user: AuthIdentity): PublicAuthIdentity {
  return {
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
}

function onboardingName(input: OnboardingInput): {
  firstName: string;
  lastName: string | null;
  fullName: string;
} {
  if (input.firstName !== undefined || input.lastName !== undefined) {
    const firstName = input.firstName?.trim() ?? '';
    const lastName = input.lastName?.trim() ?? '';
    if (!firstName || !lastName) {
      throw new BadRequestException('First name and last name are required.');
    }
    const fullName = composeFullName(firstName, lastName);
    if (!fullName || fullName.length > 160) {
      throw new BadRequestException(
        'First and last name must fit within 160 characters.',
      );
    }
    return { firstName, lastName, fullName };
  }

  const legacy = splitFullName(input.fullName);
  if (!legacy.firstName || !legacy.fullName) {
    throw new BadRequestException('First name and last name are required.');
  }
  return {
    firstName: legacy.firstName,
    lastName: legacy.lastName,
    fullName: legacy.fullName,
  };
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}
