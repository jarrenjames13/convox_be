import { z } from 'zod';

const optionalSecret = z.string().optional();

const environmentSchema = z.object({
  NODE_ENV: z
    .enum(['development', 'test', 'production'])
    .default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z
      .string()
      .url()
      .refine(
        (value) =>
          ['postgres:', 'postgresql:'].includes(new URL(value).protocol),
        'Must be a PostgreSQL URL',
      )
      .optional(),
  ),
  DB_HOST: z.string().default('localhost'),
  DB_PORT: z.coerce.number().int().min(1).max(65535).default(5432),
  DB_USER: z.string().default('postgres'),
  DB_PASSWORD: z.string().default('postgres'),
  DB_NAME: z.string().default('convox_db'),
  DB_SSL: z.enum(['true', 'false']).optional(),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  DB_SSL_REJECT_UNAUTHORIZED: z.enum(['true', 'false']).optional(),
  JWT_ACCESS_SECRET: z.string().min(32),
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().min(60).default(900),
  SUPER_ADMIN_BOOTSTRAP_TOKEN: z.preprocess(
    (value) => (value === '' ? undefined : value),
    optionalSecret,
  ),
  REFRESH_TOKEN_PEPPER: z.string().min(32),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  REDIS_URL: z.string().url().default('redis://localhost:6379'),
  RESEND_API_KEY: optionalSecret,
  PASSWORD_RECOVERY_FROM: optionalSecret,
  PUBLIC_APP_URL: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z
      .string()
      .url()
      .refine((value) => {
        const url = new URL(value);
        return (
          url.protocol === 'https:' ||
          (url.protocol === 'http:' &&
            ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
        );
      }, 'Public app URL must use HTTPS except on localhost.')
      .optional(),
  ),
  CORS_ORIGINS: z
    .string()
    .default(
      'http://localhost:3000,http://localhost:5173,http://127.0.0.1:5173',
    ),
  META_APP_ID: optionalSecret,
  META_APP_SECRET: optionalSecret,
  META_HUMAN_AGENT_PERMISSION_VERIFIED: z.preprocess(
    (value) => (value === 'true' ? true : value === 'false' ? false : value),
    z.boolean().default(false),
  ),
  META_FACEBOOK_LOGIN_REDIRECT_URI: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z
      .string()
      .url()
      .refine((value) => {
        const url = new URL(value);
        return (
          url.protocol === 'https:' ||
          (url.protocol === 'http:' &&
            ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
        );
      }, 'Facebook callback URL must use HTTPS except on localhost.')
      .optional(),
  ),
  META_FACEBOOK_LOGIN_CONFIG_ID: optionalSecret,
  META_WEBHOOK_VERIFY_TOKEN: optionalSecret,
  META_GRAPH_API_VERSION: z.string().default('v26.0'),
  META_PAGE_ID: optionalSecret,
  META_PAGE_ACCESS_TOKEN: optionalSecret,
  PAGE_CREDENTIAL_ENCRYPTION_KEY: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().min(32).optional(),
  ),
  PAGE_CREDENTIAL_ENCRYPTION_KEY_ID: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,64}$/)
      .default('legacy'),
  ),
  PAGE_CREDENTIAL_PREVIOUS_ENCRYPTION_KEYS: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z
      .string()
      .refine(isPreviousEncryptionKeyMap, 'Must be a JSON key map.')
      .optional(),
  ),
  CONVERSATION_REOPEN_WINDOW_HOURS: z.coerce.number().int().min(1).default(24),
  CONVERSATION_AUTO_REASSIGN_AFTER_HOURS: z.coerce
    .number()
    .int()
    .min(1)
    .max(168)
    .default(24),
  AGENT_PRESENCE_FRESHNESS_SECONDS: z.coerce
    .number()
    .int()
    .min(30)
    .max(3600)
    .default(120),
  SEED_ADMIN_EMAIL: z.string().email().optional(),
  SEED_ADMIN_PASSWORD: z.string().min(12).optional(),
  SEED_AGENT_PASSWORD: z.string().min(12).optional(),
});

export type Environment = z.infer<typeof environmentSchema> & {
  DATABASE_URL: string;
};

function isPreviousEncryptionKeyMap(value: string): boolean {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return false;
    }
    return Object.entries(parsed).every(
      ([keyId, key]) =>
        /^[A-Za-z0-9_-]{1,64}$/.test(keyId) &&
        typeof key === 'string' &&
        key.length >= 32,
    );
  } catch {
    return false;
  }
}

/** Validate settings without ever including secret values in validation errors. */
export function validateEnvironment(
  input: Record<string, unknown>,
): Environment {
  const result = environmentSchema.safeParse(input);
  if (!result.success) {
    const failures = result.error.issues
      .map(
        (issue) => `${issue.path.join('.') || 'environment'}: ${issue.message}`,
      )
      .join('; ');
    throw new Error(`Invalid environment configuration: ${failures}`);
  }

  const values = result.data;
  const url = new URL(
    values.DATABASE_URL ??
      makeDatabaseUrl({
        host: values.DB_HOST,
        port: values.DB_PORT,
        username: values.DB_USER,
        password: values.DB_PASSWORD,
        database: values.DB_NAME,
        ssl: values.DB_SSL
          ? values.DB_SSL === 'true'
          : !['localhost', '127.0.0.1'].includes(values.DB_HOST),
      }),
  );
  const hostname = url.hostname;
  const sslEnabled = values.DB_SSL
    ? values.DB_SSL === 'true'
    : !['localhost', '127.0.0.1'].includes(hostname);
  if (sslEnabled && !url.searchParams.has('sslmode'))
    url.searchParams.set('sslmode', 'require');
  if (values.DB_SSL && !sslEnabled) url.searchParams.set('sslmode', 'disable');
  if (!url.searchParams.has('connection_limit'))
    url.searchParams.set('connection_limit', String(values.DB_POOL_MAX));
  if (sslEnabled && values.DB_SSL_REJECT_UNAUTHORIZED === 'false') {
    url.searchParams.set('sslaccept', 'accept_invalid_certs');
  }
  const databaseUrl = url.toString();

  return { ...values, DATABASE_URL: databaseUrl };
}

function makeDatabaseUrl(input: {
  host: string;
  port: number;
  username: string;
  password: string;
  database: string;
  ssl: boolean;
}): string {
  const url = new URL(
    `postgresql://${encodeURIComponent(input.username)}:${encodeURIComponent(input.password)}@${input.host}:${input.port}/${encodeURIComponent(input.database)}`,
  );
  url.searchParams.set('schema', 'public');
  if (input.ssl) url.searchParams.set('sslmode', 'require');
  return url.toString();
}
