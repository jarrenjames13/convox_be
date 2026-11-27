export const FACEBOOK_PAGE_CREDENTIAL_PROVIDER = Symbol(
  'FACEBOOK_PAGE_CREDENTIAL_PROVIDER',
);

export const FACEBOOK_PAGE_CONNECTION_CHECKER = Symbol(
  'FACEBOOK_PAGE_CONNECTION_CHECKER',
);

export interface FacebookPageCredentials {
  metaPageId: string;
  accessToken: string;
  graphApiVersion: string;
}

export interface FacebookPageCredentialProvider {
  getCredentials(metaPageId: string): Promise<FacebookPageCredentials>;
}

export interface PageConnectionCheckInput {
  metaPageId: string;
  accessToken: string;
}

export interface PageConnectionCheckResult {
  name: string;
  category: string | null;
}

export interface FacebookPageConnectionChecker {
  checkPage(
    input: PageConnectionCheckInput,
  ): Promise<PageConnectionCheckResult>;
}
