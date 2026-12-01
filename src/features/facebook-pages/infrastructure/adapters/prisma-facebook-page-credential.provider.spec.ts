import { ConfigService } from '@nestjs/config';
import { PrismaFacebookPageCredentialProvider } from './prisma-facebook-page-credential.provider';
import { PageCredentialCipher } from './page-credential-cipher';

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

  it('reads and decrypts the PostgreSQL Page credential in production', async () => {
    const encryptionKey = 'test-page-credential-key-with-sufficient-entropy';
    const cipher = new PageCredentialCipher(
      new ConfigService({ PAGE_CREDENTIAL_ENCRYPTION_KEY: encryptionKey }),
    );
    const encryptedCredential = cipher.seal('database-page-token');
    const prisma = {
      facebookPage: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'page-row-id',
          metaPageId,
          isActive: true,
          credential: {
            keyId: encryptedCredential.keyId,
            encryptedToken: encryptedCredential.encryptedToken,
            nonce: encryptedCredential.nonce,
            authTag: encryptedCredential.authTag,
          },
        }),
      },
    };
    const config = new ConfigService({
      NODE_ENV: 'production',
      META_PAGE_ID: metaPageId,
      META_PAGE_ACCESS_TOKEN: 'legacy-environment-token',
      META_GRAPH_API_VERSION: 'v26.0',
      PAGE_CREDENTIAL_ENCRYPTION_KEY: encryptionKey,
    });
    const provider = new PrismaFacebookPageCredentialProvider(
      prisma as never,
      cipher,
      config,
    );

    await expect(provider.getCredentials(metaPageId)).resolves.toEqual({
      metaPageId,
      accessToken: 'database-page-token',
      graphApiVersion: 'v26.0',
    });
    expect(prisma.facebookPage.findUnique).toHaveBeenCalledWith({
      where: { metaPageId },
      select: {
        id: true,
        metaPageId: true,
        isActive: true,
        credential: {
          select: {
            keyId: true,
            encryptedToken: true,
            nonce: true,
            authTag: true,
          },
        },
      },
    });
  });
});
