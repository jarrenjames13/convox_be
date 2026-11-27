import {
  BadRequestException,
  HttpStatus,
  Inject,
  Injectable,
} from '@nestjs/common';
import * as argon2 from 'argon2';
import { ApplicationException } from '../../../core/common/application.exception';
import {
  composeFullName,
  splitFullName,
} from '../../../core/common/user-name.util';
import { generateTemporaryPassword } from '../../../core/security/generated-password';
import { USERS_REPOSITORY } from './users-repository.port';
import type { UsersRepository } from './users-repository.port';

@Injectable()
export class UsersService {
  constructor(
    @Inject(USERS_REPOSITORY) private readonly repository: UsersRepository,
  ) {}
  listAdmins() {
    return this.repository.listAdmins();
  }
  async createAdmin(input: { username: string; actorId: string }) {
    const temporaryPassword = generateTemporaryPassword();
    try {
      const user = await this.repository.createAdmin({
        username: input.username.trim().toLowerCase(),
        passwordHash: await argon2.hash(temporaryPassword),
        actorId: input.actorId,
      });
      return {
        user,
        credentials: { username: user.username, temporaryPassword },
      };
    } catch (error) {
      if (isUniqueConstraintError(error))
        throw new ApplicationException(
          'USERNAME_ALREADY_EXISTS',
          'An account with this username already exists.',
          HttpStatus.CONFLICT,
        );
      throw error;
    }
  }
  async updateAdmin(input: {
    id: string;
    firstName?: string;
    lastName?: string;
    fullName?: string;
    isActive?: boolean;
    actorId: string;
  }) {
    const names = updatedName(input);
    const admin = await this.repository.updateAdmin({ ...input, ...names });
    if (!admin)
      throw new ApplicationException(
        'USER_NOT_FOUND',
        'Admin account not found.',
        HttpStatus.NOT_FOUND,
      );
    return admin;
  }
}

function updatedName(input: {
  firstName?: string;
  lastName?: string;
  fullName?: string;
}): {
  firstName?: string;
  lastName?: string | null;
  fullName?: string;
} {
  if (input.firstName !== undefined || input.lastName !== undefined) {
    const firstName = input.firstName?.trim() ?? '';
    const lastName = input.lastName?.trim() ?? '';
    const fullName = composeFullName(firstName, lastName);
    if (!firstName || !lastName || !fullName || fullName.length > 160) {
      throw new BadRequestException(
        'First and last name are required and must fit within 160 characters.',
      );
    }
    return { firstName, lastName, fullName };
  }
  if (input.fullName !== undefined) {
    const names = splitFullName(input.fullName);
    if (!names.firstName || !names.fullName || names.fullName.length > 160) {
      throw new BadRequestException('A valid name is required.');
    }
    return {
      firstName: names.firstName,
      lastName: names.lastName,
      fullName: names.fullName,
    };
  }
  return {};
}

function isUniqueConstraintError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  return (error as { code?: unknown }).code === 'P2002';
}
