export const FACEBOOK_OAUTH_PROVIDER = Symbol('FACEBOOK_OAUTH_PROVIDER');

export interface VerifiedFacebookIdentity {
  appId: string;
  providerUserId: string;
}

export interface FacebookOAuthProvider {
  getAppId(): string | null;
  createAuthorizationUrl(state: string): string;
  verifyAuthorizationCode(code: string): Promise<VerifiedFacebookIdentity>;
}
