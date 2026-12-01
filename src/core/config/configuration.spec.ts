import { validateEnvironment } from './configuration';

const secrets = {
  JWT_ACCESS_SECRET: 'test-access-secret-that-is-longer-than-thirty-two-chars',
  REFRESH_TOKEN_PEPPER:
    'test-refresh-pepper-that-is-longer-than-thirty-two-chars',
};

const requiredSecrets = {
  JWT_ACCESS_SECRET:
    'synthetic-jwt-access-secret-00000000000000000000000000000000',
  REFRESH_TOKEN_PEPPER:
    'synthetic-refresh-token-pepper-0000000000000000000000000000000000',
};

describe('validateEnvironment', () => {
  it('builds a local PostgreSQL URL from DB settings when DATABASE_URL is absent', () => {
    const result = validateEnvironment({
      ...secrets,
      DB_USER: 'test user',
      DB_PASSWORD: 'p@ssword',
      DB_NAME: 'convox_test',
    });

    expect(result.DATABASE_URL).toBe(
      'postgresql://test%20user:p%40ssword@localhost:5432/convox_test?schema=public&connection_limit=10',
    );
  });

  it('prefers an explicit managed database URL', () => {
    const url =
      'postgresql://app:secret@db.example.test:5432/convox?sslmode=require&connection_limit=25';
    const result = validateEnvironment({ ...secrets, DATABASE_URL: url });

    expect(result.DATABASE_URL).toBe(url);
  });

  it('reports invalid setting names without echoing secret values', () => {
    const secret = 'short-secret-value';

    expect(() =>
      validateEnvironment({
        JWT_ACCESS_SECRET: secret,
        REFRESH_TOKEN_PEPPER: secret,
      }),
    ).toThrow(/JWT_ACCESS_SECRET/);
    expect(() =>
      validateEnvironment({
        JWT_ACCESS_SECRET: secret,
        REFRESH_TOKEN_PEPPER: secret,
      }),
    ).not.toThrow(secret);
  });

  it('accepts local HTTP Facebook callbacks and requires HTTPS for remote callbacks', () => {
    const local = validateEnvironment({
      ...requiredSecrets,
      META_FACEBOOK_LOGIN_REDIRECT_URI:
        'http://localhost:4000/api/v1/auth/facebook/callback',
    });
    expect(local.META_FACEBOOK_LOGIN_REDIRECT_URI).toBe(
      'http://localhost:4000/api/v1/auth/facebook/callback',
    );

    expect(() =>
      validateEnvironment({
        ...requiredSecrets,
        META_FACEBOOK_LOGIN_REDIRECT_URI:
          'http://api.example.test/api/v1/auth/facebook/callback',
      }),
    ).toThrow('Facebook callback URL must use HTTPS except on localhost.');
  });

  it('allows the default Vite origins for local OAuth callbacks', () => {
    const environment = validateEnvironment(requiredSecrets);
    expect(environment.CORS_ORIGINS).toContain('http://localhost:5173');
    expect(environment.CORS_ORIGINS).toContain('http://127.0.0.1:5173');
  });

  it('defaults the timeout handoff to 24 hours and presence freshness to two minutes', () => {
    const environment = validateEnvironment(requiredSecrets);

    expect(environment.CONVERSATION_AUTO_REASSIGN_AFTER_HOURS).toBe(24);
    expect(environment.AGENT_PRESENCE_FRESHNESS_SECONDS).toBe(120);
  });

  it('defaults Page credential encryption to the legacy key ID and accepts prior keys', () => {
    expect(
      validateEnvironment(requiredSecrets).PAGE_CREDENTIAL_ENCRYPTION_KEY_ID,
    ).toBe('legacy');

    const environment = validateEnvironment({
      ...requiredSecrets,
      PAGE_CREDENTIAL_ENCRYPTION_KEY_ID: 'key-v2',
      PAGE_CREDENTIAL_PREVIOUS_ENCRYPTION_KEYS: JSON.stringify({
        legacy: 'synthetic-previous-key-with-sufficient-entropy',
      }),
    });
    expect(environment.PAGE_CREDENTIAL_ENCRYPTION_KEY_ID).toBe('key-v2');
    expect(environment.PAGE_CREDENTIAL_PREVIOUS_ENCRYPTION_KEYS).toContain(
      'legacy',
    );
  });

  it('rejects malformed Page credential key maps without exposing key material', () => {
    const secret = 'synthetic-previous-key-with-sufficient-entropy';
    expect(() =>
      validateEnvironment({
        ...requiredSecrets,
        PAGE_CREDENTIAL_PREVIOUS_ENCRYPTION_KEYS: secret,
      }),
    ).toThrow(/PAGE_CREDENTIAL_PREVIOUS_ENCRYPTION_KEYS/);
    expect(() =>
      validateEnvironment({
        ...requiredSecrets,
        PAGE_CREDENTIAL_PREVIOUS_ENCRYPTION_KEYS: secret,
      }),
    ).not.toThrow(secret);
  });

  it('limits the timeout handoff to one through 168 hours', () => {
    expect(
      validateEnvironment({
        ...requiredSecrets,
        CONVERSATION_AUTO_REASSIGN_AFTER_HOURS: '168',
      }).CONVERSATION_AUTO_REASSIGN_AFTER_HOURS,
    ).toBe(168);

    expect(() =>
      validateEnvironment({
        ...requiredSecrets,
        CONVERSATION_AUTO_REASSIGN_AFTER_HOURS: '169',
      }),
    ).toThrow(/CONVERSATION_AUTO_REASSIGN_AFTER_HOURS/);
  });
});
