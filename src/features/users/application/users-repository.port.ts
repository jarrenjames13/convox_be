import type { AuthenticatedUser } from '../../../core/security/current-user.decorator';

export const USERS_REPOSITORY = Symbol('USERS_REPOSITORY');
export interface UsersRepository {
  listAdmins(): Promise<AuthenticatedUser[]>;
  createAdmin(input: {
    username: string;
    passwordHash: string;
    actorId: string;
  }): Promise<AuthenticatedUser>;
  updateAdmin(input: {
    id: string;
    firstName?: string;
    lastName?: string | null;
    fullName?: string;
    isActive?: boolean;
    actorId: string;
  }): Promise<AuthenticatedUser | null>;
}
