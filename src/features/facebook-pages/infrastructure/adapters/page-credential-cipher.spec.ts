import { ConfigService } from '@nestjs/config';
import { PageCredentialCipher } from './page-credential-cipher';

describe('PageCredentialCipher', () => {
  it('encrypts and decrypts Page tokens without storing their plaintext', () => {
    const cipher = new PageCredentialCipher(
      makeConfig('synthetic-page-encryption-key-with-entropy'),
    );
    const token = 'synthetic-page-token-do-not-log';
    const sealed = cipher.seal(token);

    expect(sealed.secretRef).not.toContain(token);
    expect(sealed.encryptedToken).not.toContain(token);
    expect(JSON.stringify(sealed)).not.toContain(token);
    expect(cipher.open(sealed)).toBe(token);
  });

  it('fails closed if the server encryption key is unavailable', () => {
    const cipher = new PageCredentialCipher(makeConfig(undefined));
    expect(() => cipher.seal('synthetic-token')).toThrow(
      'Facebook Page credential storage is not configured.',
    );
  });

  it('does not expose cryptographic details if stored ciphertext is tampered', () => {
    const cipher = new PageCredentialCipher(
      makeConfig('synthetic-page-encryption-key-with-entropy'),
    );
    const sealed = cipher.seal('synthetic-page-token');
    expect(() =>
      cipher.open({ ...sealed, encryptedToken: 'tampered' }),
    ).toThrow('Facebook Page credentials are unavailable.');
  });
});

function makeConfig(value: string | undefined) {
  return {
    get: (key: string) =>
      key === 'PAGE_CREDENTIAL_ENCRYPTION_KEY' ? value : undefined,
  } as unknown as ConfigService;
}
