import { UserRole } from '@prisma/client';

export const AUTH_REPOSITORY = Symbol('AUTH_REPOSITORY');

export interface AuthIdentity {
  id: string;
  username: string;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  fullName: string | null;
  preferredName: string | null;
  role: UserRole;
  isActive: boolean;
  mustChangePassword: boolean;
  sessionVersion: number;
}

export type PublicAuthIdentity = Omit<AuthIdentity, 'sessionVersion'>;

export interface AuthCredentials extends AuthIdentity {
  passwordHash: string;
}

export interface RefreshTokenRecordInput {
  userId: string;
  tokenHash: string;
  familyId: string;
  expiresAt: Date;
  userAgent?: string;
  ipAddress?: string;
}

export type RotationResult =
  | { status: 'rotated'; user: AuthIdentity }
  | { status: 'invalid' | 'replayed' | 'disabled' };

export interface AuthRepository {
  findCredentialsByIdentifier(
    identifier: string,
  ): Promise<AuthCredentials | null>;
  findCredentialsById(userId: string): Promise<AuthCredentials | null>;
  updateLastLogin(userId: string, at: Date): Promise<void>;
  createRefreshToken(
    input: RefreshTokenRecordInput,
    expectedSessionVersion: number,
  ): Promise<boolean>;
  updateProfile(input: {
    userId: string;
    expectedSessionVersion: number;
    expectedEmail: string | null;
    firstName: string;
    lastName: string | null;
    fullName: string;
    preferredName: string | null;
    email: string;
  }): Promise<AuthIdentity | null>;
  changePassword(input: {
    userId: string;
    expectedSessionVersion: number;
    passwordHash: string;
    changedAt: Date;
    refreshToken: RefreshTokenRecordInput;
  }): Promise<AuthIdentity | null>;
  rotateRefreshToken(input: {
    currentHash: string;
    next: Omit<RefreshTokenRecordInput, 'userId' | 'familyId'>;
    now: Date;
  }): Promise<RotationResult>;
  revokeRefreshTokenFamily(tokenHash: string, at: Date): Promise<void>;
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
  }): Promise<AuthIdentity | null>;
}
