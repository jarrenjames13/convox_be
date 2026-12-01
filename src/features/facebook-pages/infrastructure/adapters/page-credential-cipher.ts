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
  keyId: string;
  encryptedToken: string;
  nonce: string;
  authTag: string;
}

export interface ReencryptedPageCredential {
  keyId: string;
  encryptedToken: string;
  nonce: string;
  authTag: string;
}

@Injectable()
export class PageCredentialCipher {
  constructor(private readonly config: ConfigService) {}

  seal(token: string): SealedPageCredential {
    return {
      secretRef: randomBytes(32).toString('base64url'),
      ...this.encrypt(token),
    };
  }

  rekey(input: {
    keyId?: string;
    encryptedToken: string;
    nonce: string;
    authTag: string;
  }): ReencryptedPageCredential {
    return this.encrypt(this.open(input));
  }

  open(input: {
    keyId?: string;
    encryptedToken: string;
    nonce: string;
    authTag: string;
  }): string {
    try {
      const keyId = input.keyId ?? this.activeKeyId();
      const decipher = createDecipheriv(
        'aes-256-gcm',
        this.encryptionKey(keyId),
        Buffer.from(input.nonce, 'base64'),
      );
      if (keyId !== 'legacy') decipher.setAAD(Buffer.from(keyId, 'utf8'));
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

  private encrypt(token: string): ReencryptedPageCredential {
    const keyId = this.activeKeyId();
    const nonce = randomBytes(12);
    const cipher = createCipheriv(
      'aes-256-gcm',
      this.encryptionKey(keyId),
      nonce,
    );
    if (keyId !== 'legacy') cipher.setAAD(Buffer.from(keyId, 'utf8'));
    const encryptedToken = Buffer.concat([
      cipher.update(token, 'utf8'),
      cipher.final(),
    ]);
    return {
      keyId,
      encryptedToken: encryptedToken.toString('base64'),
      nonce: nonce.toString('base64'),
      authTag: cipher.getAuthTag().toString('base64'),
    };
  }

  private activeKeyId(): string {
    const configured =
      this.config.get<string>('PAGE_CREDENTIAL_ENCRYPTION_KEY_ID')?.trim() ||
      'legacy';
    if (!this.validKeyId(configured)) this.storageNotConfigured();
    return configured;
  }

  private encryptionKey(keyId: string): Buffer {
    const activeKeyId = this.activeKeyId();
    const activeKey = this.config
      .get<string>('PAGE_CREDENTIAL_ENCRYPTION_KEY')
      ?.trim();
    const previousKeys = this.previousKeys();
    if (Object.hasOwn(previousKeys, activeKeyId)) {
      this.storageNotConfigured();
    }
    const configured = keyId === activeKeyId ? activeKey : previousKeys[keyId];
    if (!configured) this.storageNotConfigured();
    return this.decodeKey(configured);
  }

  private previousKeys(): Record<string, string> {
    const configured = this.config
      .get<string>('PAGE_CREDENTIAL_PREVIOUS_ENCRYPTION_KEYS')
      ?.trim();
    if (!configured) return {};
    try {
      const parsed: unknown = JSON.parse(configured);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.storageNotConfigured();
      }
      const entries = Object.entries(parsed);
      if (
        entries.some(
          ([keyId, key]) =>
            !this.validKeyId(keyId) ||
            typeof key !== 'string' ||
            key.length < 32,
        )
      ) {
        this.storageNotConfigured();
      }
      return Object.fromEntries(entries);
    } catch {
      this.storageNotConfigured();
    }
  }

  private decodeKey(configured: string): Buffer {
    if (configured.startsWith('base64:')) {
      const key = Buffer.from(configured.slice('base64:'.length), 'base64');
      if (key.length !== 32) this.storageNotConfigured();
      return key;
    }
    // Hashing allows a deployment secret of at least 32 random characters to
    // be used directly while AES always receives its required 256-bit key.
    return createHash('sha256').update(configured, 'utf8').digest();
  }

  private validKeyId(value: string): boolean {
    return /^[A-Za-z0-9_-]{1,64}$/.test(value);
  }

  private storageNotConfigured(): never {
    throw new ApplicationException(
      'PAGE_CREDENTIAL_VAULT_UNAVAILABLE',
      'Facebook Page credential storage is not configured.',
      HttpStatus.SERVICE_UNAVAILABLE,
    );
  }
}
