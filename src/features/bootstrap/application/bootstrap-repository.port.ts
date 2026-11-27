export const BOOTSTRAP_REPOSITORY = Symbol('BOOTSTRAP_REPOSITORY');

export interface BootstrapRepository {
  isOpen(): Promise<boolean>;
  createFirstSuperAdmin(input: {
    username: string;
    passwordHash: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<boolean>;
}
