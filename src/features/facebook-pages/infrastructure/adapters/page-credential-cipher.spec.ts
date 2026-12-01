import { createCipheriv, createHash } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { PageCredentialCipher } from './page-credential-cipher';

describe('PageCredentialCipher', () => {
  it('encrypts and decrypts Page tokens without storing their plaintext', () => {
    const cipher = new PageCredentialCipher(
      makeConfig({
        PAGE_CREDENTIAL_ENCRYPTION_KEY:
          'synthetic-page-encryption-key-with-entropy',
      }),
    );
    const token = 'synthetic-page-token-do-not-log';
    const sealed = cipher.seal(token);

    expect(sealed.keyId).toBe('legacy');
    expect(sealed.secretRef).not.toContain(token);
    expect(sealed.encryptedToken).not.toContain(token);
    expect(JSON.stringify(sealed)).not.toContain(token);
    expect(cipher.open(sealed)).toBe(token);
  });

  it('fails closed if the server encryption key is unavailable', () => {
    const cipher = new PageCredentialCipher(makeConfig({}));
    expect(() => cipher.seal('synthetic-token')).toThrow(
      'Facebook Page credential storage is not configured.',
    );
  });

  it('does not expose cryptographic details if stored ciphertext is tampered', () => {
    const cipher = new PageCredentialCipher(
      makeConfig({
        PAGE_CREDENTIAL_ENCRYPTION_KEY:
          'synthetic-page-encryption-key-with-entropy',
      }),
    );
    const sealed = cipher.seal('synthetic-page-token');
    expect(() =>
      cipher.open({ ...sealed, encryptedToken: 'tampered' }),
    ).toThrow('Facebook Page credentials are unavailable.');
  });

  it('opens a previous key and re-encrypts the credential with the active key', () => {
    const previousKey = 'synthetic-previous-page-encryption-key';
    const token = 'synthetic-page-token-do-not-log';
    const previousCipher = new PageCredentialCipher(
      makeConfig({ PAGE_CREDENTIAL_ENCRYPTION_KEY: previousKey }),
    );
    const stored = previousCipher.seal(token);
    const activeCipher = new PageCredentialCipher(
      makeConfig({
        PAGE_CREDENTIAL_ENCRYPTION_KEY: 'synthetic-new-page-encryption-key',
        PAGE_CREDENTIAL_ENCRYPTION_KEY_ID: 'key-v2',
        PAGE_CREDENTIAL_PREVIOUS_ENCRYPTION_KEYS: JSON.stringify({
          legacy: previousKey,
        }),
      }),
    );

    expect(activeCipher.open(stored)).toBe(token);
    const rekeyed = activeCipher.rekey(stored);

    expect(rekeyed.keyId).toBe('key-v2');
    expect(rekeyed).not.toHaveProperty('secretRef');
    expect(JSON.stringify(rekeyed)).not.toContain(token);
    expect(activeCipher.open(rekeyed)).toBe(token);
  });

  it('opens ciphertext created before key IDs were added', () => {
    const key = 'synthetic-page-encryption-key-with-entropy';
    const token = 'synthetic-legacy-page-token';
    const nonce = Buffer.alloc(12, 3);
    const legacyCipher = createCipheriv(
      'aes-256-gcm',
      createHash('sha256').update(key, 'utf8').digest(),
      nonce,
    );
    const ciphertext = Buffer.concat([
      legacyCipher.update(token, 'utf8'),
      legacyCipher.final(),
    ]);
    const pageCredentialCipher = new PageCredentialCipher(
      makeConfig({ PAGE_CREDENTIAL_ENCRYPTION_KEY: key }),
    );

    expect(
      pageCredentialCipher.open({
        keyId: 'legacy',
        encryptedToken: ciphertext.toString('base64'),
        nonce: nonce.toString('base64'),
        authTag: legacyCipher.getAuthTag().toString('base64'),
      }),
    ).toBe(token);
  });

  it('fails closed when a credential key ID is not available', () => {
    const cipher = new PageCredentialCipher(
      makeConfig({
        PAGE_CREDENTIAL_ENCRYPTION_KEY:
          'synthetic-page-encryption-key-with-entropy',
      }),
    );
    const stored = cipher.seal('synthetic-page-token');

    expect(() => cipher.open({ ...stored, keyId: 'retired-key' })).toThrow(
      'Facebook Page credentials are unavailable.',
    );
  });

  it('fails closed when the configured previous-key map is malformed', () => {
    const cipher = new PageCredentialCipher(
      makeConfig({
        PAGE_CREDENTIAL_ENCRYPTION_KEY:
          'synthetic-page-encryption-key-with-entropy',
        PAGE_CREDENTIAL_PREVIOUS_ENCRYPTION_KEYS: '{malformed-json',
      }),
    );

    expect(() => cipher.seal('synthetic-page-token')).toThrow(
      'Facebook Page credential storage is not configured.',
    );
  });
});

function makeConfig(values: Record<string, string | undefined>) {
  return {
    get: (key: string) => values[key],
  } as unknown as ConfigService;
}
