import {
  createParamDecorator,
  ExecutionContext,
  SetMetadata,
} from '@nestjs/common';
import { UserRole } from '@prisma/client';

export interface AuthenticatedUser {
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
}

export const ALLOW_PENDING_ONBOARDING = 'allowPendingOnboarding';
export const AllowPendingOnboarding = () =>
  SetMetadata(ALLOW_PENDING_ONBOARDING, true);

export const CurrentUser = createParamDecorator(
  (_data: unknown, context: ExecutionContext): AuthenticatedUser =>
    context.switchToHttp().getRequest<{ user: AuthenticatedUser }>().user,
);
