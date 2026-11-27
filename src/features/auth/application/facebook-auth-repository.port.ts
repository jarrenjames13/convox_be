export const FACEBOOK_AUTH_REPOSITORY = Symbol('FACEBOOK_AUTH_REPOSITORY');

export interface FacebookLinkSessionState {
  isActive: boolean;
  sessionVersion: number;
}

export type FacebookIdentityLinkResult = 'linked' | 'stale' | 'conflict';

export interface FacebookAuthRepository {
  findUserIdByProviderIdentity(
    appId: string,
    providerUserId: string,
  ): Promise<string | null>;
  hasIdentityForUser(userId: string, appId: string): Promise<boolean>;
  linkIdentity(input: {
    userId: string;
    appId: string;
    providerUserId: string;
    expectedSessionVersion: number;
  }): Promise<FacebookIdentityLinkResult>;
  unlinkIdentity(userId: string, appId: string): Promise<void>;
}
