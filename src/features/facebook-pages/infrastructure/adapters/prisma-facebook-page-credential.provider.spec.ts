import { ConfigService } from '@nestjs/config';
import { PrismaFacebookPageCredentialProvider } from './prisma-facebook-page-credential.provider';

describe('PrismaFacebookPageCredentialProvider', () => {
  const metaPageId = 'configured-page';

  it('rejects environment Page tokens in production', async () => {
    const prisma = {
      facebookPage: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'page-row-id',
          metaPageId,
          isActive: true,
          credential: null,
        }),
      },
    };
    const cipher = { open: jest.fn() };
    const config = new ConfigService({
      NODE_ENV: 'production',
      META_PAGE_ID: metaPageId,
      META_PAGE_ACCESS_TOKEN: 'legacy-environment-token',
    });
    const provider = new PrismaFacebookPageCredentialProvider(
      prisma as never,
      cipher as never,
      config,
    );

    await expect(provider.getCredentials(metaPageId)).rejects.toMatchObject({
      code: 'FACEBOOK_PAGE_NOT_CONFIGURED',
      status: 503,
    });
    expect(cipher.open).not.toHaveBeenCalled();
  });

  it('retains the environment Page token fallback outside production', async () => {
    const prisma = {
      facebookPage: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'page-row-id',
          metaPageId,
          isActive: true,
          credential: null,
        }),
      },
    };
    const config = new ConfigService({
      NODE_ENV: 'development',
      META_PAGE_ID: metaPageId,
      META_PAGE_ACCESS_TOKEN: 'development-page-token',
      META_GRAPH_API_VERSION: 'v26.0',
    });
    const provider = new PrismaFacebookPageCredentialProvider(
      prisma as never,
      { open: jest.fn() } as never,
      config,
    );

    await expect(provider.getCredentials(metaPageId)).resolves.toEqual({
      metaPageId,
      accessToken: 'development-page-token',
      graphApiVersion: 'v26.0',
    });
  });
});
