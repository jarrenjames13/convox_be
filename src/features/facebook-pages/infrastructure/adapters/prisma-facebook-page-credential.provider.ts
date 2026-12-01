import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApplicationException } from '../../../../core/common/application.exception';
import { PrismaService } from '../../../../core/database/prisma.service';
import type {
  FacebookPageCredentialProvider,
  FacebookPageCredentials,
} from '../../application/facebook-page-credentials.port';
import { PageCredentialCipher } from './page-credential-cipher';

@Injectable()
export class PrismaFacebookPageCredentialProvider implements FacebookPageCredentialProvider {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cipher: PageCredentialCipher,
    private readonly config: ConfigService,
  ) {}

  async getCredentials(metaPageId: string): Promise<FacebookPageCredentials> {
    const page = await this.prisma.facebookPage.findUnique({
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
    if (!page?.isActive) this.notConfigured();

    if (page.credential) {
      return {
        metaPageId,
        accessToken: this.cipher.open(page.credential),
        graphApiVersion:
          this.config.get<string>('META_GRAPH_API_VERSION') ?? 'v26.0',
      };
    }

    // Temporary fallback for existing local and test setups. Production must
    // read Page credentials from the encrypted PostgreSQL credential record.
    const configuredPageId = this.config.get<string>('META_PAGE_ID')?.trim();
    const accessToken = this.config
      .get<string>('META_PAGE_ACCESS_TOKEN')
      ?.trim();
    const allowDevelopmentCredentials =
      this.config.get<string>('NODE_ENV') !== 'production';
    if (
      allowDevelopmentCredentials &&
      configuredPageId === metaPageId &&
      accessToken
    ) {
      return {
        metaPageId,
        accessToken,
        graphApiVersion:
          this.config.get<string>('META_GRAPH_API_VERSION') ?? 'v26.0',
      };
    }
    this.notConfigured();
  }

  private notConfigured(): never {
    throw new ApplicationException(
      'FACEBOOK_PAGE_NOT_CONFIGURED',
      'Facebook Page credentials are not configured for this Page.',
      HttpStatus.SERVICE_UNAVAILABLE,
    );
  }
}
