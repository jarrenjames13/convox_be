import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApplicationException } from '../../../../core/common/application.exception';

export interface SealedPageCredential {
  secretRef: string;
  encryptedToken: string;
  nonce: string;
  authTag: string;
}

@Injectable()
export class PageCredentialCipher {
  constructor(private readonly config: ConfigService) {}

  seal(token: string): SealedPageCredential {
    const secretRef = randomBytes(32).toString('base64url');
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey(), nonce);
    const encryptedToken = Buffer.concat([
      cipher.update(token, 'utf8'),
      cipher.final(),
    ]);
    return {
      secretRef,
      encryptedToken: encryptedToken.toString('base64'),
      nonce: nonce.toString('base64'),
      authTag: cipher.getAuthTag().toString('base64'),
    };
  }

  open(input: {
    encryptedToken: string;
    nonce: string;
    authTag: string;
  }): string {
    try {
      const decipher = createDecipheriv(
        'aes-256-gcm',
        this.encryptionKey(),
        Buffer.from(input.nonce, 'base64'),
      );
      decipher.setAuthTag(Buffer.from(input.authTag, 'base64'));
      return Buffer.concat([
        decipher.update(Buffer.from(input.encryptedToken, 'base64')),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      throw new ApplicationException(
        'PAGE_CREDENTIAL_VAULT_UNAVAILABLE',
        'Facebook Page credentials are unavailable.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
  }

  private encryptionKey(): Buffer {
    const configured = this.config
      .get<string>('PAGE_CREDENTIAL_ENCRYPTION_KEY')
      ?.trim();
    if (!configured) {
      throw new ApplicationException(
        'PAGE_CREDENTIAL_VAULT_UNAVAILABLE',
        'Facebook Page credential storage is not configured.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    if (configured.startsWith('base64:')) {
      const key = Buffer.from(configured.slice('base64:'.length), 'base64');
      if (key.length !== 32) {
        throw new ApplicationException(
          'PAGE_CREDENTIAL_VAULT_UNAVAILABLE',
          'Facebook Page credential storage is not configured.',
          HttpStatus.SERVICE_UNAVAILABLE,
        );
      }
      return key;
    }
    // Hashing allows a deployment secret of at least 32 random characters to
    // be used directly while AES always receives its required 256-bit key.
    return createHash('sha256').update(configured, 'utf8').digest();
  }
}
